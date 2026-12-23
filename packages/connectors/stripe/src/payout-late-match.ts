/**
 * T-0466 (skeleton for the RED tests): a Stripe payout failure posted after the payout's GP-027
 * entry was matched to a statement line dated after the failure raises a Sync issue.
 */
import type { Database } from '@ledgerforce/db';
import type { Transaction } from 'kysely';

type Trx = Transaction<Database>;

export const STRIPE_PAYOUT_LATE_MATCH_HANDLER = 'stripe.payout.late_match';
/** Must equal LEDGER_ENTRY_POSTED of @ledgerforce/outbox (structural, no dependency). */
const LEDGER_ENTRY_POSTED = 'ledger.entry.posted';

export function stripePayoutLateMatchHandler(): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(
    trx: Trx,
    event: { companyId: string | null; aggregateId: string; payload?: Record<string, unknown> },
  ): Promise<void>;
} {
  return {
    name: STRIPE_PAYOUT_LATE_MATCH_HANDLER,
    topics: [LEDGER_ENTRY_POSTED],
    async handle() {
      // RED skeleton: no check yet.
    },
  };
}
