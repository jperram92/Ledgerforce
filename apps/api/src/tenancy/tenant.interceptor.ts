import {
  Inject,
  Injectable,
  UnauthorizedException,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { commitAndContinue, withTenant, type Database } from '@ledgerforce/db';
import { permissionsOf, rolesRequireMfa, type Permission } from '@ledgerforce/shared/rbac';
import { subjectTypeOf } from '@ledgerforce/shared/sod';
import type { Request } from 'express';
import type { Kysely, Transaction } from 'kysely';
import { catchError, from, lastValueFrom, mergeMap, type Observable } from 'rxjs';
import { CLOCK, DB, MFA_POLICY } from '../tokens.ts';
import { TENANT_RESOLVER, type TenantClaim, type TenantResolver } from './tenant-resolver.ts';
import { principalOf, tokenPrincipalOf } from '../auth/session-tenant-resolver.ts';
import { requestIdOf } from '../audit/request-id.ts';
import { effectivePermissions, loadRoles, SelfGrantRefused } from '../authz/authz.ts';
import {
  isMfa,
  MfaRequired,
  stepUpSatisfied,
  StepUpRequired,
  type MfaPolicy,
} from '../authz/mfa.ts';
import {
  PermissionDenied,
  requiredPermissions,
  routeAccess,
  stepUpOf,
  stepUpWhenOf,
} from '../authz/permission.decorator.ts';
import type { Clock } from '../auth/session.service.ts';
import { commitPointOf } from './commit-point.decorator.ts';
import { MUTATING_OWN_TRANSACTION_ROUTES } from './own-transactions.check.ts';
import { ownTransactionsMutatingOf, ownTransactionsOf } from './own-transactions.decorator.ts';
import { SavepointTracker } from './savepoint-tracker.ts';
import {
  runInTenantTx,
  runOutsideTenantTx,
  type AuditDescription,
  type RunAccess,
} from './tenant-tx.ts';
import { sodOf } from '../sod/sod.decorator.ts';
import { checkSod, recordSod, SodViolation, type SodCheck } from '../sod/sod.service.ts';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** What a route declares for the access checks (TenantInterceptor.authorize). */
interface RouteChecks {
  readonly access: ReturnType<typeof routeAccess>;
  readonly stepUp: number | null;
  readonly stepUpWhen: ReturnType<typeof stepUpWhenOf>;
  readonly sod: ReturnType<typeof sodOf>;
}

/** The outcome of the access checks for one request (or one @OwnTransactions step). */
interface Authorized {
  readonly userId: string | null;
  readonly permissions: ReadonlySet<Permission>;
  readonly stepUpMet: boolean;
  readonly sodCheck: SodCheck | null;
}

/** Refusals of the access checks: each rolls back the request and is audited on its own. */
type AccessRefusal =
  PermissionDenied | MfaRequired | StepUpRequired | SodViolation | SelfGrantRefused;
const isAccessRefusal = (e: unknown): e is AccessRefusal =>
  e instanceof PermissionDenied ||
  e instanceof MfaRequired ||
  e instanceof StepUpRequired ||
  e instanceof SodViolation ||
  e instanceof SelfGrantRefused;

/** Who acts: the session's user or the API token's owner (ADR-0027), and the token if any. */
function actorOf(req: Request): { userId: string | null; tokenId: string | null } {
  const token = tokenPrincipalOf(req);
  return {
    userId: principalOf(req)?.userId ?? token?.userId ?? null,
    tokenId: token?.tokenId ?? null,
  };
}

/** What a check publishes to the handler (TenantTx.run, TenantTx.commit). */
const runAccessOf = (a: Authorized, stepUp: number | null): RunAccess => ({
  access: { userId: a.userId, permissions: a.permissions },
  stepUpVerified: a.stepUpMet ? stepUp : null,
});

/** A commit-point audit row is marked, so a request that failed later is not read as done (r15 L2). */
const commitPointAfter = (after: unknown): Record<string, unknown> =>
  after !== null && typeof after === 'object' && !Array.isArray(after)
    ? { ...(after as Record<string, unknown>), commit_point: true }
    : after === undefined
      ? { commit_point: true }
      : { value: after, commit_point: true };

const routeOf = (req: Request): string =>
  (req.route as { path?: string } | undefined)?.path ?? req.path;
const ipOf = (req: Request): string | null => (req.ip ? req.ip.replace(/^::ffff:/, '') : null);

/**
 * Wraps every non-public handler in one tenant transaction (design §6.7, SS-PLAT-28):
 * resolve tenant → 401 if none (before any SQL) → withTenant (SET LOCAL, fail-closed leak guard,
 * RQ-0013) → verify the session → on permission routes: MFA for finance roles (ADR-0025:
 * 403 mfa_required) → permission check (ADR-0023: the route's declared permission against the
 * user's active role grants; undeclared routes refused) → step-up (ADR-0025: 401
 * step_up_required when the route needs a fresher MFA authentication) → segregation of duties
 * on routes declaring `@SoD` (ADR-0026: 403 sod_violation, or a small-team exception) → handler
 * runs with the transaction in async-local storage (a mutating route without SoD may call the
 * commit point TenantTx.commit, ADR-0119) → the SoD step (and any exception) is
 * recorded → for a successful mutation, one audit row in the same transaction (design §6.8,
 * SS-PLAT-30) → commit or roll back.
 * Refused or failed requests write no audit row in the request transaction (it never commits);
 * a permission, MFA, step-up or SoD refusal is audited in its own transaction (SS-UC02-07,
 * SS-PLAT-20, SS-UC06-03, SS-UC05-05). Member routes (who am I, logout, step-up) need no MFA, so a finance
 * user without MFA can still step up.
 *
 * The permission check lives here, not in a Nest guard, because guards run before interceptors
 * and the verified principal exists only inside the tenant transaction (DL-0102).
 */
@Injectable()
export class TenantInterceptor implements NestInterceptor {
  constructor(
    @Inject(DB) private readonly db: Kysely<Database>,
    @Inject(TENANT_RESOLVER) private readonly resolver: TenantResolver,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(MFA_POLICY) private readonly mfa: MfaPolicy,
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const access = routeAccess(ctx.getHandler(), ctx.getClass());
    if (access.kind === 'public') return next.handle();
    const stepUp = stepUpOf(ctx.getHandler(), ctx.getClass(), access);
    const stepUpWhen = stepUpWhenOf(ctx.getHandler(), ctx.getClass());
    const sod = sodOf(ctx.getHandler());
    const own = ownTransactionsOf(ctx.getHandler());
    const ownMutating = ownTransactionsMutatingOf(ctx.getHandler());
    const routeName = `${ctx.getClass().name}.${ctx.getHandler().name}`;
    const declaresCommitPoint = commitPointOf(ctx.getHandler()) !== undefined;
    const req = ctx.switchToHttp().getRequest<Request>();
    return from(this.resolver.resolve(req)).pipe(
      mergeMap((answer) => {
        const claim = typeof answer === 'string' ? { tenantId: answer } : answer;
        if (!claim) throw new UnauthorizedException({ error: 'unauthenticated' });
        const authorize = (trx: Transaction<Database>) =>
          this.authorize(trx, req, claim, { access, stepUp, stepUpWhen, sod });
        const handled: Promise<unknown> = own
          ? this.runOwnTransactions(
              req,
              claim.tenantId,
              authorize,
              sod !== undefined,
              stepUp,
              next,
              {
                mutating: ownMutating,
                routeName,
              },
            )
          : withTenant(this.db, claim.tenantId, async (trx) => {
              const { userId, permissions, stepUpMet, sodCheck } = await authorize(trx);
              // The commit point (ADR-0119 and its r15 addendum): only on a route that declares
              // @CommitPoint, is mutating and has no SoD (the bootstrap check refuses the rest).
              // Its handler gets the transaction through a savepoint tracker, so a commit with an
              // open savepoint is refused. It audits the work it makes durable (marked
              // commit_point), commits on this same connection, and repeats the checks.
              const offered =
                declaresCommitPoint && !READ_METHODS.has(req.method) && sod === undefined;
              const savepoints = offered ? new SavepointTracker() : null;
              const commit = !savepoints
                ? null
                : async (audit: AuditDescription): Promise<RunAccess> => {
                    if (savepoints.open.length > 0) {
                      throw new Error(
                        `TenantTx.commit: savepoint ${savepoints.open.join(', ')} is still open (ADR-0119)`,
                      );
                    }
                    await this.writeAudit(trx, req, {
                      ...audit,
                      after: commitPointAfter(audit.after),
                    });
                    await commitAndContinue(trx, claim.tenantId);
                    return runAccessOf(await authorize(trx), stepUp);
                  };
              return runInTenantTx(
                savepoints ? trx.withPlugin(savepoints) : trx,
                { userId, permissions },
                async (scope) => {
                  // A route whose database guard needs the SoD exception first records it here
                  // (T-0289 secfix); the transaction rolls it back if the handler fails.
                  const recordFirst = sod?.recordBeforeHandler === true;
                  if (sodCheck && recordFirst)
                    await recordSod(trx, sodCheck, requestIdOf(req) ?? null);
                  const result = await lastValueFrom(next.handle(), { defaultValue: undefined });
                  if (sodCheck && !recordFirst)
                    await recordSod(trx, sodCheck, requestIdOf(req) ?? null);
                  if (!READ_METHODS.has(req.method)) await this.writeAudit(trx, req, scope.audit);
                  return result;
                },
                stepUpMet ? stepUp : null,
                { tenantId: claim.tenantId, commit },
              );
            });
        return from(handled).pipe(
          catchError((e: unknown) => {
            if (!isAccessRefusal(e)) throw e;
            return from(this.auditDenial(claim.tenantId, req, e)).pipe(
              mergeMap(() => {
                throw e;
              }),
            );
          }),
        );
      }),
    );
  }

  /**
   * The access checks, inside a tenant transaction: verify the session or token, then (permission
   * routes) MFA for finance roles, the permission, the step-up, and SoD. Throws a refusal.
   */
  private async authorize(
    trx: Transaction<Database>,
    req: Request,
    claim: TenantClaim,
    route: RouteChecks,
  ): Promise<Authorized> {
    const { access, stepUp, stepUpWhen, sod } = route;
    if (claim.verify) await claim.verify(trx, req);
    if (access.kind === 'undeclared') throw new PermissionDenied(null);
    // A session (principal) or an API token (ADR-0027), never both (resolver).
    const principal = principalOf(req);
    const token = tokenPrincipalOf(req);
    const userId = principal?.userId ?? token?.userId ?? null;
    const roles = userId ? await loadRoles(trx, userId) : [];
    const permissions = effectivePermissions(permissionsOf(roles), token?.scopes ?? null);
    if (access.kind === 'permission') {
      // A token was issued under a fresh MFA step-up, so it satisfies the MFA-role rule;
      // it never satisfies a step-up (below: no session principal → step_up_required).
      if (principal && rolesRequireMfa(roles) && !isMfa(principal, this.mfa)) {
        throw new MfaRequired();
      }
      // T-0537 (DL-1856): every declared permission must hold; the first missing one is named.
      for (const p of requiredPermissions(access)) {
        if (!permissions.has(p)) throw new PermissionDenied(p);
      }
    }
    // Whether this session meets the route's step-up, recorded for the handler (r8 F3).
    const stepUpMet =
      stepUp !== null &&
      principal !== undefined &&
      stepUpSatisfied(principal, stepUp, this.clock.now(), this.mfa);
    if (
      stepUp !== null &&
      !stepUpMet &&
      // A conditional step-up (ADR-0083) asks the route, under RLS, whether it applies.
      (stepUpWhen === null || (await stepUpWhen(req, trx)))
    ) {
      throw new StepUpRequired(stepUp);
    }
    let sodCheck: SodCheck | null = null;
    if (sod) {
      // SoD needs a permission route and an acting user (ADR-0026); otherwise fail closed.
      if (access.kind !== 'permission') throw new PermissionDenied(null);
      if (!userId) throw new PermissionDenied(access.permission);
      const subject = await sod.subjectFrom(req, trx, sod.step);
      // The actor already performed this step on the subject: a replay that writes nothing, so
      // nothing is checked or recorded again (T-0304 LOW-1; SodSubject.performedBy). Only on a
      // route that declares `replayBy: 'stored'` (T-0315 INFO-D, DL-1287); elsewhere ignored.
      const storedReplay = sod.replayBy === 'stored' && subject.performedBy === userId;
      if (!storedReplay) {
        sodCheck = await checkSod(trx, {
          step: sod.step,
          actorId: userId,
          permission: access.permission,
          subject,
          body: req.body as unknown,
        });
      }
    }
    return { userId, permissions, stepUpMet, sodCheck };
  }

  /**
   * A route marked @OwnTransactions (ADR-0108): the access checks run and commit in their own
   * tenant transaction, then the handler runs with NO transaction open, so it can call a slow
   * provider without holding a pooled connection or a lock. Each TenantTx.run opens a fresh tenant
   * transaction that repeats every access check first (a session revoked or a role removed
   * meanwhile stops the work) and publishes its result to the handler (TenantTx.stepUpVerified,
   * the request's permissions; T-0256). Only read-method routes without SoD may opt in; the
   * handler audits its own changes (there is no request-level audit row for read methods).
   * Anything else fails closed here and is refused at bootstrap (OwnTransactionsCheck).
   */
  private async runOwnTransactions(
    req: Request,
    tenantId: string,
    authorize: (trx: Transaction<Database>) => Promise<Authorized>,
    hasSod: boolean,
    stepUp: number | null,
    next: CallHandler,
    route: { mutating: boolean; routeName: string } = { mutating: false, routeName: '' },
  ): Promise<unknown> {
    // Defence in depth: OwnTransactionsCheck already refuses to boot with such a route (T-0256).
    // A mutating route needs the flag and a place on the pinned allow-list (DL-1855).
    const mutatingAllowed =
      route.mutating && MUTATING_OWN_TRANSACTION_ROUTES.has(route.routeName) && !hasSod;
    if ((!READ_METHODS.has(req.method) && !mutatingAllowed) || hasSod) {
      throw new Error('@OwnTransactions is only for read-method routes without @SoD (ADR-0108)');
    }
    const found = (a: Authorized): RunAccess => runAccessOf(a, stepUp);
    const first = await withTenant(this.db, tenantId, authorize);
    const mutating = !READ_METHODS.has(req.method);
    let audited = false;
    const result = await runOutsideTenantTx(
      (fn) => withTenant(this.db, tenantId, fn),
      async (trx) => found(await authorize(trx)),
      found(first),
      () => lastValueFrom(next.handle(), { defaultValue: undefined }),
      mutating
        ? {
            recordAudit: async (trx, audit) => {
              if (audited) throw new Error('AuditTrail.record: the request is already audited');
              await this.writeAudit(trx, req, audit);
            },
            // Security review 2 L1: counted only once the run that wrote the row committed.
            auditCommitted: () => {
              audited = true;
            },
          }
        : {},
    );
    // Every successful mutation is audited (design §6.8): a mutating own-transactions handler
    // that recorded no row is a programming error, answered 500 (DL-1855).
    if (mutating && !audited) {
      throw new Error(
        `${route.routeName}: a mutating @OwnTransactions route recorded no audit row`,
      );
    }
    return result;
  }

  /** The request audit row (design §6.8): one per successful mutation, and one per commit point. */
  private async writeAudit(
    trx: Transaction<Database>,
    req: Request,
    audit: AuditDescription | undefined,
  ): Promise<void> {
    const actor = actorOf(req);
    await trx
      .insertInto('audit.audit_log')
      .values({
        actor_type: actor.userId ? 'user' : 'system',
        actor_user_id: actor.userId,
        api_token_id: actor.tokenId,
        action: `${req.method} ${routeOf(req)}`,
        entity_type: audit?.entityType ?? 'request',
        entity_id: audit?.entityId ?? null,
        before: audit?.before === undefined ? null : JSON.stringify(audit.before),
        after: audit?.after === undefined ? null : JSON.stringify(audit.after),
        ip: ipOf(req),
        user_agent: req.headers['user-agent'] ?? null,
        request_id: requestIdOf(req) ?? null,
      })
      .execute();
  }

  /** The request transaction rolled back; the refusal is recorded in its own transaction. */
  private async auditDenial(tenantId: string, req: Request, e: AccessRefusal): Promise<void> {
    const session = principalOf(req);
    const actor = actorOf(req);
    const where = { method: req.method, route: routeOf(req) };
    const row =
      e instanceof SelfGrantRefused
        ? {
            action: 'self_grant_refused',
            entity_type: 'app_user',
            entity_id: e.userId,
            after: where,
          }
        : e instanceof PermissionDenied
          ? {
              action: 'permission_denied',
              entity_type: 'permission',
              entity_id: e.permission,
              after: { ...where, permission: e.permission },
            }
          : e instanceof SodViolation
            ? {
                action: 'sod_violation',
                entity_type: subjectTypeOf(e.step),
                entity_id: e.subjectId,
                after: { ...where, step: e.step, rule: e.rule },
              }
            : e instanceof MfaRequired
              ? {
                  action: 'mfa_required',
                  entity_type: 'session',
                  entity_id: session?.sessionId ?? null,
                  after: where,
                }
              : {
                  action: 'step_up_required',
                  entity_type: 'session',
                  entity_id: session?.sessionId ?? null,
                  after: { ...where, max_age: e.maxAge },
                };
    await withTenant(this.db, tenantId, (trx) =>
      trx
        .insertInto('audit.audit_log')
        .values({
          actor_type: actor.userId ? 'user' : 'system',
          actor_user_id: actor.userId,
          api_token_id: actor.tokenId,
          action: row.action,
          entity_type: row.entity_type,
          entity_id: row.entity_id,
          after: JSON.stringify(row.after),
          ip: ipOf(req),
          user_agent: req.headers['user-agent'] ?? null,
          request_id: requestIdOf(req) ?? null,
        })
        .execute(),
    );
  }
}
