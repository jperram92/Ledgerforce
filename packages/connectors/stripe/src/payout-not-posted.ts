/**
 * A Stripe payout LedgerForce keeps failing to post → one Sync issue per payout (T-0448, the T-0402
 * security review L3, ADR-0142, DL-1622).
 *
 * A failed payout whose failure carries a fee, a payout in a closed period or an unexpected GP-027
 * shape throws every time: the webhook answers 5xx until Stripe gives up, and the nightly sweep
 * (payout-sweep.ts) fails after its retries, night after night. On the sweep job's final attempt
 * each payout that still threw is reported once, as an outbox event (topic
 * `payments.stripe_payout.not_posted`, aggregate = the owner company, payload = ids, the status,
 * and the error's class and code — never its text). The report's handler is read-only, as the
 * refund precedent (review r13 M2, refund-failed.ts): while the payout is not fully posted it fails
 * permanently (`retryable: false`), so the outbox dead-letters it at once and it lands in the Sync
 * issues inbox naming the payout; once the payout has posted (the cause was fixed and the next
 * sweep or a resent Stripe event posted it) it succeeds and a retried issue resolves.
 *
 * One report per payout and status, ever (looked up by topic, company, payout id and status), so
 * the inbox shows one issue per payout and status however many nights it fails; a later dead letter
 * of the same event re-opens that issue (migration 0030 model). A payout reported `paid` (GP-027
 * missing) that later fails at Stripe gets its own `failed` report (GP-061 missing), so it is never
 * silenced by the earlier one (T-0448 security review F1, DL-1628). Each report's handler checks
 * the posting its own status needs: GP-027 for `paid`, GP-027 and GP-061 for `failed`.
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';

export const STRIPE_PAYOUT_NOT_POSTED = 'payments.stripe_payout.not_posted';
export const STRIPE_PAYOUT_NOT_POSTED_HANDLER = 'stripe.payout.not_posted';

const PO = /^po_[A-Za-z0-9]{8,64}$/;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,99}$/;
const CODE = /^[A-Za-z0-9_]{1,64}$/;

type Trx = Transaction<Database>;

/** Structurally the outbox's `publish` (the worker wires `enqueue`). */
export interface PayoutNotPostedOutbox {
  publish(
    trx: Trx,
    event: {
      companyId: string;
      topic: string;
      aggregateType: string;
      aggregateId: string;
      payload: Record<string, unknown>;
    },
  ): Promise<void>;
}

export interface PayoutNotPostedReport {
  readonly companyId: string;
  readonly stripePayoutId: string;
  readonly status: 'paid' | 'failed';
  /** The thrown error's class (`name`) and code, if any: no message text (review L4). */
  readonly errorClass: string;
  readonly errorCode: string | null;
}

/** The class and code of a thrown value, safe to log or store: never its message (review L4). */
export function errorSummary(error: unknown): { errorClass: string; errorCode: string | null } {
  const e = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
  const name = typeof e['name'] === 'string' && NAME.test(e['name']) ? e['name'] : 'Error';
  // Our errors carry `errorCode`; the Stripe client's StripeApiError `stripeCode` (review I-a).
  const raw =
    typeof e['errorCode'] === 'string'
      ? e['errorCode']
      : typeof e['stripeCode'] === 'string'
        ? e['stripeCode']
        : e['code'];
  const code = typeof raw === 'string' && CODE.test(raw) ? raw : null;
  return { errorClass: name, errorCode: code };
}

/**
 * Report a payout that could not be posted, once per payout and status (in the caller's tenant
 * transaction). Returns false when that payout was already reported with that status.
 */
