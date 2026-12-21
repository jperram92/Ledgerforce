/**
 * Stripe webhook → card receipt into Stripe clearing (T-0074, GP-003, RQ-0104, ADR-0049).
 *
 * handleStripeWebhook verifies the raw body's signature and timestamp before anything is parsed
 * or read (WebhookSignatureError → HTTP 400), then acts only on `payment_intent.succeeded`
 * carrying the `lf_*` metadata LedgerForce put on the invoice's Payment Link (T-0073). The
 * tenant comes from that signed metadata and the work runs in withTenant (RLS FORCE); the invoice
 * must have a Payment Link stored in that tenant and company, and currency and livemode must
 * match. A receipt is then posted through the AR receipt service (posting engine, source type
 * payments_stripe_charge): Dr the company's Stripe clearing account / Cr AR control (party),
 * allocated to the invoice up to its open amount — any excess stays as customer credit.
 *
 * Replay protection: the event id is stored once (UNIQUE) with the receipt; the receipt is keyed
 * by the PaymentIntent id; a transaction-scoped advisory lock serialises deliveries of one
 * PaymentIntent. A repeat answers `duplicate` and changes nothing. Money via decimal.js; the
 * amount is integer cents from Stripe, divided exactly.
 */
import type { DocumentOutbox } from '@ledgerforce/ar';
import { PAYMENT_RECEIVED, receiptWriteBack, recordReceipt } from '@ledgerforce/ar';
import { withTenant, type Database } from '@ledgerforce/db';
import type { PostOptions } from '@ledgerforce/ledger';
import { Decimal } from 'decimal.js';
import { sql, type Kysely, type Transaction } from 'kysely';
import {
  isRefundEventType,
  processRefundEvent,
  refundFactsOf,
  reportFailureNotPostable,
} from './refund-failed.ts';
import {
  isPayoutEventType,
  processPayoutEvent,
  type PayoutIgnoredReason,
  type PayoutOutcome,
  type StripePayoutWebhookConfig,
} from './payout-webhook.ts';
import { parseStripeEvent, verifyStripeSignature, type StripeEvent } from './webhook-signature.ts';

type Trx = Transaction<Database>;

export const PAYMENT_SUCCEEDED = 'payment_intent.succeeded';

/** What a NOT_POSTABLE refusal reports (T-0229 review r13 M2); ids and codes, no secrets. */
export interface NotPostableDetail {
  readonly companyId: string;
  readonly refundId: string;
  readonly refundNo: string;
  readonly amount: string;
  readonly stripeRefundId: string;
  readonly stripeStatus: string;
  readonly stripeEventId: string;
  readonly failedOn: string;
  readonly engineCode: string;
  readonly engineMessage: string;
}

export class StripeWebhookError extends Error {
  /** NOT_POSTABLE (T-0229): the engine refused a failed refund's reversal; Stripe retries. */
  readonly code: 'NOT_CONFIGURED' | 'NOT_POSTABLE';
  readonly detail: NotPostableDetail | null;
  constructor(
    code: StripeWebhookError['code'],
    message: string,
    detail: NotPostableDetail | null = null,
  ) {
    super(message);
    this.name = 'StripeWebhookError';
    this.code = code;
    this.detail = detail;
  }
}

const defaultLog = (line: Record<string, unknown>) => {
  console.warn(JSON.stringify(line));
};

export interface StripeWebhookConfig {
  /** Endpoint signing secrets (whsec_…); several during a roll. From configuration only. */
  readonly secrets: readonly string[];
  /** The deployment's Stripe mode; an event of the other mode is not posted. */
  readonly mode: 'test' | 'live';
  /** Document events (the `payment.received` write-back snapshot), same transaction. */
  readonly outbox: DocumentOutbox;
  /** The posting engine's outbox. */
  readonly posting?: PostOptions;
  /** Unix seconds; defaults to the system clock. */
  readonly now?: () => number;
  /** Request context for the audit row (design §6.8). */
  readonly request?: { readonly ip: string | null; readonly requestId: string | null };
  /** Structured log sink (review r13 M2); defaults to one JSON line on stderr. */
  readonly log?: (line: Record<string, unknown>) => void;
  /**
   * T-0130 (ADR-0138, DL-1486): the company that owns this deployment's Stripe payouts and the
   * client that lists their balance transactions. Omitted: payout events are ignored and logged.
   */
  readonly payouts?: StripePayoutWebhookConfig;
}

export type IgnoredReason =
  | 'unhandled_event_type'
  | 'not_ledgerforce'
  | 'malformed_payment_intent'
  | 'livemode_mismatch'
  | 'unknown_invoice'
  | 'no_payment_link'
  | 'currency_mismatch'
  /** T-0229 (ADR-0112): refund events. */
  | 'malformed_refund'
  | 'unknown_refund'
  | 'refund_mismatch'
  | 'refund_live'
  /** T-0130 (ADR-0138): payout events that do not post (yet). */
  | PayoutIgnoredReason
  /** T-0458 (ADR-0049 amendment 1): an event of a connected account (`event.account`). */
  | 'connected_account_event';

