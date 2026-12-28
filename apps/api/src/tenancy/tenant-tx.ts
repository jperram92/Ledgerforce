import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';
import type { Database } from '@ledgerforce/db';
import type { Permission } from '@ledgerforce/shared/rbac';
import type { Transaction } from 'kysely';

/** What a handler says about the entity it changed; written to the audit row (design §6.8). */
export interface AuditDescription {
  entityType: string;
  entityId?: string;
  before?: unknown;
  after?: unknown;
}

/** Who is acting and what they may do, loaded once per request by TenantInterceptor (ADR-0023). */
export interface RequestAccess {
  userId: string | null;
  permissions: ReadonlySet<Permission>;
}

/** Opens a fresh tenant transaction that repeats the access checks first (ADR-0108). */
export type TenantRunner = <T>(fn: (trx: Transaction<Database>) => Promise<T>) => Promise<T>;

/** What one access check found: who acts, what they may do, and the step-up it verified. */
export interface RunAccess {
  access: RequestAccess;
  /** The step-up max age (seconds) the check verified the session against, or null. */
  stepUpVerified: number | null;
}

interface RequestScope {
  /** The request's tenant transaction; null on an @OwnTransactions route (use `run`). */
  trx: Transaction<Database> | null;
  /** Only on an @OwnTransactions route. */
  run: TenantRunner | null;
  access: RequestAccess;
  audit?: AuditDescription;
  /**
   * The step-up max age (seconds) TenantInterceptor verified this request's session against, or
   * null when it verified none (security review r8 F3). On an @OwnTransactions route, the result
   * of the latest check (each TenantTx.run replaces it, T-0256).
   */
  stepUpVerified: number | null;
  /** True inside a TenantTx.run callback: a nested run is refused (T-0256, review r13 I2). */
  inRun?: boolean;
  /** The request's verified tenant (set by TenantInterceptor on a request transaction). */
  tenantId?: string;
  /**
   * The commit point of a mutating request transaction without SoD (ADR-0119), else null: audits
   * and commits the work so far on the same connection, goes on in a new tenant transaction and
   * returns the result of the repeated access checks.
   */
  commit?: ((audit: AuditDescription) => Promise<RunAccess>) | null;
  /**
   * Only on a mutating @OwnTransactions route (DL-1855): writes the request audit row in the
   * given run transaction and marks the request audited.
   */
  recordAudit?: ((trx: Transaction<Database>, audit: AuditDescription) => Promise<void>) | null;
  /**
   * Called once a run that recorded the audit row has committed (security review 2 L1): only then
   * does the request count as audited.
   */
  auditCommitted?: (() => void) | null;
  /** Inside a run: whether this run recorded the audit row. */
  runAudit?: { recorded: boolean };
}

const storage = new AsyncLocalStorage<RequestScope>();

/** Runs `fn` with `trx` as the current request's tenant transaction. */
export function runInTenantTx<T>(
  trx: Transaction<Database>,
  access: RequestAccess,
  fn: (scope: RequestScope) => Promise<T>,
  stepUpVerified: number | null = null,
  extra: Pick<RequestScope, 'tenantId' | 'commit'> = {},
): Promise<T> {
  const scope: RequestScope = { trx, run: null, access, stepUpVerified, ...extra };
  return storage.run(scope, () => fn(scope));
}

/**
 * Runs `fn` for an @OwnTransactions route (ADR-0108): no transaction is open; handlers open
 * short ones with TenantTx.run. Each run opens a tenant transaction with `open`, repeats the
 * access checks in it with `authorize` and then publishes their result (permissions, step-up) to
 * the handler before its callback runs (T-0256, review r13 L1). A run started from inside a run's
 * callback is refused: it would wait for a second pooled connection while holding the first
 * (review r13 I2). Runs the handler starts side by side are allowed.
 */
