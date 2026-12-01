/**
 * A Stripe refund that fails after LedgerForce recorded it paid (T-0229, ADR-0112, RQ-0194,
 * GP-053; security review r10 I1).
 *
 * A Stripe refund is recorded (GP-006 Stripe variant, refund allocated to the credit note,
 * document paid) as soon as Stripe holds it live (ADR-0091). Stripe can later report it `failed`
 * (the money goes back to the merchant's balance) or `canceled` (no money moved). The signed
 * webhook events `refund.updated`, `refund.failed` and `charge.refund.updated` carry the Refund
 * object (RQ-0194 S4); handleStripeWebhook (webhook.ts) has verified the signature and timestamp
 * and routes the event here inside the tenant named by the signed metadata (withTenant, RLS FORCE).
 *
 * processRefundEvent acts only on `failed` / `canceled` of a refund recorded in that tenant and
 * company, with the same PaymentIntent, cents and currency, whose document is the metadata's
 * `lf_refund_id`, paid by that refund's entry. Under the customer's party lock (the lock of every
 * send, check and cancel) it, in one transaction:
 *  1. reverses the refund's allocation to the credit note (reverseAllocation) and the GP-006 entry
 *     (reverse(): source ledger_reversal, key `stripe-refund-failed:<re_…>`), dated the failure
 *     (the event's `created` in the tenant's report time zone, never before the paid date; the
 *     engine moves it to the first open period) — GP-053;
 *  2. records `app.stripe_refund_failure` (event id UNIQUE; one per Stripe refund and document);
 *  3. moves the document paid → cancelled (@ledgerforce/ar markCustomerRefundFailed; the 0087
 *     guard checks the failure row and the reversed entry), writes the audit row and publishes
 *     `ar.refund.stripe_failed`, whose read-only handler's dead letter is the Sync issue.
 * Idempotent per Stripe refund: a redelivery, or another of the three events of one failure, is
 * `refund_duplicate`. It never calls Stripe, so it can never move money. A reversal the engine
 * refuses writes nothing and throws StripeWebhookError NOT_POSTABLE (→ 503, Stripe retries).
 */
import {
  getCustomerRefund,
  lockCustomerRefundParty,
  markCustomerRefundFailed,
  RefundError,
} from '@ledgerforce/ar';
import type { Database } from '@ledgerforce/db';
import {
  AllocationError,
  PeriodLockedError,
  PostingError,
  resolvePostingDate,
  reverse,
  reverseAllocation,
  storedSourceType,
  subledgerEntriesOf,
} from '@ledgerforce/ledger';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';
import { StripeRefundError, stripeRefundToday } from './refund.ts';
import type { StripeEvent } from './webhook-signature.ts';
import {
  StripeWebhookError,
  type IgnoredReason,
  type NotPostableDetail,
  type StripeWebhookConfig,
  type WebhookOutcome,
} from './webhook.ts';

type Trx = Transaction<Database>;

/** The Stripe events that carry a Refund whose status changed (RQ-0194 S4). */
export const REFUND_EVENT_TYPES = [
  'refund.updated',
  'refund.failed',
  'charge.refund.updated',
] as const;
export type RefundEventType = (typeof REFUND_EVENT_TYPES)[number];
export const isRefundEventType = (t: string): t is RefundEventType =>
  (REFUND_EVENT_TYPES as readonly string[]).includes(t);

/** Outbox topic of a recorded refund that Stripe failed or canceled (ADR-0112). */
export const STRIPE_REFUND_FAILED = 'ar.refund.stripe_failed';
/** Its read-only handler, whose dead letter is the Sync issue. Never rename. */
export const STRIPE_REFUND_FAILED_HANDLER = 'stripe.refund.failed_notice';
/** Review r13 M2: a failure whose reversal the engine refused (one per Stripe refund). */
export const STRIPE_REFUND_FAILURE_NOT_POSTABLE = 'ar.refund.stripe_failure_not_postable';
/** Its read-only handler, whose dead letter is the Sync issue. Never rename. */
export const STRIPE_REFUND_FAILURE_NOT_POSTABLE_HANDLER = 'stripe.refund.failure_not_postable';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RE = /^re_[A-Za-z0-9]{1,250}$/;
const PI = /^pi_[A-Za-z0-9]{1,250}$/;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const STATUSES = new Set(['pending', 'requires_action', 'succeeded', 'failed', 'canceled']);

export interface RefundFacts {
  readonly id: string;
  readonly status: string;
  readonly cents: number;
  readonly currency: string;
  readonly paymentIntentId: string;
  readonly failureReason: string | null;
  readonly tenantId: string;
  readonly companyId: string;
  readonly refundId: string;
}

