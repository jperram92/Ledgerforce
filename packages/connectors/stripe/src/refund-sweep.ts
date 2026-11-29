/**
 * The nightly sweep for Stripe refunds that no refund document records (T-0208, ADR-0103,
 * RQ-0185; review r8 R2, r10 M1(c)).
 *
 * A stray is a live Stripe refund (pending, requires_action or succeeded) carrying a document's
 * `lf_refund_id` while that document is not approved, is approved but not recorded, or is
 * cancelled — or two live refunds for one document. `checkStripeCustomerRefund` finds one only
 * when a person checks that document; the sweep looks at every candidate each night.
 *
 * Money-out safety: the sweep and its handler only *look*. They never call a Stripe create, never
 * record a refund (no journal, no `stripe_refund` row, no status change) and never call
 * `checkStripeCustomerRefund` (which records). Recording stays a person's action: "Check with
 * Stripe" in the refund region, or approving an unapproved document (which adopts and sends
 * nothing).
 *
 *  - `stripeRefundSweepCandidates`: the company's Stripe documents that are requested, or were
 *    cancelled in the last SWEEP_CANCELLED_DAYS days (RQ-0185 finding 1).
 *  - `sweepStripeRefund`: one document, in the caller's tenant transaction (one per document): the
 *    party lock (an in-flight send has committed or rolled back), a re-read, the read-only lookup,
 *    and one outbox event `ar.refund.stripe_unrecorded` per stray document. Nothing is published
 *    while an earlier event of the document has not been delivered successfully to the handler
 *    (an open, ignored or retried Sync issue, or a delivery still queued): one report per document.
 *  - `stripeRefundUnrecordedHandler`: the event's handler repeats the look. While the stray is
 *    there it throws HELD_AT_STRIPE (permanent, `retryable: false`), so the dead letter becomes the
 *    Sync issue with a plain message; once the document is recorded or the stray is gone it
 *    succeeds and a retried issue resolves.
 *
 * T-0253 (RQ-0195, ADR-0112): the sweep also looks at paid Stripe documents of the last
 * SWEEP_PAID_DAYS days whose recorded Stripe refund has no failure record
 * (`stripeFailureSweepCandidates`, `sweepStripeRefundFailure`). One that Stripe now reports
 * `failed` or `canceled` (the webhook never arrived, or Stripe stopped retrying it) is published
 * once as `ar.refund.stripe_failure_unseen`. Its handler is the one exception to "only look": it
 * gives back what the webhook would have recorded, never more. It fetches Stripe's own refund
 * event (List Events, read-only) and runs the webhook's `processRefundEvent` on it: the GP-053
 * reversal, the failure record (unique per Stripe refund and event, so the webhook and the sweep
 * can never both reverse) and the `ar.refund.stripe_failed` notice. It still never calls a Stripe
 * create and never moves money: a failed refund gave nothing to the customer.
 */
import {
  getCustomerRefund,
  lockCustomerRefundParty,
  STRIPE_REFUND_UNRECORDED,
  STRIPE_REFUND_UNRECORDED_HANDLER,
  type CustomerRefundView,
  type DocumentOutbox,
} from '@ledgerforce/ar';
import type { Database } from '@ledgerforce/db';
import type { PostOptions } from '@ledgerforce/ledger';
import { sql, type Transaction } from 'kysely';
import type { StripeClient } from './client.ts';
import { refundsAtStripe, StripeRefundError } from './refund.ts';
import {
  failureNotPostableMessage,
  isRefundEventType,
  processRefundEvent,
  refundFactsOf,
  type RefundEventType,
  type RefundFacts,
} from './refund-failed.ts';
import { StripeWebhookError } from './webhook.ts';
import type { StripeEvent } from './webhook-signature.ts';

type Trx = Transaction<Database>;