export async function reportPayoutNotPosted(
  trx: Trx,
  outbox: PayoutNotPostedOutbox,
  r: PayoutNotPostedReport,
): Promise<boolean> {
  if (!PO.test(r.stripePayoutId)) throw new TypeError('reportPayoutNotPosted: not a payout id');
  const seen = (
    await sql<{ id: string }>`
      SELECT id::text FROM app.outbox_event
       WHERE company_id = ${r.companyId}::uuid AND topic = ${STRIPE_PAYOUT_NOT_POSTED}
         AND payload->>'stripePayoutId' = ${r.stripePayoutId}
         AND payload->>'status' = ${r.status}
       LIMIT 1`.execute(trx)
  ).rows[0];
  if (seen) return false;
  const summary = errorSummary({ name: r.errorClass, errorCode: r.errorCode });
  await outbox.publish(trx, {
    companyId: r.companyId,
    topic: STRIPE_PAYOUT_NOT_POSTED,
    aggregateType: 'company',
    aggregateId: r.companyId,
    payload: {
      version: 1,
      stripePayoutId: r.stripePayoutId,
      status: r.status,
      errorClass: summary.errorClass,
      errorCode: summary.errorCode,
    },
  });
  return true;
}

/** Permanent (retryable false): the outbox dead-letters it into the Sync issues inbox at once. */
export class StripePayoutNotPostedError extends Error {
  readonly retryable = false;
  readonly errorCode: 'PAYOUT_NOT_POSTED' | 'INVALID_REPORT';
  readonly stripePayoutId: string | null;
  constructor(
    code: 'PAYOUT_NOT_POSTED' | 'INVALID_REPORT',
    message: string,
    stripePayoutId: string | null,
  ) {
    super(message.slice(0, 1000));
    this.name = 'StripePayoutNotPosted';
    this.errorCode = code;
    this.stripePayoutId = stripePayoutId;
  }
}

/** The Sync issue's message: which payout, why (class and code), and what a person does next. */
export function payoutNotPostedMessage(c: {
  stripePayoutId: string;
  status: 'paid' | 'failed';
  errorClass: string;
  errorCode: string | null;
}): string {
  const what =
    c.status === 'failed'
      ? 'its GP-027 payout and GP-061 failure entries are not both posted'
      : 'its GP-027 entry is not posted';
  return `Stripe ${c.status} payout ${c.stripePayoutId} could not be posted by the nightly sweep after its retries (${c.errorClass}${c.errorCode ? `: ${c.errorCode}` : ''}); ${what}. Check the worker log for the payout id, fix the cause (e.g. open the period, or a failure with a fee that no golden posting covers), let the next nightly sweep post it or resend the Stripe event from the Stripe Dashboard, then retry this issue to close it.`;
}

/**
 * The report's handler: read-only. Succeeds once the payout is fully posted (GP-027, and GP-061 for
 * a failed payout); otherwise fails permanently with the message naming the payout.
 */
export function stripePayoutNotPostedHandler(): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(
    trx: Trx,
    event: { companyId: string | null; aggregateId: string; payload?: Record<string, unknown> },
  ): Promise<void>;
} {
  return {
    name: STRIPE_PAYOUT_NOT_POSTED_HANDLER,
    topics: [STRIPE_PAYOUT_NOT_POSTED],
    async handle(trx, event) {
      const p = event.payload ?? {};
      const po = typeof p['stripePayoutId'] === 'string' ? p['stripePayoutId'] : '';
      if (!event.companyId || !PO.test(po)) {
        throw new StripePayoutNotPostedError(
          'INVALID_REPORT',
          'the payout report names no company or no Stripe payout',
          null,
        );
      }
      const companyId = event.companyId.toLowerCase();
      const status = p['status'] === 'paid' ? 'paid' : 'failed';
      const { rows } = await sql<{ payout: boolean; failure: boolean }>`
        SELECT EXISTS (SELECT 1 FROM app.stripe_payout
                        WHERE company_id = ${companyId}::uuid AND stripe_payout_id = ${po}) AS payout,
               EXISTS (SELECT 1 FROM app.stripe_payout_failure
                        WHERE company_id = ${companyId}::uuid AND stripe_payout_id = ${po}) AS failure`.execute(
        trx,
      );
      const s = rows[0];
      if (s?.payout && (status === 'paid' || s.failure)) return;
      const summary = errorSummary({ name: p['errorClass'], errorCode: p['errorCode'] });
      throw new StripePayoutNotPostedError(
        'PAYOUT_NOT_POSTED',
        payoutNotPostedMessage({ stripePayoutId: po, status, ...summary }),
        po,
      );
    },
  };
}