export type WebhookOutcome =
  | {
      readonly kind: 'receipt';
      readonly eventId: string;
      readonly receiptId: string;
      readonly receiptNo: string;
      readonly entryId: string;
      readonly invoiceId: string;
      readonly amount: string;
      readonly unallocated: string;
    }
  | { readonly kind: 'duplicate'; readonly eventId: string; readonly receiptId: string }
  /** T-0229: a recorded Stripe refund that Stripe failed or canceled was reversed (GP-053). */
  | {
      readonly kind: 'refund_reversed';
      readonly eventId: string;
      readonly refundId: string;
      readonly refundNo: string;
      readonly stripeRefundId: string;
      readonly status: 'failed' | 'canceled';
      readonly reversalEntryId: string;
      readonly failedOn: string;
    }
  /** T-0229: that failure was already processed (a redelivery or a sibling event). */
  | { readonly kind: 'refund_duplicate'; readonly eventId: string; readonly stripeRefundId: string }
  /** T-0130: a payout posted as GP-027, or already posted (redelivery or the other event). */
  | Exclude<PayoutOutcome, { readonly kind: 'ignored' }>
  | { readonly kind: 'ignored'; readonly eventId: string; readonly reason: IgnoredReason };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PI = /^pi_[A-Za-z0-9]{1,250}$/;

interface PaymentIntentFacts {
  readonly id: string;
  readonly cents: number;
  readonly currency: string;
  readonly livemode: boolean;
  readonly tenantId: string;
  readonly companyId: string;
  readonly invoiceId: string;
}

/** The facts this connector needs from a payment_intent.succeeded object, or why it is not ours. */
function paymentIntentOf(event: StripeEvent): PaymentIntentFacts | IgnoredReason {
  const o = event.data.object;
  const meta = (
    typeof o['metadata'] === 'object' && o['metadata'] !== null ? o['metadata'] : {}
  ) as Record<string, unknown>;
  const tenantId = meta['lf_tenant_id'];
  const companyId = meta['lf_company_id'];
  const invoiceId = meta['lf_invoice_id'];
  if (tenantId === undefined && companyId === undefined && invoiceId === undefined) {
    return 'not_ledgerforce';
  }
  const cents = o['amount_received'];
  const currency = o['currency'];
  if (
    o['object'] !== 'payment_intent' ||
    o['status'] !== 'succeeded' ||
    typeof o['id'] !== 'string' ||
    !PI.test(o['id']) ||
    typeof cents !== 'number' ||
    !Number.isSafeInteger(cents) ||
    cents <= 0 ||
    typeof currency !== 'string' ||
    !/^[a-z]{3}$/i.test(currency) ||
    typeof o['livemode'] !== 'boolean' ||
    typeof tenantId !== 'string' ||
    !UUID.test(tenantId) ||
    typeof companyId !== 'string' ||
    !UUID.test(companyId) ||
    typeof invoiceId !== 'string' ||
    !UUID.test(invoiceId)
  ) {
    return 'malformed_payment_intent';
  }
  return {
    id: o['id'],
    cents,
    currency: currency.toUpperCase(),
    livemode: o['livemode'],
    tenantId,
    companyId,
    invoiceId,
  };
}

/**
 * The Stripe connector settings (postings Q2): the clearing account GP-003 debits and, for payouts
 * (GP-027, T-0075), the fees expense account, the bank GL account payouts arrive in and the Stripe
 * supplier party. Omitted payout fields keep their stored values.
 */
export async function setStripeSettings(
  trx: Trx,
  companyId: string,
  s: {
    clearingAccountId: string;
    feeAccountId?: string;
    payoutAccountId?: string;
    stripePartyId?: string;
  },
): Promise<void> {
  const payout = {
    ...(s.feeAccountId ? { fee_account_id: s.feeAccountId } : {}),
    ...(s.payoutAccountId ? { payout_account_id: s.payoutAccountId } : {}),
    ...(s.stripePartyId ? { stripe_party_id: s.stripePartyId } : {}),
  };
  await trx
    .insertInto('app.stripe_settings')
    .values({ company_id: companyId, clearing_account_id: s.clearingAccountId, ...payout })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'company_id']).doUpdateSet({
        clearing_account_id: s.clearingAccountId,
        ...payout,
        updated_at: sql<Date>`clock_timestamp()`,
      }),
    )
    .execute();
}