/**
 * Outbox topic of a stray found by the sweep (ADR-0103) or of the delayed re-check after a
 * withdrawal (T-0255, ADR-0113), and its read-only handler whose dead letter is the Sync issue.
 * Defined in @ledgerforce/ar, whose bank-refund guard reads them (never renamed).
 */
export { STRIPE_REFUND_UNRECORDED, STRIPE_REFUND_UNRECORDED_HANDLER };
/** Cancelled documents are swept for this many days after their last change (RQ-0185). */
export const SWEEP_CANCELLED_DAYS = 30;

export type UnrecordedFinding =
  /** Review r8 R2: Stripe holds a live refund for a document nobody approved. */
  | 'held_unapproved'
  /** An approved, requested document Stripe holds a live refund for that is not recorded. */
  | 'held_unrecorded'
  /** Review r10 M1(c): Stripe holds a live refund for a cancelled document. */
  | 'held_cancelled'
  /** Two or more live refunds for one document (never adopted; checked by hand). */
  | 'several_live';

export interface UnrecordedStripeRefund {
  readonly refundId: string;
  readonly refundNo: string;
  readonly finding: UnrecordedFinding;
  readonly stripeRefundIds: readonly string[];
}

/** The company's Stripe refund documents the sweep looks at, oldest first. */
export async function stripeRefundSweepCandidates(trx: Trx, companyId: string): Promise<string[]> {
  const rows = (
    await sql<{ id: string }>`
      SELECT id::text FROM app.customer_refund
       WHERE company_id = ${companyId.toLowerCase()}::uuid AND method = 'stripe'
         AND (status = 'requested'
              OR (status = 'cancelled'
                  AND updated_at > clock_timestamp() - make_interval(days => ${SWEEP_CANCELLED_DAYS})))
       ORDER BY created_at, id`.execute(trx)
  ).rows;
  return rows.map((r) => r.id);
}

/**
 * What Stripe holds for one document that no document records, or null. Read-only at Stripe and in
 * the database; under the party lock, so it never races a send of the same customer.
 */
export async function findUnrecordedStripeRefund(
  trx: Trx,
  client: StripeClient,
  c: { companyId: string; refundId: string },
): Promise<UnrecordedStripeRefund | null> {
  const companyId = c.companyId.toLowerCase();
  const before = await getCustomerRefund(trx, companyId, c.refundId);
  if (before.method !== 'stripe') return null;
  await lockCustomerRefundParty(trx, companyId, before.partyId);
  const r = await getCustomerRefund(trx, companyId, before.refundId);
  if (r.status === 'paid') return null;
  const found = (finding: UnrecordedFinding, ids: readonly string[]) => ({
    refundId: r.refundId,
    refundNo: r.refundNo,
    finding,
    stripeRefundIds: ids,
  });
  try {
    const at = await refundsAtStripe(trx, client, companyId, r);
    if (!at.live) return null;
    return found(findingOf(r), [at.live.id]);
  } catch (e) {
    // Two live refunds for one document: the lookup refuses to choose (SENT_NOT_POSTED).
    if (e instanceof StripeRefundError && e.code === 'SENT_NOT_POSTED') {
      const ids = /\(([^)]*)\)/.exec(e.message)?.[1]?.split(', ') ?? [];
      return found(
        'several_live',
        ids.length > 0 ? ids : e.stripeRefundId ? [e.stripeRefundId] : [],
      );
    }
    throw e;
  }
}

const findingOf = (r: CustomerRefundView): UnrecordedFinding =>
  r.status === 'cancelled'
    ? 'held_cancelled'
    : r.approval === 'approved'
      ? 'held_unrecorded'
      : 'held_unapproved';

