import { SetMetadata } from '@nestjs/common';

export const COMMIT_POINT = 'lf:commitPoint';

/**
 * The handler may call `TenantTx.commit(audit)` (ADR-0119 and its r15 addendum): make the request's
 * work so far durable, with its own audit row, and go on in a new transaction on the same
 * connection. Such a request is no longer all-or-nothing, so the route must say why in `reason`
 * (an ADR reference). Only for a mutating route without `@SoD` or `@OwnTransactions`; the API
 * refuses to start otherwise (OwnTransactionsCheck) and the allow-list is pinned by a test.
 * Handler-level only.
 */
export const CommitPoint = (reason: string): MethodDecorator => SetMetadata(COMMIT_POINT, reason);

export function commitPointOf(handler: object): string | undefined {
  const v = Reflect.getMetadata(COMMIT_POINT, handler) as unknown;
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