/** Process one verified payment_intent.succeeded inside its tenant's transaction. */
export async function processPaymentSucceeded(
  trx: Trx,
  event: StripeEvent,
  pi: PaymentIntentFacts,
  cfg: Pick<StripeWebhookConfig, 'mode' | 'outbox' | 'posting' | 'request'>,
): Promise<WebhookOutcome> {
  const ignored = (reason: IgnoredReason): WebhookOutcome => ({
    kind: 'ignored',
    eventId: event.id,
    reason,
  });
  if (event.livemode !== (cfg.mode === 'live') || pi.livemode !== event.livemode) {
    return ignored('livemode_mismatch');
  }
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stripe_payment_intent:${pi.id}`}, 0))`.execute(
    trx,
  );
  const seen = await trx
    .selectFrom('app.stripe_webhook_event')
    .select('receipt_id')
    .where((eb) => eb.or([eb('event_id', '=', event.id), eb('payment_intent_id', '=', pi.id)]))
    .executeTakeFirst();
  if (seen) return { kind: 'duplicate', eventId: event.id, receiptId: seen.receipt_id };

  const inv = await trx
    .selectFrom('app.sales_invoice')
    .select([
      'party_id',
      'status',
      'entry_id',
      'currency',
      sql<string>`to_char(issue_date, 'YYYY-MM-DD')`.as('issue_date'),
    ])
    .where('company_id', '=', pi.companyId)
    .where('id', '=', pi.invoiceId)
    .executeTakeFirst();
  if (!inv) return ignored('unknown_invoice');
  const link = await trx
    .selectFrom('app.stripe_payment_link')
    .select('id')
    .where('company_id', '=', pi.companyId)
    .where('invoice_id', '=', pi.invoiceId)
    .executeTakeFirst();
  if (!link) return ignored('no_payment_link');
  if (inv.currency !== pi.currency) return ignored('currency_mismatch');

  const settings = await trx
    .selectFrom('app.stripe_settings')
    .select('clearing_account_id')
    .where('company_id', '=', pi.companyId)
    .executeTakeFirst();
  if (!settings) {
    // Not acknowledged: Stripe retries, and the payment posts once the setting exists.
    throw new StripeWebhookError(
      'NOT_CONFIGURED',
      `company ${pi.companyId} has no Stripe clearing account`,
    );
  }

  const amount = new Decimal(pi.cents).dividedBy(100);
  let open = new Decimal(0);
  if (inv.status === 'posted' && inv.entry_id) {
    const o = (
      await sql<{ open: string }>`
        SELECT coalesce(sum(open_amount), 0)::text AS open FROM app.subledger_entry
         WHERE company_id = ${pi.companyId}::uuid AND entry_id = ${inv.entry_id}::uuid
           AND control_role = 'AR_CONTROL'`.execute(trx)
    ).rows[0]?.open;
    open = Decimal.max(0, new Decimal(o ?? '0'));
  }
  const toInvoice = Decimal.min(amount, open);
  // Stripe's clock (UTC) dates the payment, as GP-028 dates Stripe's fees by UTC month. A UTC date
  // can fall a day before a locally dated invoice (it was paid through the invoice's own link, so
  // never really earlier): then the receipt takes the invoice date, so it can be allocated.
  const paidOn = new Date(event.created * 1000).toISOString().slice(0, 10);
  const receiptDate = paidOn < inv.issue_date ? inv.issue_date : paidOn;
  const receipt = await recordReceipt(
    trx,
    {
      companyId: pi.companyId,
      partyId: inv.party_id,
      receiptDate,
      amount: amount.toFixed(2),
      method: 'card',
      depositTo: { accountId: settings.clearing_account_id },
      reference: pi.id,
      idempotencyKey: `stripe:${pi.id}`,
      sourceType: 'payments_stripe_charge',
      allocations: toInvoice.gt(0)
        ? [{ invoiceId: pi.invoiceId, amount: toInvoice.toFixed(2) }]
        : [],
    },
    cfg.posting,
  );
  await trx
    .insertInto('app.stripe_webhook_event')
    .values({
      company_id: pi.companyId,
      event_id: event.id,
      event_type: PAYMENT_SUCCEEDED,
      livemode: event.livemode,
      event_created_at: new Date(event.created * 1000),
      payment_intent_id: pi.id,
      invoice_id: pi.invoiceId,
      amount: amount.toFixed(4),
      currency: pi.currency,
      receipt_id: receipt.receiptId,
    })
    .execute();
  await trx
    .insertInto('audit.audit_log')
    .values({
      actor_type: 'integration',
      actor_user_id: null,
      action: 'stripe.payment_received',
      entity_type: 'customer_receipt',
      entity_id: receipt.receiptId,
      before: null,
      after: JSON.stringify({
        stripeEventId: event.id,
        paymentIntentId: pi.id,
        invoiceId: pi.invoiceId,
        amount: amount.toFixed(2),
        currency: pi.currency,
        receiptNo: receipt.receiptNo,
      }),
      ip: cfg.request?.ip ?? null,
      user_agent: null,
      request_id: cfg.request?.requestId ?? null,
    })
    .execute();
  const writeBack = await receiptWriteBack(trx, {
    companyId: pi.companyId,
    receiptId: receipt.receiptId,
  });
  if (writeBack) {
    await cfg.outbox.publish(trx, {
      companyId: pi.companyId,
      topic: PAYMENT_RECEIVED,
      aggregateType: 'customer_receipt',
      aggregateId: receipt.receiptId,
      payload: {
        receiptId: receipt.receiptId,
        receiptNo: receipt.receiptNo,
        invoiceId: pi.invoiceId,
        stripeEventId: event.id,
        writeBack,
      },
    });
  }
  return {
    kind: 'receipt',
    eventId: event.id,
    receiptId: receipt.receiptId,
    receiptNo: receipt.receiptNo,
    entryId: receipt.entryId,
    invoiceId: pi.invoiceId,
    amount: amount.toFixed(4),
    unallocated: receipt.unallocated,
  };
}