/** An earlier report of this document that has not been delivered successfully to the handler. */
async function reportOpen(trx: Trx, companyId: string, refundId: string): Promise<boolean> {
  const rows = (
    await sql<{ id: string }>`
      SELECT e.id::text FROM app.outbox_event e
       WHERE e.company_id = ${companyId}::uuid AND e.topic = ${STRIPE_REFUND_UNRECORDED}
         AND e.aggregate_id = ${refundId}::uuid
         AND NOT EXISTS (SELECT 1 FROM app.outbox_inbox i
                          WHERE i.event_id = e.id AND i.handler = ${STRIPE_REFUND_UNRECORDED_HANDLER})
       LIMIT 1`.execute(trx)
  ).rows;
  return rows.length > 0;
}

/**
 * Sweep one document: report it once (an outbox event) when Stripe holds a live refund no document
 * records. Returns the finding (null when there is none) and whether a report was published now.
 */
export async function sweepStripeRefund(
  trx: Trx,
  client: StripeClient,
  outbox: DocumentOutbox,
  c: { companyId: string; refundId: string },
): Promise<{ finding: UnrecordedFinding | null; published: boolean }> {
  const companyId = c.companyId.toLowerCase();
  const refundId = c.refundId.toLowerCase();
  const found = await findUnrecordedStripeRefund(trx, client, { companyId, refundId });
  if (!found) return { finding: null, published: false };
  if (await reportOpen(trx, companyId, found.refundId)) {
    return { finding: found.finding, published: false };
  }
  await outbox.publish(trx, {
    companyId,
    topic: STRIPE_REFUND_UNRECORDED,
    aggregateType: 'customer_refund',
    aggregateId: found.refundId,
    payload: {
      refundId: found.refundId,
      refundNo: found.refundNo,
      finding: found.finding,
      stripeRefundIds: [...found.stripeRefundIds],
    },
  });
  return { finding: found.finding, published: true };
}

/** The Sync issue's message: what Stripe holds and what a person does about it. */
export function unrecordedMessage(u: UnrecordedStripeRefund): string {
  const ids = u.stripeRefundIds.join(', ');
  const m =
    u.finding === 'held_unapproved'
      ? `Stripe holds refund ${ids} for refund ${u.refundNo}, which is not approved: the money has left or is leaving, but the books do not show it. An Approver approves ${u.refundNo} to record this Stripe refund (nothing more is sent), or it is dealt with in Stripe.`
      : u.finding === 'held_unrecorded'
        ? `Stripe holds refund ${ids} for approved refund ${u.refundNo}, but LedgerForce has not recorded it. An Approver opens the refund and chooses "Check with Stripe" to record it once; nothing more is sent.`
        : u.finding === 'held_cancelled'
          ? `Stripe holds refund ${ids} for cancelled refund ${u.refundNo}: money has left that no document records. Deal with it in Stripe; until then LedgerForce refunds nothing more to this customer through Stripe, and no bank refund for this customer is requested or approved while this issue is open (ignore it once it is dealt with).`
          : `Stripe holds several live refunds (${ids}) for refund ${u.refundNo}; nothing was recorded or sent. Check them in Stripe by hand.`;
  return m.slice(0, 1000);
}

interface UnrecordedEvent {
  readonly companyId: string | null;
  readonly aggregateId: string;
}

/** The report's handler (ADR-0103): read-only; fails permanently while the stray is there. */
/**
 * Security review r14 M1: the worker registers the read-only checks even without a Stripe key, so
 * a report never completes unanswered (which would hold a customer's bank refunds for good). Without
 * a client the check fails permanently: the dead letter is a Sync issue a person retries once the
 * key is set, or ignores with a note.
 */
const notConfigured = () =>
  new StripeRefundError(
    'STRIPE_NOT_CONFIGURED',
    'LedgerForce could not ask Stripe: the worker has no Stripe key (LF_STRIPE_SECRET_KEY). Set the key and retry this issue, or check the refund in the Stripe Dashboard and ignore this issue with a note saying what you found.',
  );