/** The facts needed from a Refund event object, or why it is not ours / not usable. */
export function refundFactsOf(event: StripeEvent): RefundFacts | IgnoredReason {
  const o = event.data.object;
  const meta = (
    typeof o['metadata'] === 'object' && o['metadata'] !== null ? o['metadata'] : {}
  ) as Record<string, unknown>;
  const tenantId = meta['lf_tenant_id'];
  const companyId = meta['lf_company_id'];
  const refundId = meta['lf_refund_id'];
  if (tenantId === undefined && companyId === undefined && refundId === undefined) {
    return 'not_ledgerforce';
  }
  const reason = o['failure_reason'];
  if (
    o['object'] !== 'refund' ||
    typeof o['id'] !== 'string' ||
    !RE.test(o['id']) ||
    typeof o['status'] !== 'string' ||
    !STATUSES.has(o['status']) ||
    typeof o['amount'] !== 'number' ||
    !Number.isSafeInteger(o['amount']) ||
    o['amount'] <= 0 ||
    typeof o['currency'] !== 'string' ||
    !/^[a-z]{3}$/i.test(o['currency']) ||
    typeof o['payment_intent'] !== 'string' ||
    !PI.test(o['payment_intent']) ||
    (reason !== undefined &&
      reason !== null &&
      (typeof reason !== 'string' || !REASON.test(reason))) ||
    typeof tenantId !== 'string' ||
    !UUID.test(tenantId) ||
    typeof companyId !== 'string' ||
    !UUID.test(companyId) ||
    typeof refundId !== 'string' ||
    !UUID.test(refundId)
  ) {
    return 'malformed_refund';
  }
  return {
    id: o['id'],
    status: o['status'],
    cents: o['amount'],
    currency: o['currency'].toUpperCase(),
    paymentIntentId: o['payment_intent'],
    failureReason: typeof reason === 'string' ? reason : null,
    tenantId,
    companyId,
    refundId,
  };
}

const isLedgerRefusal = (e: unknown) =>
  e instanceof PostingError || e instanceof PeriodLockedError || e instanceof AllocationError;

async function failureByRefund(trx: Trx, companyId: string, stripeRefundId: string) {
  return trx
    .selectFrom('app.stripe_refund_failure')
    .select(['refund_id', 'event_id'])
    .where('company_id', '=', companyId)
    .where('stripe_refund_id', '=', stripeRefundId)
    .executeTakeFirst();
}

/**
 * Process one verified refund event inside its tenant's transaction (see the header). Live
 * statuses and anything that does not match the recorded refund are ignored; nothing is written.
 */
