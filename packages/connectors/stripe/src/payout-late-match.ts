/**
 * A Stripe payout failure posted after the payout's GP-027 entry was matched to a statement line
 * dated after the failure → one Sync issue per payout (T-0466, T-0454 security review F3, DL-1658,
 * DL-1716).
 *
 * RQ-0251 Q4 / DL-1591: once a payout has failed, a deposit dated after the failure cannot come from
 * it. The 0112 guard refuses such a match once the failure is posted, but a match made before the
 * failure was ingested (a delayed webhook, the nightly sweep) stands: the guard governs new matches
 * only, and nothing is unmatched automatically (the person decides; the match may be under a
 * completed reconciliation, DL-1658). A line dated ON the failure date is not flagged: the money may
 * have arrived and returned (DL-1640).
 *
 * Where: a read-only handler on the `ledger.entry.posted` event that the posting engine writes in
 * the GP-061 posting's own transaction (the webhook and the nightly sweep both post with the outbox,
 * DL-1716). It runs after that transaction commits and reads committed state:
 * - match then failure: the failure took the payout's advisory lock (lockPayout) after the match
 *   committed, or waited for it (the 0112 guard takes the same lock), so the match is visible;
 * - failure then match: the 0112 guard refuses the match, so there is nothing to flag.
 * While the payout's GP-027 has an active match on a line dated after the failure date the handler
 * fails permanently (`retryable: false`): the outbox dead-letters the event at once and it becomes
 * one Sync issue naming the payout, its entry number, the line's bank account and date, and the
 * failure date. The failure date is the bank's date (T-0496, RQ-0263): app.payout_failure_bank_date,
 * the failure instant in the line's bank account statement zone, never before arrival. The 0112
 * guard (redefined in the T-0496 migration) calls the same function, so handler and guard agree.
 * A failure recorded before the instant was stored keeps its UTC date, and only then does the
 * message say the dates may differ by a day (T-0466 review L2). Once the person unmatches, a retry
 * succeeds and the issue resolves (T-0071). One GP-061 per payout (idempotency key) means one event
 * and so one issue per payout, however often Stripe redelivers the failure.
 *
 * Every other posting returns at once (source type check). No ledger write; no money in the message.
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';

type Trx = Transaction<Database>;

export const STRIPE_PAYOUT_LATE_MATCH_HANDLER = 'stripe.payout.late_match';
/** Must equal LEDGER_ENTRY_POSTED of @ledgerforce/outbox (structural, no dependency). */
const LEDGER_ENTRY_POSTED = 'ledger.entry.posted';
/** The GP-061 entry's source type (payout-webhook.ts postPayoutFailure). */
const FAILURE_SOURCE_TYPE = 'payments_stripe_payout_failure';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LateMatchedLine {
  /** The bank account's name, as the bank screens show it. */
  readonly bankAccount: string;
  readonly postedOn: string;
}

/** Permanent (retryable false): the outbox dead-letters it into the Sync issues inbox at once. */
export class StripePayoutLateMatchError extends Error {
  readonly retryable = false;
  readonly errorCode = 'PAYOUT_LATE_MATCH';
  readonly stripePayoutId: string;
  constructor(message: string, stripePayoutId: string) {
    super(message.slice(0, 1000));
    this.name = 'StripePayoutLateMatch';
    this.stripePayoutId = stripePayoutId;
  }
}

/**
 * The Sync issue's message (T-0466 review L2, L3; DL-1729; T-0496): which payout, its payout entry
 * by the number the journal screens show, the matched line by bank account and date (the bank
 * screens show no line ids), and what a person does next: check the statement before unmatching,
 * which cannot be undone (the 0112 guard then refuses the line for this payout). The failure date is
 * the bank's date in `bankZone`; for a failure recorded before its instant was stored (`bankZone`
 * null) it is Stripe's UTC date, and the message still says the dates may differ by a day. No
 * amounts, descriptions or internal ids. One entry has at most one active match
 * (`bank_match_entry_active_uq`), so there is one line.
 */
export function payoutLateMatchMessage(c: {
  stripePayoutId: string;
  failedOn: string;
  bankZone: string | null;
  entryNo: string;
  line: LateMatchedLine;
}): string {
  const when =
    c.bankZone === null ? `${c.failedOn} (UTC)` : `${c.failedOn} (the bank's date, ${c.bankZone})`;
  const hedge =
    c.bankZone === null
      ? ', but the bank dates its lines in its own time zone, so the dates may differ by a day.'
      : '.';
  return `Stripe payout ${c.stripePayoutId} failed on ${when}, but its payout entry ${c.entryNo} is matched to the statement line dated ${c.line.postedOn} on bank account ${c.line.bankAccount}. A deposit after the failure is unlikely to come from this payout${hedge} Check the bank statement before you unmatch: unmatching cannot be undone, because the line can then never be matched to this payout again. If the deposit is not this payout, unmatch the line on the bank reconciliation screen (reopen a completed reconciliation first) and match it to the right entry, then retry this issue to close it.`;
}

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
    async handle(trx, event) {
      if (event.payload?.['sourceType'] !== FAILURE_SOURCE_TYPE) return;
      if (!event.companyId || !UUID.test(event.aggregateId)) return;
      const { rows } = await sql<{
        stripe_payout_id: string;
        failed_on: string;
        bank_zone: string | null;
        posted_on: string;
        bank_account: string;
        entry_no: string | null;
      }>`
        SELECT x.stripe_payout_id,
               to_char(app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date,
                                                    l.bank_account_id), 'YYYY-MM-DD') AS failed_on,
               CASE WHEN x.failed_at IS NULL THEN NULL ELSE a.statement_timezone END AS bank_zone,
               to_char(l.posted_on, 'YYYY-MM-DD') AS posted_on, a.name AS bank_account,
               e.entry_no
          FROM app.stripe_payout_failure x
          JOIN app.stripe_payout p
            ON p.tenant_id = x.tenant_id AND p.company_id = x.company_id
           AND p.stripe_payout_id = x.stripe_payout_id
          JOIN app.journal_entry e
            ON e.tenant_id = p.tenant_id AND e.company_id = p.company_id AND e.id = p.entry_id
          JOIN app.bank_match m
            ON m.tenant_id = p.tenant_id AND m.journal_entry_id = p.entry_id AND m.status = 'matched'
          JOIN app.bank_statement_line l
            ON l.tenant_id = m.tenant_id AND l.id = m.statement_line_id
          JOIN app.bank_account a
            ON a.tenant_id = l.tenant_id AND a.id = l.bank_account_id
         WHERE x.company_id = ${event.companyId}::uuid AND x.entry_id = ${event.aggregateId}::uuid
           AND l.posted_on > app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date,
                                                          l.bank_account_id)
         ORDER BY l.posted_on, l.id`.execute(trx);
      const first = rows[0];
      if (!first) return;
      throw new StripePayoutLateMatchError(
        payoutLateMatchMessage({
          stripePayoutId: first.stripe_payout_id,
          failedOn: first.failed_on,
          bankZone: first.bank_zone,
          entryNo: first.entry_no ?? '(no number)',
          line: { bankAccount: first.bank_account, postedOn: first.posted_on },
        }),
        first.stripe_payout_id,
      );
    },
  };
}