export function runOutsideTenantTx<T>(
  open: TenantRunner,
  authorize: (trx: Transaction<Database>) => Promise<RunAccess>,
  first: RunAccess,
  fn: () => Promise<T>,
  extra: Pick<RequestScope, 'recordAudit' | 'auditCommitted'> = {},
): Promise<T> {
  const request: RequestScope = {
    trx: null,
    run: null,
    access: first.access,
    stepUpVerified: first.stepUpVerified,
    ...extra,
  };
  request.run = async <R>(work: (trx: Transaction<Database>) => Promise<R>): Promise<R> => {
    if (storage.getStore()?.inRun) {
      throw new Error(
        'TenantTx.run cannot be nested: use the trx of the run you are in (ADR-0108)',
      );
    }
    const runAudit = { recorded: false };
    const result = await open(async (trx) => {
      const now = await authorize(trx);
      request.access = now.access;
      request.stepUpVerified = now.stepUpVerified;
      return storage.run({ ...request, inRun: true, runAudit }, () => work(trx));
    });
    // `open` resolved: the run committed, its audit row with it.
    if (runAudit.recorded) request.auditCommitted?.();
    return result;
  };
  return storage.run(request, fn);
}

export function scope(): RequestScope {
  const s = storage.getStore();
  if (!s) throw new Error('called outside a tenant transaction (route marked @Public?)');
  return s;
}

/** Handlers read the request's tenant transaction from here; it exists only inside the interceptor. */
@Injectable()
export class TenantTx {
  get(): Transaction<Database> {
    const trx = scope().trx;
    if (!trx) throw new Error('this route runs its own transactions (@OwnTransactions): use run()');
    return trx;
  }

  /**
   * On an @OwnTransactions route only (ADR-0108): run `fn` in a new tenant transaction, committed
   * when `fn` returns, after the session, permission and step-up checks have been repeated in it.
   * From then on `stepUpVerified` and the request's permissions are those of this check. Not
   * from inside another run's `fn` (refused).
   */
  async run<T>(fn: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
    const run = scope().run;
    if (!run) throw new Error('TenantTx.run is only for @OwnTransactions routes (ADR-0108)');
    return run(fn);
  }

  /**
   * The commit point (ADR-0119, T-0265): makes the request's work so far durable — with an audit
   * row described by `audit` — and goes on in a new transaction on the same connection (the
   * `get()` transaction object stays valid; transaction-local settings other than the tenant
   * end). The access checks are repeated first in the new transaction and published as for
   * `run`; a refusal stops the rest of the request (which then rolls back to this point).
   * Only on mutating routes without @SoD that have a request transaction; refused otherwise, and
   * on an aborted transaction (nothing is committed then).
   */
  async commit(audit: AuditDescription): Promise<void> {
    const s = scope();
    if (!s.trx || !s.commit) {
      throw new Error(
        'TenantTx.commit: this route has no commit point (read method, @SoD or @OwnTransactions; ADR-0119)',
      );
    }
    const now = await s.commit(audit);
    s.access = now.access;
    s.stepUpVerified = now.stepUpVerified;
  }

  /** The request's verified tenant id (never from the request body). */
  tenantId(): string {
    const t = scope().tenantId;
    if (!t) throw new Error('no verified tenant on this request');
    return t;
  }

  /**
   * True when the interceptor verified, for this request, a step-up at least as fresh as
   * `maxAgeSeconds` (security review r8 F3): a handler that finds it needs step-up only after
   * reading its data re-checks here instead of trusting the route's condition.
   */
  stepUpVerified(maxAgeSeconds: number): boolean {
    const v = scope().stepUpVerified;
    return v !== null && v <= maxAgeSeconds;
  }
}

/** Handlers describe what they changed; the interceptor writes one audit row per successful mutation. */
@Injectable()
export class AuditTrail {
  describe(d: AuditDescription): void {
    scope().audit = d;
  }

  /**
   * On a mutating @OwnTransactions route only (DL-1855): write the request audit row now, in
   * `trx` — the run transaction that makes the change — so the row and the change commit
   * together. The interceptor refuses to answer when such a route recorded none. Refused on
   * every other route (their audit row is written by the interceptor from `describe`).
   */
  async record(trx: Transaction<Database>, d: AuditDescription): Promise<void> {
    const s = scope();
    if (!s.recordAudit || !s.runAudit) {
      throw new Error(
        'AuditTrail.record is only for mutating @OwnTransactions routes, inside TenantTx.run (DL-1855)',
      );
    }
    await s.recordAudit(trx, d);
    s.runAudit.recorded = true;
  }
}