export async function processRefundEvent(
  trx: Trx,
  event: StripeEvent & { readonly type: RefundEventType },
  r: RefundFacts,
  cfg: Pick<StripeWebhookConfig, 'mode' | 'outbox' | 'posting' | 'request'>,
): Promise<WebhookOutcome> {
  const ignored = (reason: IgnoredReason): WebhookOutcome => ({
    kind: 'ignored',
    eventId: event.id,
    reason,
  });
  if (event.livemode !== (cfg.mode === 'live')) return ignored('livemode_mismatch');
  if (r.status !== 'failed' && r.status !== 'canceled') return ignored('refund_live');
  const companyId = r.companyId;
  const duplicate = (): WebhookOutcome => ({
    kind: 'refund_duplicate',
    eventId: event.id,
    stripeRefundId: r.id,
  });

  const recorded = await trx
    .selectFrom('app.stripe_refund')
    .select(['payment_intent_id', 'amount', 'currency', 'entry_id'])
    .where('company_id', '=', companyId)
    .where('stripe_refund_id', '=', r.id)
    .executeTakeFirst();
  if (!recorded) return ignored('unknown_refund');
  if (await failureByRefund(trx, companyId, r.id)) return duplicate();
  if (
    recorded.payment_intent_id !== r.paymentIntentId ||
    recorded.currency !== r.currency ||
    !new Decimal(recorded.amount).times(100).eq(r.cents)
  ) {
    return ignored('refund_mismatch');
  }
  const before = await getCustomerRefund(trx, companyId, r.refundId).catch((e: unknown) => {
    if (e instanceof RefundError && e.code === 'REFUND_NOT_FOUND') return null;
    throw e;
  });
  if (!before) return ignored('refund_mismatch');
  await lockCustomerRefundParty(trx, companyId, before.partyId);
  // Under the lock: a concurrent delivery of a sibling event may just have committed.
  if (await failureByRefund(trx, companyId, r.id)) return duplicate();
  const doc = await getCustomerRefund(trx, companyId, before.refundId);
  if (doc.method !== 'stripe' || doc.status !== 'paid' || doc.entryId !== recorded.entry_id) {
    return ignored('refund_mismatch');
  }
  const entryId = recorded.entry_id;
  const paidOn = doc.paidOn ?? doc.refundDate;
  const reportedOn = await stripeRefundToday(trx, new Date(event.created * 1000));
  const failedOn = reportedOn < paidOn ? paidOn : reportedOn;
  const memo = `Stripe ${r.status} refund ${r.id} of ${doc.refundNo}`;

  let reversalEntryId: string;
  let reversedOn: string;
  try {
    // Review r13 L2: the engine's effective date for the reversal (the tenant lock-date policy may
    // move it to the first open date); the allocation reversal, the entry reversal and the failure
    // record all carry it. A refusal (PERIOD_LOCKED) is a ledger refusal like the engine's own.
    const effective = (
      await resolvePostingDate(trx, {
        companyId,
        entryDate: failedOn,
        sourceType: storedSourceType('ledger.reversal'),
      })
    ).entryDate;
    // GP-053 (1): undo the refund's allocation to the credit note, so the entry can be reversed
    // (reverse() refuses allocated items, postings.md Q11) and the credit is open again.
    const [item] = await subledgerEntriesOf(trx, entryId);
    if (!item) throw new PostingError('NOT_REVERSIBLE', `refund entry ${entryId} has no open item`);
    const allocations = (
      await sql<{ id: string }>`
        SELECT a.id::text FROM app.allocation a
         WHERE a.company_id = ${companyId}::uuid AND a.reversal_of_id IS NULL
           AND (a.from_entry_id = ${item.id}::uuid OR a.to_entry_id = ${item.id}::uuid)
           AND NOT EXISTS (SELECT 1 FROM app.allocation x
                            WHERE x.company_id = a.company_id AND x.reversal_of_id = a.id)
         ORDER BY a.id`.execute(trx)
    ).rows;
    for (const a of allocations) {
      await reverseAllocation(trx, {
        companyId,
        idempotencyKey: `stripe-refund-failed-alloc:${a.id}`,
        allocationId: a.id,
        allocationDate: effective,
        memo,
      });
    }
    // GP-053 (2): the mirror of the GP-006 Stripe entry, its item allocated to the refund's.
    const reversed = await reverse(
      trx,
      {
        companyId,
        entryId,
        idempotencyKey: `stripe-refund-failed:${r.id}`,
        entryDate: effective,
        memo,
      },
      cfg.posting ?? {},
    );
    reversalEntryId = reversed.entryId;
    reversedOn = reversed.entryDate;
  } catch (e) {
    if (!isLedgerRefusal(e)) throw e;
    // Nothing is written (the caller's transaction rolls back); Stripe retries the event.
    const engineCode = String((e as { code?: unknown }).code ?? (e as Error).name);
    const engineMessage = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    throw new StripeWebhookError(
      'NOT_POSTABLE',
      `Stripe ${r.status} refund ${r.id} of ${doc.refundNo} could not be reversed: ${engineMessage}`,
      {
        companyId,
        refundId: doc.refundId,
        refundNo: doc.refundNo,
        amount: doc.amount,
        stripeRefundId: r.id,
        stripeStatus: r.status,
        stripeEventId: event.id,
        failedOn,
        engineCode,
        engineMessage,
      },
    );
  }

  await trx
    .insertInto('app.stripe_refund_failure')
    .values({
      company_id: companyId,
      stripe_refund_id: r.id,
      refund_id: doc.refundId,
      event_id: event.id,
      event_type: event.type,
      livemode: event.livemode,
      event_created_at: new Date(event.created * 1000),
      stripe_status: r.status,
      failure_reason: r.failureReason,
      entry_id: entryId,
      reversal_entry_id: reversalEntryId,
      failed_on: reversedOn,
    })
    .execute();
  await markCustomerRefundFailed(trx, { companyId, refundId: doc.refundId, entryId });
  await trx
    .insertInto('audit.audit_log')
    .values({
      actor_type: 'integration',
      actor_user_id: null,
      action: 'stripe.refund_failed',
      entity_type: 'customer_refund',
      entity_id: doc.refundId,
      before: JSON.stringify({ status: 'paid', entryId, paidOn: doc.paidOn }),
      after: JSON.stringify({
        status: 'cancelled',
        stripeEventId: event.id,
        stripeRefundId: r.id,
        stripeStatus: r.status,
        failureReason: r.failureReason,
        reversalEntryId,
        failedOn: reversedOn,
      }),
      ip: cfg.request?.ip ?? null,
      user_agent: null,
      request_id: cfg.request?.requestId ?? null,
    })
    .execute();
  await cfg.outbox.publish(trx, {
    companyId,
    topic: STRIPE_REFUND_FAILED,
    aggregateType: 'customer_refund',
    aggregateId: doc.refundId,
    payload: {
      refundId: doc.refundId,
      refundNo: doc.refundNo,
      stripeRefundId: r.id,
      stripeStatus: r.status,
      failureReason: r.failureReason,
      reversalEntryId,
      stripeEventId: event.id,
    },
  });
  return {
    kind: 'refund_reversed',
    eventId: event.id,
    refundId: doc.refundId,
    refundNo: doc.refundNo,
    stripeRefundId: r.id,
    status: r.status,
    reversalEntryId,
    failedOn: reversedOn,
  };
}