export function stripeRefundUnrecordedHandler(deps: { client: StripeClient | null }): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(trx: Trx, event: UnrecordedEvent): Promise<void>;
} {
  return {
    name: STRIPE_REFUND_UNRECORDED_HANDLER,
    topics: [STRIPE_REFUND_UNRECORDED],
    async handle(trx, event) {
      if (!event.companyId) throw new StripeRefundError('INVALID_REFUND', 'event has no company');
      if (!deps.client) throw notConfigured();
      const found = await findUnrecordedStripeRefund(trx, deps.client, {
        companyId: event.companyId,
        refundId: event.aggregateId,
      });
      if (found) {
        throw new StripeRefundError(
          'HELD_AT_STRIPE',
          unrecordedMessage(found),
          found.stripeRefundIds[0] ?? null,
        );
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// T-0253 (RQ-0195, ADR-0112, DL-1024..): recorded Stripe refunds that Stripe failed or canceled
// while the webhook never arrived (or kept being refused until Stripe stopped retrying).
// ---------------------------------------------------------------------------------------------

/**
 * Paid Stripe documents are swept for this many days after their paid date (RQ-0195): a card
 * refund can be returned by the issuer up to 30 days after it posts, a bank-transfer refund waits
 * 45 days in requires_action before it fails, and pending refunds take days to post; 120 days
 * covers both with a margin of more than a month.
 */
export const SWEEP_PAID_DAYS = 120;
/** Outbox topic of a recorded Stripe refund that Stripe now reports failed or canceled. */
export const STRIPE_REFUND_FAILURE_UNSEEN = 'ar.refund.stripe_failure_unseen';
/** Its handler: reverses it from Stripe's own event (GP-053); its dead letter is the Sync issue. */
export const STRIPE_REFUND_FAILURE_UNSEEN_HANDLER = 'stripe.refund.failure_sweep_check';

const DEAD_STATUS = new Set(['failed', 'canceled']);

export interface UnseenStripeRefundFailure {
  readonly refundId: string;
  readonly refundNo: string;
  readonly stripeRefundId: string;
  readonly stripeStatus: 'failed' | 'canceled';
  /** When Stripe created the refund (seconds): the start of the event lookup. */
  readonly created: number;
}

/**
 * The company's paid Stripe documents of the last SWEEP_PAID_DAYS days whose recorded Stripe
 * refund has no failure record, oldest first.
 */
export async function stripeFailureSweepCandidates(trx: Trx, companyId: string): Promise<string[]> {
  const rows = (
    await sql<{ id: string }>`
      SELECT r.id::text FROM app.customer_refund r
        JOIN app.stripe_refund s
          ON s.tenant_id = r.tenant_id AND s.company_id = r.company_id AND s.entry_id = r.entry_id
       WHERE r.company_id = ${companyId.toLowerCase()}::uuid AND r.method = 'stripe'
         AND r.status = 'paid'
         AND r.paid_on >= clock_timestamp()::date - ${SWEEP_PAID_DAYS}::int
         AND NOT EXISTS (SELECT 1 FROM app.stripe_refund_failure x
                          WHERE x.tenant_id = s.tenant_id AND x.company_id = s.company_id
                            AND x.stripe_refund_id = s.stripe_refund_id)
       ORDER BY r.paid_on, r.id`.execute(trx)
  ).rows;
  return rows.map((r) => r.id);
}

/**
 * The recorded Stripe refund of a paid document that Stripe now reports failed or canceled and
 * that has no failure record, or null. Read-only at Stripe and in the database; under the party
 * lock, so it never races a send, check, cancel or webhook of the same customer.
 */
export async function findUnseenStripeRefundFailure(
  trx: Trx,
  client: StripeClient,
  c: { companyId: string; refundId: string },
): Promise<UnseenStripeRefundFailure | null> {
  const companyId = c.companyId.toLowerCase();
  const before = await getCustomerRefund(trx, companyId, c.refundId);
  if (before.method !== 'stripe') return null;
  await lockCustomerRefundParty(trx, companyId, before.partyId);
  const r = await getCustomerRefund(trx, companyId, before.refundId);
  if (r.status !== 'paid' || !r.entryId) return null;
  const recorded = (
    await sql<{ stripe_refund_id: string; payment_intent_id: string; failed: boolean }>`
      SELECT s.stripe_refund_id, s.payment_intent_id,
             EXISTS (SELECT 1 FROM app.stripe_refund_failure x
                      WHERE x.tenant_id = s.tenant_id AND x.company_id = s.company_id
                        AND x.stripe_refund_id = s.stripe_refund_id) AS failed
        FROM app.stripe_refund s
       WHERE s.company_id = ${companyId}::uuid AND s.entry_id = ${r.entryId}::uuid`.execute(trx)
  ).rows[0];
  if (!recorded || recorded.failed) return null;
  const [atStripe] = await client.findRefunds(
    recorded.payment_intent_id,
    (x) => x.id === recorded.stripe_refund_id,
  );
  if (!atStripe || !DEAD_STATUS.has(atStripe.status)) return null;
  return {
    refundId: r.refundId,
    refundNo: r.refundNo,
    stripeRefundId: atStripe.id,
    stripeStatus: atStripe.status as 'failed' | 'canceled',
    created: atStripe.created,
  };
}

/** An earlier failure report of this Stripe refund not yet delivered successfully. */
async function failureReportOpen(
  trx: Trx,
  companyId: string,
  refundId: string,
  stripeRefundId: string,
): Promise<boolean> {
  const rows = (
    await sql<{ id: string }>`
      SELECT e.id::text FROM app.outbox_event e
       WHERE e.company_id = ${companyId}::uuid AND e.topic = ${STRIPE_REFUND_FAILURE_UNSEEN}
         AND e.aggregate_id = ${refundId}::uuid AND e.payload->>'stripeRefundId' = ${stripeRefundId}
         AND NOT EXISTS (SELECT 1 FROM app.outbox_inbox i
                          WHERE i.event_id = e.id AND i.handler = ${STRIPE_REFUND_FAILURE_UNSEEN_HANDLER})
       LIMIT 1`.execute(trx)
  ).rows;
  return rows.length > 0;
}

/**
 * Sweep one paid document: report it once (an outbox event) when Stripe failed or canceled its
 * recorded refund and no failure is recorded. The sweep itself records nothing.
 */
export async function sweepStripeRefundFailure(
  trx: Trx,
  client: StripeClient,
  outbox: DocumentOutbox,
  c: { companyId: string; refundId: string },
): Promise<{ finding: 'failed_at_stripe' | null; published: boolean }> {
  const companyId = c.companyId.toLowerCase();
  const found = await findUnseenStripeRefundFailure(trx, client, {
    companyId,
    refundId: c.refundId.toLowerCase(),
  });
  if (!found) return { finding: null, published: false };
  if (await failureReportOpen(trx, companyId, found.refundId, found.stripeRefundId)) {
    return { finding: 'failed_at_stripe', published: false };
  }
  await outbox.publish(trx, {
    companyId,
    topic: STRIPE_REFUND_FAILURE_UNSEEN,
    aggregateType: 'customer_refund',
    aggregateId: found.refundId,
    payload: {
      refundId: found.refundId,
      refundNo: found.refundNo,
      stripeRefundId: found.stripeRefundId,
      stripeStatus: found.stripeStatus,
    },
  });
  return { finding: 'failed_at_stripe', published: true };
}

/** The Sync issue's message when Stripe no longer lists the failure's event. */
export function failureEventGoneMessage(u: UnseenStripeRefundFailure): string {
  return `Stripe reports refund ${u.stripeRefundId} of refund ${u.refundNo} ${u.stripeStatus}, but its event is no longer listed by Stripe (events are kept 30 days), so LedgerForce cannot reverse it automatically. The books still show the refund paid and the customer's credit used. Confirm the failure in the Stripe Dashboard and correct the books by an approved journal, then ignore this issue.`.slice(
    0,
    1000,
  );
}

/**
 * The failure report's handler (T-0253): repeats the read-only look; if Stripe still reports the
 * recorded refund failed or canceled, it fetches Stripe's own refund event (List Events, read-only)
 * and runs the webhook's processRefundEvent on it in this transaction: the GP-053 reversal, the
 * failure record, the document cancelled and the `ar.refund.stripe_failed` notice, exactly once
 * (the failure record is unique per Stripe refund and per event). It never calls a Stripe create.
 * It fails permanently (`retryable: false`, dead letter → Sync issue) when the event is gone
 * (FAILURE_EVENT_GONE), when the engine refuses the reversal (REFUND_FAILURE_NOT_POSTED; a retry
 * once the period is open reverses), or when the event does not match the record.
 */
export function stripeRefundFailureUnseenHandler(deps: {
  client: StripeClient | null;
  outbox: DocumentOutbox;
  posting?: PostOptions;
}): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(trx: Trx, event: { companyId: string | null; aggregateId: string }): Promise<void>;
} {
  return {
    name: STRIPE_REFUND_FAILURE_UNSEEN_HANDLER,
    topics: [STRIPE_REFUND_FAILURE_UNSEEN],
    async handle(trx, event) {
      if (!event.companyId) throw new StripeRefundError('INVALID_REFUND', 'event has no company');
      const companyId = event.companyId.toLowerCase();
      const client = deps.client;
      if (!client) throw notConfigured();
      const found = await findUnseenStripeRefundFailure(trx, client, {
        companyId,
        refundId: event.aggregateId,
      });
      if (!found) return;
      const tenant = (
        await sql<{ t: string }>`SELECT current_setting('app.tenant_id') AS t`.execute(trx)
      ).rows[0]?.t;
      const candidates = await client.listRefundEvents(found.stripeRefundId, found.created);
      const usable = candidates
        .filter((e) => isRefundEventType(e.type))
        .map((e) => ({ e, facts: refundFactsOf(e) }))
        .find(
          (x) =>
            typeof x.facts === 'object' &&
            x.facts.status === found.stripeStatus &&
            x.facts.tenantId === tenant &&
            x.facts.companyId === companyId &&
            x.facts.refundId === found.refundId,
        );
      if (!usable) {
        throw new StripeRefundError(
          'FAILURE_EVENT_GONE',
          failureEventGoneMessage(found),
          found.stripeRefundId,
        );
      }
      const ev = usable.e as StripeEvent & { readonly type: RefundEventType };
      const facts = usable.facts as RefundFacts;
      try {
        const out = await processRefundEvent(trx, ev, facts, {
          mode: client.mode,
          outbox: deps.outbox,
          ...(deps.posting ? { posting: deps.posting } : {}),
        });
        if (out.kind === 'refund_reversed' || out.kind === 'refund_duplicate') return;
        throw new StripeRefundError(
          'FAILURE_EVENT_GONE',
          `${failureEventGoneMessage(found)} (Stripe event ${ev.id} was not usable: ${out.kind === 'ignored' ? out.reason : out.kind})`.slice(
            0,
            1000,
          ),
          found.stripeRefundId,
        );
      } catch (e) {
        if (!(e instanceof StripeWebhookError) || e.code !== 'NOT_POSTABLE' || !e.detail) throw e;
        const d = e.detail;
        throw new StripeRefundError(
          'REFUND_FAILURE_NOT_POSTED',
          failureNotPostableMessage({
            refundNo: d.refundNo,
            amount: d.amount,
            stripeRefundId: d.stripeRefundId,
            stripeStatus: d.stripeStatus,
            engineCode: d.engineCode,
            engineMessage: d.engineMessage,
          }).replace(
            'then resend the Stripe event from the Stripe Dashboard (Stripe also retries it for up to three days) and retry this issue',
            'then retry this issue',
          ),
          d.stripeRefundId,
        );
      }
    },
  };
}