/**
 * Verify, parse, route and process one delivery. Throws WebhookSignatureError (→ 400) before any
 * database access when the signature, timestamp or body is bad; StripeWebhookError NOT_CONFIGURED
 * (→ 503, Stripe retries) when the company has no clearing account. Refund events
 * (`refund.updated`, `refund.failed`, `charge.refund.updated`) go to processRefundEvent (T-0229,
 * refund-failed.ts); StripeWebhookError NOT_POSTABLE (→ 503) when their reversal is refused.
 * T-0458: an event that carries `account` (a connected account's) is ignored before any of that.
 */
export async function handleStripeWebhook(
  db: Kysely<Database>,
  rawBody: Buffer,
  signatureHeader: string | undefined,
  cfg: StripeWebhookConfig,
): Promise<WebhookOutcome> {
  const now = cfg.now ? cfg.now() : Math.floor(Date.now() / 1000);
  verifyStripeSignature(rawBody, signatureHeader, cfg.secrets, now);
  const event = parseStripeEvent(rawBody);
  if (event.account !== undefined) {
    // T-0458 (RQ-0248 Q8, ADR-0049 amendment 1, DL-1651): LedgerForce runs on the platform's own
    // Stripe account (DL-1486). A connected account's event is not the owner company's money:
    // acknowledged and logged before any database access or Stripe call, whatever its type.
    (cfg.log ?? defaultLog)({
      level: 'warn',
      event: 'stripe.connected_account_event_ignored',
      stripeEventId: event.id,
      type: event.type,
      account: event.account,
    });
    return { kind: 'ignored', eventId: event.id, reason: 'connected_account_event' };
  }
  if (isRefundEventType(event.type)) {
    // T-0229 (ADR-0112): a recorded refund that Stripe failed or canceled.
    const type = event.type;
    const r = refundFactsOf(event);
    if (typeof r === 'string') return { kind: 'ignored', eventId: event.id, reason: r };
    try {
      return await withTenant(db, r.tenantId, (trx) =>
        processRefundEvent(trx, { ...event, type }, r, cfg),
      );
    } catch (e) {
      // Review r13 M2: the reversal was refused and rolled back (→ 503, Stripe retries). Report it
      // in a separate committed write (once per Stripe refund) and log it, so it is never lost.
      if (e instanceof StripeWebhookError && e.code === 'NOT_POSTABLE' && e.detail) {
        const d = e.detail;
        const reported = await withTenant(db, r.tenantId, (trx) =>
          reportFailureNotPostable(trx, cfg.outbox, d),
        );
        (cfg.log ?? defaultLog)({
          level: 'warn',
          event: 'stripe.refund_failure_not_postable',
          tenantId: r.tenantId,
          companyId: d.companyId,
          refundId: d.refundId,
          stripeRefundId: d.stripeRefundId,
          stripeEventId: d.stripeEventId,
          engineCode: d.engineCode,
          reported,
        });
      }
      throw e;
    }
  }
  if (isPayoutEventType(event.type)) {
    // T-0130 (ADR-0138): post the payout as GP-027 in the configured company.
    return processPayoutEvent(db, event, { ...cfg, log: cfg.log ?? defaultLog });
  }
  if (event.type !== PAYMENT_SUCCEEDED) {
    return { kind: 'ignored', eventId: event.id, reason: 'unhandled_event_type' };
  }
  const pi = paymentIntentOf(event);
  if (typeof pi === 'string') return { kind: 'ignored', eventId: event.id, reason: pi };
  return withTenant(db, pi.tenantId, (trx) => processPaymentSucceeded(trx, event, pi, cfg));
}