export interface StripeRefundFailureView {
  readonly stripeRefundId: string;
  readonly status: 'failed' | 'canceled';
  readonly failureReason: string | null;
  readonly failedOn: string;
  /** The reversed GP-006 Stripe entry. */
  readonly entryId: string;
  readonly reversalEntryId: string;
  readonly eventId: string;
  /** ISO timestamp the failure was received. */
  readonly receivedAt: string;
}

/** The failure recorded for a refund document (T-0229), or null. */
export async function stripeRefundFailureOf(
  trx: Trx,
  companyId: string,
  refundId: string,
): Promise<StripeRefundFailureView | null> {
  if (!UUID.test(refundId.toLowerCase())) return null;
  const row = (
    await sql<{
      stripe_refund_id: string;
      stripe_status: 'failed' | 'canceled';
      failure_reason: string | null;
      failed_on: string;
      entry_id: string;
      reversal_entry_id: string;
      event_id: string;
      received_at: string;
    }>`
      SELECT stripe_refund_id, stripe_status, failure_reason, event_id,
             to_char(failed_on, 'YYYY-MM-DD') AS failed_on,
             entry_id::text, reversal_entry_id::text,
             to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS received_at
        FROM app.stripe_refund_failure
       WHERE company_id = ${companyId.toLowerCase()}::uuid
         AND refund_id = ${refundId.toLowerCase()}::uuid`.execute(trx)
  ).rows[0];
  return row
    ? {
        stripeRefundId: row.stripe_refund_id,
        status: row.stripe_status,
        failureReason: row.failure_reason,
        failedOn: row.failed_on,
        entryId: row.entry_id,
        reversalEntryId: row.reversal_entry_id,
        eventId: row.event_id,
        receivedAt: row.received_at,
      }
    : null;
}

/** The Sync issue's message: what Stripe did, what LedgerForce did, what a person does next. */
export function refundFailedMessage(c: {
  refundNo: string;
  amount: string;
  failure: StripeRefundFailureView;
}): string {
  const why = c.failure.failureReason ? ` (${c.failure.failureReason})` : '';
  return `Stripe ${c.failure.status} refund ${c.failure.stripeRefundId}${why} for refund ${c.refundNo} of ${new Decimal(c.amount).toFixed(2)} after LedgerForce had recorded it paid: the customer did not get the money. LedgerForce reversed the refund on ${c.failure.failedOn} and cancelled ${c.refundNo}; the customer's credit is open again. Request a new refund (it needs approval as usual) or keep the credit, then retry or ignore this issue.`.slice(
    0,
    1000,
  );
}

/**
 * The notice's handler (ADR-0112): read-only. While the customer has no refund document newer than
 * the failure, it fails permanently (REFUND_FAILED_AT_STRIPE, `retryable: false`), so the dead
 * letter becomes the Sync issue naming the document; afterwards it succeeds.
 */
export function stripeRefundFailedHandler(): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(trx: Trx, event: { companyId: string | null; aggregateId: string }): Promise<void>;
} {
  return {
    name: STRIPE_REFUND_FAILED_HANDLER,
    topics: [STRIPE_REFUND_FAILED],
    async handle(trx, event) {
      if (!event.companyId) throw new StripeRefundError('INVALID_REFUND', 'event has no company');
      const companyId = event.companyId.toLowerCase();
      const failure = await stripeRefundFailureOf(trx, companyId, event.aggregateId);
      if (!failure) return;
      const doc = await getCustomerRefund(trx, companyId, event.aggregateId);
      const newer = (
        await sql<{ id: string }>`
          SELECT r.id::text FROM app.customer_refund r
           WHERE r.company_id = ${companyId}::uuid AND r.party_id = ${doc.partyId}::uuid
             AND r.id <> ${doc.refundId}::uuid AND r.status <> 'cancelled'
             AND r.created_at > ${failure.receivedAt}::timestamptz
           LIMIT 1`.execute(trx)
      ).rows[0];
      if (newer) return;
      throw new StripeRefundError(
        'REFUND_FAILED_AT_STRIPE',
        refundFailedMessage({ refundNo: doc.refundNo, amount: doc.amount, failure }),
        failure.stripeRefundId,
      );
    },
  };
}

