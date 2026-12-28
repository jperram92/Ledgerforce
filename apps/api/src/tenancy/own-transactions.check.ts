import { Injectable, RequestMethod, type OnModuleInit, type Type } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { DiscoveryService } from '@nestjs/core';
import { sodOf } from '../sod/sod.decorator.ts';
import { commitPointOf } from './commit-point.decorator.ts';
import { ownTransactionsMutatingOf, ownTransactionsOf } from './own-transactions.decorator.ts';

const READ = new Set<RequestMethod>([RequestMethod.GET, RequestMethod.HEAD, RequestMethod.OPTIONS]);

/**
 * The mutating routes that may run their own transactions (DL-1855, the ADR-0108 amendment of
 * T-0518 security review 1 L7): each waits up to 15 s for a Salesforce token exchange, and a
 * request transaction would hold a pooled connection all that time. Each writes its audit row
 * with AuditTrail.record inside the run that makes its change. Adding a route needs a DL entry.
 */
export const MUTATING_OWN_TRANSACTION_ROUTES: ReadonlySet<string> = new Set([
  'SalesforceConnectionController.connect',
  'SalesforceConnectionController.check',
]);

/**
 * Every handler of `controllers` that uses @OwnTransactions where it is not allowed (ADR-0108 and
 * its T-0256 addendum): with a route method other than GET, HEAD or OPTIONS (ALL included), or
 * with @SoD. Such a route would lose the request audit row, the SoD check and record, and the
 * single-transaction rollback. Each entry reads `Class.method (METHOD[, @SoD])`.
 */
export function ownTransactionsMisuse(controllers: readonly Type[]): string[] {
  const out: string[] = [];
  for (const r of routesOf(controllers)) {
    if (!ownTransactionsOf(r.handler)) continue;
    const mutating = !READ.has(r.method);
    const sod = sodOf(r.handler) !== undefined;
    // DL-1855: a mutating route is allowed with `{ mutating: true }`, without @SoD and on the
    // pinned list; ALL never (it would match read and write methods alike).
    const flagged = ownTransactionsMutatingOf(r.handler);
    const listed =
      flagged &&
      !sod &&
      r.method !== RequestMethod.ALL &&
      MUTATING_OWN_TRANSACTION_ROUTES.has(r.name);
    if ((mutating && !listed) || sod) {
      out.push(
        `${r.name} (${RequestMethod[r.method]}${sod ? ', @SoD' : ''}${flagged && !listed ? ', not allow-listed' : ''})`,
      );
    }
  }
  return out;
}

/** The mounted mutating routes that declare `@OwnTransactions({ mutating: true })`. */
export function mutatingOwnTransactionRoutes(controllers: readonly Type[]): string[] {
  return routesOf(controllers)
    .filter((r) => ownTransactionsMutatingOf(r.handler) && !READ.has(r.method))
    .map((r) => r.name);
}

/**
 * Every handler that declares @CommitPoint where it is not allowed (ADR-0119 r15 addendum): a
 * read-method route, an @SoD route (the SoD record belongs to the one decision) or an
 * @OwnTransactions route (no request transaction). `Class.method (METHOD[, @SoD][, @OwnTransactions])`.
 */
export function commitPointMisuse(controllers: readonly Type[]): string[] {
  const out: string[] = [];
  for (const r of routesOf(controllers)) {
    if (commitPointOf(r.handler) === undefined) continue;
    const read = READ.has(r.method);
    const sod = sodOf(r.handler) !== undefined;
    const own = ownTransactionsOf(r.handler);
    if (read || sod || own) {
      out.push(
        `${r.name} (${RequestMethod[r.method]}${sod ? ', @SoD' : ''}${own ? ', @OwnTransactions' : ''})`,
      );
    }
  }
  return out;
}

/** The routes that declare @CommitPoint, as `Class.method` (the allow-list a test pins). */
export function commitPointRoutes(controllers: readonly Type[]): string[] {
  return routesOf(controllers)
    .filter((r) => commitPointOf(r.handler) !== undefined)
    .map((r) => r.name);
}

/**
 * The route handlers of `controllers`, inherited ones included. Security review r14 L5: Nest
 * mounts inherited route methods too, so walk the prototype chain (nearest definition wins, as
 * for a call) and read descriptors, never running a getter.
 */
function routesOf(
  controllers: readonly Type[],
): { name: string; handler: object; method: RequestMethod }[] {
  const out: { name: string; handler: object; method: RequestMethod }[] = [];
  for (const cls of controllers) {
    const seen = new Set<string>();
    for (
      let proto: object | null = cls.prototype as object;
      proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto) as object | null
    ) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === 'constructor' || seen.has(key)) continue;
        seen.add(key);
        const handler = Object.getOwnPropertyDescriptor(proto, key)?.value as unknown;
        if (typeof handler !== 'function') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
        if (method === undefined) continue; // not a route: the decorators have no effect
        out.push({ name: `${cls.name}.${key}`, handler, method });
      }
    }
  }
  return out;
}

/**
 * Bootstrap check (T-0256, security review r13 M1): walks the controllers actually mounted and
 * refuses to start the API when one misuses @OwnTransactions or (T-0265, review r15 M1)
 * @CommitPoint. `app.listen()` runs it (OnModuleInit)
 * before the HTTP server listens. TenantInterceptor keeps its per-request refusal as well.
 */
@Injectable()
export class OwnTransactionsCheck implements OnModuleInit {
  constructor(private readonly discovery: DiscoveryService) {}

  onModuleInit(): void {
    const controllers = this.discovery
      .getControllers()
      .map((w) => w.metatype)
      .filter((t): t is Type => typeof t === 'function');
    const bad = ownTransactionsMisuse(controllers);
    if (bad.length > 0) {
      throw new Error(
        `@OwnTransactions is only for GET, HEAD or OPTIONS routes without @SoD (ADR-0108): ${bad.join(', ')}`,
      );
    }
    const commits = commitPointMisuse(controllers);
    if (commits.length > 0) {
      throw new Error(
        `@CommitPoint is only for mutating routes without @SoD or @OwnTransactions (ADR-0119): ${commits.join(', ')}`,
      );
    }
  }
}
