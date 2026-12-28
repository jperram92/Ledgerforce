import { SetMetadata } from '@nestjs/common';

export const OWN_TRANSACTIONS = 'lf:ownTransactions';

/**
 * The handler runs with no request transaction open and opens its own short tenant transactions
 * with `TenantTx.run` (ADR-0108, T-0243): for a read-method route that must call a slow external
 * service (an OAuth code exchange) between two writes. TenantInterceptor still runs every access
 * check first, and repeats them at the start of each `TenantTx.run`. Not allowed with `@SoD`.
 * Handler-level only.
 *
 * `{ mutating: true }` (DL-1855, the ADR-0108 amendment of T-0518 security review 1 L7): also a
 * mutating route without `@SoD` that is on the pinned allow-list MUTATING_OWN_TRANSACTION_ROUTES
 * (own-transactions.check.ts). Such a handler must write its request audit row with
 * `AuditTrail.record(trx, …)` inside the run that makes its change; the interceptor refuses to
 * answer (500) when it did not. Anything else is refused at bootstrap and per request.
 */
export const OwnTransactions = (opts: { mutating?: true } = {}): MethodDecorator =>
  SetMetadata(OWN_TRANSACTIONS, opts.mutating === true ? 'mutating' : true);

export function ownTransactionsOf(handler: object): boolean {
  const v: unknown = Reflect.getMetadata(OWN_TRANSACTIONS, handler);
  return v === true || v === 'mutating';
}

/** True only for `@OwnTransactions({ mutating: true })`. */
export function ownTransactionsMutatingOf(handler: object): boolean {
  return Reflect.getMetadata(OWN_TRANSACTIONS, handler) === 'mutating';
}