/**
 * Review r13 M2: a failure whose reversal the engine refused is reported once per Stripe refund,
 * in its own committed transaction (the webhook's transaction rolled back and answers 503, so
 * Stripe still retries). Idempotent: a retry of the event publishes nothing more.
 */
export async function reportFailureNotPostable(
  trx: Trx,
  outbox: StripeWebhookConfig['outbox'],
  d: NotPostableDetail,
): Promise<boolean> {
  const seen = (
    await sql<{ id: string }>`
      SELECT id::text FROM app.outbox_event
       WHERE company_id = ${d.companyId}::uuid AND topic = ${STRIPE_REFUND_FAILURE_NOT_POSTABLE}
         AND aggregate_id = ${d.refundId}::uuid AND payload->>'stripeRefundId' = ${d.stripeRefundId}
       LIMIT 1`.execute(trx)
  ).rows[0];
  if (seen) return false;
  await outbox.publish(trx, {
    companyId: d.companyId,
    topic: STRIPE_REFUND_FAILURE_NOT_POSTABLE,
    aggregateType: 'customer_refund',
    aggregateId: d.refundId,
    payload: { ...d },
  });
  return true;
}

/** The Sync issue's message for a failure LedgerForce could not reverse. */
export function failureNotPostableMessage(c: {
  refundNo: string;
  amount: string;
  stripeRefundId: string;
  stripeStatus: string;
  engineCode: string;
  engineMessage: string;
}): string {
  return `Stripe ${c.stripeStatus} refund ${c.stripeRefundId} for refund ${c.refundNo} of ${new Decimal(c.amount).toFixed(2)}, but LedgerForce could not reverse it (${c.engineCode}: ${c.engineMessage}). The books still show the refund paid and the customer's credit used. Open the period for reversals, or set the lock-date policy to post on the first open date; then resend the Stripe event from the Stripe Dashboard (Stripe also retries it for up to three days) and retry this issue.`.slice(
    0,
    1000,
  );
}

/**
 * The not-postable report's handler (review r13 M2): read-only. While no failure is recorded for
 * the Stripe refund it fails permanently (REFUND_FAILURE_NOT_POSTED, `retryable: false`), so the
 * dead letter becomes the Sync issue naming the document; once the reversal has been recorded (a
 * later delivery of the event succeeded) it succeeds and a retried issue resolves.
 */
export function stripeRefundFailureNotPostableHandler(): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(
    trx: Trx,
    event: {
      companyId: string | null;
      aggregateId: string;
      payload?: Record<string, unknown>;
    },
  ): Promise<void>;
} {
  return {
    name: STRIPE_REFUND_FAILURE_NOT_POSTABLE_HANDLER,
    topics: [STRIPE_REFUND_FAILURE_NOT_POSTABLE],
    async handle(trx, event) {
      if (!event.companyId) throw new StripeRefundError('INVALID_REFUND', 'event has no company');
      const companyId = event.companyId.toLowerCase();
      const p = event.payload ?? {};
      const re = typeof p['stripeRefundId'] === 'string' ? p['stripeRefundId'] : '';
      if (!RE.test(re)) {
        throw new StripeRefundError('INVALID_REFUND', 'event names no Stripe refund');
      }
      if (await failureByRefund(trx, companyId, re)) return;
      const doc = await getCustomerRefund(trx, companyId, event.aggregateId);
      const text = (k: string, dflt: string) => {
        const v = p[k];
        return typeof v === 'string' ? v : dflt;
      };
      throw new StripeRefundError(
        'REFUND_FAILURE_NOT_POSTED',
        failureNotPostableMessage({
          refundNo: doc.refundNo,
          amount: doc.amount,
          stripeRefundId: re,
          stripeStatus: text('stripeStatus', 'failed'),
          engineCode: text('engineCode', 'NOT_POSTABLE'),
          engineMessage: text('engineMessage', 'the engine refused the reversal'),
        }),
        re,
      );
    },
  };
}
