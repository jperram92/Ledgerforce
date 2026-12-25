/**
 * Minimal Stripe API client over fetch (RQ-0115, ADR-0048): form-encoded POSTs with a bearer
 * secret key, a pinned Stripe-Version and an Idempotency-Key on every write, and read-only GETs
 * with the parameters in the query string (List Refunds, RQ-0164). No SDK (no new
 * runtime dependency). Test mode unless the deployment is explicitly configured live: the key
 * prefix must match the mode, and every returned object's `livemode` must match too.
 * The key comes from the runtime environment (LF_STRIPE_SECRET_KEY) and never appears in errors.
 */
import { randomUUID } from 'node:crypto';
import type { StripeBalanceTransaction, StripeFeeDetail } from './payout.ts';

export const STRIPE_API_VERSION = '2026-10-28.endive';
export const STRIPE_API_BASE = 'https://api.stripe.com';
/**
 * Every Stripe request is abandoned after this long (security review r10 M1(a)). It is well below
 * STRIPE_SEND_IDLE_TIMEOUT_MS, the idle timeout a refund send sets on its own transaction, so the
 * database never ends a sending transaction (and releases the party lock) while a request may
 * still be in flight on our side.
 */
export const STRIPE_REQUEST_TIMEOUT_MS = 30_000;
/**
 * The `idle_in_transaction_session_timeout` a Stripe refund send sets for its transaction
 * (refund.ts): a process that hangs while holding the party lock is cut off after this long,
 * aligned with the outbox job expiry (5 min, packages/outbox queue.ts).
 */
export const STRIPE_SEND_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/** The transport (named for its first use): a POST with a form body, or a GET without a body. */
export type HttpPost = (
  url: string,
  init: {
    method: 'POST' | 'GET';
    headers: Record<string, string>;
    body?: string;
    /** Aborted at the client's deadline (STRIPE_REQUEST_TIMEOUT_MS). */
    signal?: AbortSignal;
  },
) => Promise<{ status: number; text(): Promise<string> }>;

/** Production transport: global fetch, no redirects. */
export const fetchHttpPost: HttpPost = async (url, init) => {
  const res = await fetch(url, { ...init, redirect: 'error' });
  return { status: res.status, text: () => res.text() };
};

export class StripeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StripeConfigError';
  }
}

export class StripeApiError extends Error {
  /** HTTP status, or null when Stripe could not be reached. */
  readonly status: number | null;
  /** Stripe's error code (e.g. amount_too_small), or a local one (livemode_mismatch, …). */
  readonly stripeCode: string | null;
  readonly retryable: boolean;
  constructor(status: number | null, stripeCode: string | null, message: string) {
    super(`stripe request failed (${String(status ?? 'unreachable')}): ${message}`);
    this.name = 'StripeApiError';
    this.status = status;
    this.stripeCode = stripeCode;
    this.retryable = status === null || status === 429 || status >= 500;
  }
}

type FormValue = string | number | boolean | FormObject | readonly FormValue[];
interface FormObject {
  readonly [k: string]: FormValue | undefined;
}

/** Stripe's form encoding: nested objects and arrays as bracketed keys, in insertion order. */
export function formEncode(params: FormObject): string {
  const pairs: [string, string][] = [];
  const walk = (prefix: string, v: FormValue | undefined) => {
    if (v === undefined) return;
    if (Array.isArray(v)) {
      (v as readonly FormValue[]).forEach((x, i) => walk(`${prefix}[${String(i)}]`, x));
    } else if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v as FormObject)) walk(prefix ? `${prefix}[${k}]` : k, x);
    } else {
      pairs.push([prefix, String(v)]);
    }
  };
  walk('', params);
  return new URLSearchParams(pairs).toString();
}

export interface CreatePaymentLink {
  /** ISO 4217; sent lower-case. */
  readonly currency: string;
  /** Integer cents as a decimal string (never a float). */
  readonly unitAmountCents: string;
  /** Product name shown on the Stripe payment page. */
  readonly name: string;
  /** Limit the link to one completed payment. */
  readonly singleUse?: boolean;
  readonly inactiveMessage?: string;
  /** Copied to the link, its Checkout Sessions and (via payment_intent_data) its PaymentIntents. */
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface CreateRefund {
  readonly paymentIntentId: string;
  /** Integer cents as a decimal string (never a float). */
  readonly amountCents: string;
  readonly reason?: 'requested_by_customer' | 'duplicate' | 'fraudulent';
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface Refund {
  readonly id: string;
  /** Integer cents as a decimal string. */
  readonly amountCents: string;
  /** ISO 4217, upper-case. */
  readonly currency: string;
  /** pending | requires_action | succeeded | failed | canceled. */
  readonly status: string;
}

/** A refund as List Refunds returns it (RQ-0164): with the metadata it was created with. */
export interface ListedRefund extends Refund {
  readonly paymentIntentId: string;
  readonly metadata: Readonly<Record<string, string>>;
  /** When Stripe created it, seconds since the Unix epoch (RQ-0173 S4): the date money left. */
  readonly created: number;
}

/** List Refunds pages read before giving up (100 refunds a page): a PaymentIntent has far fewer. */
const MAX_LIST_PAGES = 20;

export interface PaymentLink {
  readonly id: string;
  readonly url: string;
  readonly active: boolean;
  readonly livemode: boolean;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** A List Refunds item of `paymentIntentId`, or null when it is not one. */
function listedRefundOf(raw: unknown, paymentIntentId: string): ListedRefund | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const { id, amount, currency, status, created } = o;
  const md = o['metadata'];
  if (
    typeof created !== 'number' ||
    !Number.isSafeInteger(created) ||
    created <= 0 ||
    typeof id !== 'string' ||
    !/^re_[A-Za-z0-9]+$/.test(id) ||
    o['object'] !== 'refund' ||
    typeof amount !== 'number' ||
    !Number.isSafeInteger(amount) ||
    typeof currency !== 'string' ||
    typeof status !== 'string' ||
    o['payment_intent'] !== paymentIntentId ||
    (md !== null && (typeof md !== 'object' || Array.isArray(md)))
  ) {
    return null;
  }
  const metadata: Record<string, string> = {};
  for (const [k, v] of Object.entries((md ?? {}) as Record<string, unknown>)) {
    if (typeof v === 'string') metadata[k] = v;
  }
  return {
    id,
    amountCents: String(amount),
    currency: currency.toUpperCase(),
    status,
    paymentIntentId,
    metadata,
    created,
  };
}

/** An Event as List Events returns it (T-0253): the fields the refund webhook reads. */
export interface StripeListedEvent {
  readonly id: string;
  readonly type: string;
  readonly created: number;
  readonly livemode: boolean;
  readonly data: { readonly object: Record<string, unknown> };
}

/** Balance-transaction pages read for one payout (100 a page) before giving up (RQ-0241). */
const MAX_PAYOUT_TXN_PAGES = 100;

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** List Payouts pages read per status before giving up (100 a page; T-0402, RQ-0248 Q1). */
export const MAX_PAYOUT_LIST_PAGES = 10;

/** A List Payouts item (RQ-0248 S1/S2): the raw object, checked by the payout path itself. */
export type ListedPayout = Readonly<Record<string, unknown>> & { readonly id: string };

/** A retrieved balance transaction with its creation time and source (T-0402, RQ-0248 S4). */
export interface RetrievedBalanceTransaction extends StripeBalanceTransaction {
  /** Seconds since the Unix epoch. */
  readonly created: number;
  /** The Stripe object it relates to (a payout id for `payout_failure`), or null. */
  readonly source: string | null;
}

/** A fee_details item, or null when it is not one. */
function feeDetailOf(raw: unknown): StripeFeeDetail | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const { amount, currency, description, type, application } = o;
  if (
    !isInt(amount) ||
    typeof currency !== 'string' ||
    typeof type !== 'string' ||
    (description !== null && typeof description !== 'string') ||
    (application !== null && application !== undefined && typeof application !== 'string')
  ) {
    return null;
  }
  return { amount, currency, description, type, application: application ?? null };
}

/** A List Balance Transactions item (RQ-0241 S3), or null when it is not one. */
function balanceTransactionOf(raw: unknown): StripeBalanceTransaction | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const { id, type, amount, fee, net, currency } = o;
  const details = o['fee_details'];
  if (
    o['object'] !== 'balance_transaction' ||
    typeof id !== 'string' ||
    !/^txn_[A-Za-z0-9]{1,250}$/.test(id) ||
    typeof type !== 'string' ||
    !isInt(amount) ||
    !isInt(fee) ||
    !isInt(net) ||
    typeof currency !== 'string' ||
    !Array.isArray(details)
  ) {
    return null;
  }
  const fee_details: StripeFeeDetail[] = [];
  for (const d of details as unknown[]) {
    const x = feeDetailOf(d);
    if (!x) return null;
    fee_details.push(x);
  }
  return { id, type, amount, fee, net, currency, fee_details };
}

/** A List Events item, or null when it is not an Event with a refund object. */
function listedEventOf(raw: unknown): StripeListedEvent | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const { id, type, created, livemode, data } = o;
  if (
    o['object'] !== 'event' ||
    typeof id !== 'string' ||
    !/^evt_[A-Za-z0-9]{1,250}$/.test(id) ||
    typeof type !== 'string' ||
    typeof created !== 'number' ||
    !Number.isSafeInteger(created) ||
    created <= 0 ||
    typeof livemode !== 'boolean' ||
    typeof data !== 'object' ||
    data === null
  ) {
    return null;
  }
  const obj = (data as Record<string, unknown>)['object'];
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null;
  return { id, type, created, livemode, data: { object: obj as Record<string, unknown> } };
}

export class StripeClient {
  readonly mode: 'test' | 'live';
  readonly #key: string;
  readonly #base: string;
  readonly #http: HttpPost;
  readonly #timeoutMs: number;

  constructor(cfg: {
    secretKey: string;
    mode?: 'test' | 'live';
    baseUrl?: string;
    http?: HttpPost;
    /** Request deadline in ms (default STRIPE_REQUEST_TIMEOUT_MS); below the send idle timeout. */
    timeoutMs?: number;
  }) {
    this.mode = cfg.mode ?? 'test';
    const prefix = this.mode === 'live' ? /^(sk|rk)_live_\S+$/ : /^(sk|rk)_test_\S+$/;
    if (!prefix.test(cfg.secretKey)) {
      throw new StripeConfigError(
        `the Stripe secret key is not a ${this.mode}-mode key (expected sk_${this.mode}_… or rk_${this.mode}_…)`,
      );
    }
    const base = new URL(cfg.baseUrl ?? STRIPE_API_BASE);
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && LOOPBACK.has(base.hostname))) {
      throw new StripeConfigError('the Stripe API base URL must be https (http only on loopback)');
    }
    this.#key = cfg.secretKey;
    this.#base = base.origin;
    this.#http = cfg.http ?? fetchHttpPost;
    const timeout = cfg.timeoutMs ?? STRIPE_REQUEST_TIMEOUT_MS;
    if (!Number.isInteger(timeout) || timeout < 1) {
      throw new StripeConfigError('the Stripe request timeout is a positive whole number of ms');
    }
    if (timeout >= STRIPE_SEND_IDLE_TIMEOUT_MS) {
      throw new StripeConfigError(
        `the Stripe request timeout must stay below the send idle timeout (${String(STRIPE_SEND_IDLE_TIMEOUT_MS)} ms)`,
      );
    }
    this.#timeoutMs = timeout;
  }

  /** LF_STRIPE_SECRET_KEY (required) and LF_STRIPE_MODE (`test` by default, or `live`). */
  static fromEnv(
    env: Readonly<Record<string, string | undefined>>,
    opts: { timeoutMs?: number } = {},
  ): StripeClient {
    const key = env['LF_STRIPE_SECRET_KEY'];
    if (!key)
      throw new StripeConfigError('LF_STRIPE_SECRET_KEY is required for Stripe payment links');
    const mode = env['LF_STRIPE_MODE'] ?? 'test';
    if (mode !== 'test' && mode !== 'live') {
      throw new StripeConfigError('LF_STRIPE_MODE must be test or live');
    }
    return new StripeClient({
      secretKey: key,
      mode,
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    });
  }

  async createPaymentLink(p: CreatePaymentLink, idempotencyKey: string): Promise<PaymentLink> {
    if (!/^\d+$/.test(p.unitAmountCents)) {
      throw new StripeConfigError('unitAmountCents must be a non-negative integer string');
    }
    return this.#paymentLink(
      '/v1/payment_links',
      {
        line_items: [
          {
            price_data: {
              currency: p.currency.toLowerCase(),
              product_data: { name: p.name },
              unit_amount: p.unitAmountCents,
            },
            quantity: '1',
          },
        ],
        ...(p.singleUse ? { restrictions: { completed_sessions: { limit: '1' } } } : {}),
        ...(p.inactiveMessage ? { inactive_message: p.inactiveMessage } : {}),
        ...(p.metadata
          ? { metadata: p.metadata, payment_intent_data: { metadata: p.metadata } }
          : {}),
      },
      idempotencyKey,
    );
  }

  /**
   * Deactivate a link so its URL can no longer be paid (it stays in Stripe). Repeating it is safe,
   * so each attempt carries a new Idempotency-Key: a stored failure is never replayed to the retry
   * (T-0501 security review L2).
   */
  async deactivatePaymentLink(id: string): Promise<PaymentLink> {
    if (!/^plink_[A-Za-z0-9]+$/.test(id)) throw new StripeConfigError('not a Payment Link id');
    return this.#paymentLink(
      `/v1/payment_links/${id}`,
      { active: false },
      `lf-plink-off-v2-${id}-${randomUUID()}`,
    );
  }

  /**
   * Read a Payment Link (`GET /v1/payment_links/:id`): whether it is still active (T-0501 security
   * re-review N4: a link a person switched off in Stripe is recorded as off, not deactivated again).
   */
  async retrievePaymentLink(id: string): Promise<PaymentLink> {
    if (!/^plink_[A-Za-z0-9]+$/.test(id)) throw new StripeConfigError('not a Payment Link id');
    const { status, body } = await this.#get(`/v1/payment_links/${id}`, {});
    return this.#linkOf(status, body);
  }

  /**
   * The ids of a Payment Link's open Checkout Sessions (T-0501, RQ-0265 S2):
   * `GET /v1/checkout/sessions?payment_link=…&status=open&limit=100`, paged with `starting_after`.
   */
  async listOpenCheckoutSessions(paymentLinkId: string): Promise<string[]> {
    if (!/^plink_[A-Za-z0-9]+$/.test(paymentLinkId)) {
      throw new StripeConfigError('not a Payment Link id');
    }
    const ids: string[] = [];
    let after: string | undefined;
    for (let page = 0; page < 50; page++) {
      const { status, body } = await this.#get('/v1/checkout/sessions', {
        payment_link: paymentLinkId,
        status: 'open',
        limit: '100',
        ...(after ? { starting_after: after } : {}),
      });
      const data = body['data'];
      if (!Array.isArray(data) || typeof body['has_more'] !== 'boolean') {
        throw new StripeApiError(status, 'malformed_response', 'not a list of Checkout Sessions');
      }
      for (const item of data as unknown[]) {
        const id = (item as Record<string, unknown> | null)?.['id'];
        if (typeof id !== 'string' || !/^cs_[A-Za-z0-9_]+$/.test(id)) {
          throw new StripeApiError(status, 'malformed_response', 'not a Checkout Session');
        }
        ids.push(id);
      }
      if (!body['has_more'] || data.length === 0) return ids;
      after = ids[ids.length - 1];
    }
    throw new StripeApiError(
      null,
      'too_many_pages',
      'more than 50 pages of open Checkout Sessions',
    );
  }

  /**
   * Expire an open Checkout Session so it can no longer be paid (RQ-0265 S2). A new
   * Idempotency-Key per attempt (review L2). After a 400 the session is read again (review L1):
   * only `expired`, or `complete` (paid; the webhook records the payment), counts as finished
   * (`not_open`); a session still open or of unknown status rethrows the 400.
   */
  async expireCheckoutSession(id: string): Promise<'expired' | 'not_open'> {
    if (!/^cs_[A-Za-z0-9_]+$/.test(id)) throw new StripeConfigError('not a Checkout Session id');
    try {
      await this.#post(
        `/v1/checkout/sessions/${id}/expire`,
        {},
        `lf-cs-expire-v2-${id}-${randomUUID()}`,
      );
      return 'expired';
    } catch (error) {
      if (!(error instanceof StripeApiError) || error.status !== 400) throw error;
      const status = await this.checkoutSessionStatus(id);
      if (status === 'expired' || status === 'complete') return 'not_open';
      throw error;
    }
  }

  /** A Checkout Session's status (`GET /v1/checkout/sessions/:id`): open, complete or expired. */
  async checkoutSessionStatus(id: string): Promise<'open' | 'complete' | 'expired'> {
    if (!/^cs_[A-Za-z0-9_]+$/.test(id)) throw new StripeConfigError('not a Checkout Session id');
    const { status, body } = await this.#get(`/v1/checkout/sessions/${id}`, {});
    const s = body['status'];
    if (body['id'] !== id || (s !== 'open' && s !== 'complete' && s !== 'expired')) {
      throw new StripeApiError(status, 'malformed_response', 'not a Checkout Session');
    }
    return s;
  }

  /**
   * Refund (part of) a PaymentIntent (RQ-0104 S6): `POST /v1/refunds` with `payment_intent`,
   * integer-cent `amount`, `reason`, `metadata` and an Idempotency-Key.
   */
  async createRefund(p: CreateRefund, idempotencyKey: string): Promise<Refund> {
    if (!/^pi_[A-Za-z0-9]+$/.test(p.paymentIntentId)) {
      throw new StripeConfigError('not a PaymentIntent id');
    }
    if (!/^[1-9]\d*$/.test(p.amountCents)) {
      throw new StripeConfigError('amountCents must be a positive integer string');
    }
    const { status, body } = await this.#post(
      '/v1/refunds',
      {
        payment_intent: p.paymentIntentId,
        amount: p.amountCents,
        reason: p.reason ?? 'requested_by_customer',
        ...(p.metadata ? { metadata: p.metadata } : {}),
      },
      idempotencyKey,
    );
    const id = body['id'];
    const amount = body['amount'];
    const currency = body['currency'];
    const st = body['status'];
    if (
      typeof id !== 'string' ||
      !/^re_[A-Za-z0-9]+$/.test(id) ||
      body['object'] !== 'refund' ||
      typeof amount !== 'number' ||
      !Number.isSafeInteger(amount) ||
      typeof currency !== 'string' ||
      typeof st !== 'string' ||
      body['payment_intent'] !== p.paymentIntentId
    ) {
      throw new StripeApiError(
        status,
        'malformed_response',
        'not a Refund object for this payment',
      );
    }
    return { id, amountCents: String(amount), currency: currency.toUpperCase(), status: st };
  }

  /**
   * The first refund of a PaymentIntent that `match` accepts, or null (RQ-0164): `GET /v1/refunds`
   * with `payment_intent` and `limit=100`, following `starting_after` while `has_more`. Read-only;
   * a list longer than MAX_LIST_PAGES pages is refused (the caller must not assume "none").
   */
  async findRefund(
    paymentIntentId: string,
    match: (r: ListedRefund) => boolean,
  ): Promise<ListedRefund | null> {
    return (await this.#listRefunds(paymentIntentId, match, true))[0] ?? null;
  }

  /**
   * Every refund of a PaymentIntent that `match` accepts, in Stripe's order (newest first), reading
   * every page (RQ-0173: a failed refund and a live one may both carry the same document id).
   */
  async findRefunds(
    paymentIntentId: string,
    match: (r: ListedRefund) => boolean,
  ): Promise<ListedRefund[]> {
    return this.#listRefunds(paymentIntentId, match, false);
  }

  async #listRefunds(
    paymentIntentId: string,
    match: (r: ListedRefund) => boolean,
    firstOnly: boolean,
  ): Promise<ListedRefund[]> {
    const found: ListedRefund[] = [];
    if (!/^pi_[A-Za-z0-9]+$/.test(paymentIntentId)) {
      throw new StripeConfigError('not a PaymentIntent id');
    }
    let after: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const { status, body } = await this.#get('/v1/refunds', {
        payment_intent: paymentIntentId,
        limit: '100',
        ...(after ? { starting_after: after } : {}),
      });
      const data = body['data'];
      const more = body['has_more'];
      if (body['object'] !== 'list' || !Array.isArray(data) || typeof more !== 'boolean') {
        throw new StripeApiError(status, 'malformed_response', 'not a list of refunds');
      }
      let last: string | undefined;
      for (const raw of data as unknown[]) {
        const r = listedRefundOf(raw, paymentIntentId);
        if (!r) {
          throw new StripeApiError(status, 'malformed_response', 'not a Refund of this payment');
        }
        if (match(r)) {
          found.push(r);
          if (firstOnly) return found;
        }
        last = r.id;
      }
      if (!more) return found;
      if (!last) throw new StripeApiError(status, 'malformed_response', 'an empty page with more');
      after = last;
    }
    throw new StripeApiError(
      null,
      'too_many_refunds',
      `more than ${String(MAX_LIST_PAGES * 100)} refunds on ${paymentIntentId}; check Stripe by hand`,
    );
  }

  /**
   * T-0253 (RQ-0195): the refund events Stripe still lists (List Events keeps 30 days) for one
   * refund, created at or after `sinceEpoch` (seconds), newest first: `refund.failed`,
   * `refund.updated` and `charge.refund.updated` whose `data.object` is that refund. Read-only.
   */
  async listRefundEvents(stripeRefundId: string, sinceEpoch: number): Promise<StripeListedEvent[]> {
    if (!/^re_[A-Za-z0-9]+$/.test(stripeRefundId)) throw new StripeConfigError('not a Refund id');
    if (!Number.isSafeInteger(sinceEpoch) || sinceEpoch < 0) {
      throw new StripeConfigError('the events start is whole seconds since the epoch');
    }
    const found: StripeListedEvent[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const { status, body } = await this.#get('/v1/events', {
        types: ['refund.failed', 'refund.updated', 'charge.refund.updated'],
        created: { gte: String(sinceEpoch) },
        limit: '100',
        ...(after ? { starting_after: after } : {}),
      });
      const data = body['data'];
      const more = body['has_more'];
      if (body['object'] !== 'list' || !Array.isArray(data) || typeof more !== 'boolean') {
        throw new StripeApiError(status, 'malformed_response', 'not a list of events');
      }
      let last: string | undefined;
      for (const raw of data as unknown[]) {
        const e = listedEventOf(raw);
        if (!e) throw new StripeApiError(status, 'malformed_response', 'not an Event');
        if (e.data.object['id'] === stripeRefundId) found.push(e);
        last = e.id;
      }
      if (!more) return found;
      if (!last) throw new StripeApiError(status, 'malformed_response', 'an empty page with more');
      after = last;
    }
    throw new StripeApiError(
      null,
      'too_many_events',
      `more than ${String(MAX_LIST_PAGES * 100)} refund events since ${String(sinceEpoch)}; check Stripe by hand`,
    );
  }

  /**
   * T-0130 (RQ-0241): every balance transaction paid out in an automatic payout, in Stripe's
   * order: `GET /v1/balance_transactions?payout=…&limit=100`, following `starting_after` while
   * `has_more`. Read-only. Complete only once the payout's reconciliation_status is `completed`;
   * more than MAX_PAYOUT_TXN_PAGES pages is refused (a partial payout must never post).
   */
  async listPayoutBalanceTransactions(payoutId: string): Promise<StripeBalanceTransaction[]> {
    if (!/^po_[A-Za-z0-9]{8,64}$/.test(payoutId)) throw new StripeConfigError('not a Payout id');
    const found: StripeBalanceTransaction[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_PAYOUT_TXN_PAGES; page++) {
      const { status, body } = await this.#get('/v1/balance_transactions', {
        payout: payoutId,
        limit: '100',
        ...(after ? { starting_after: after } : {}),
      });
      const data = body['data'];
      const more = body['has_more'];
      if (body['object'] !== 'list' || !Array.isArray(data) || typeof more !== 'boolean') {
        throw new StripeApiError(
          status,
          'malformed_response',
          'not a list of balance transactions',
        );
      }
      for (const raw of data as unknown[]) {
        const t = balanceTransactionOf(raw);
        if (!t) throw new StripeApiError(status, 'malformed_response', 'not a balance transaction');
        found.push(t);
      }
      if (!more) return found;
      const last = found.at(-1);
      if (data.length === 0 || !last) {
        throw new StripeApiError(status, 'malformed_response', 'an empty page with more');
      }
      after = last.id;
    }
    throw new StripeApiError(
      null,
      'too_many_balance_transactions',
      `more than ${String(MAX_PAYOUT_TXN_PAGES * 100)} balance transactions in ${payoutId}; check Stripe by hand`,
    );
  }

  /**
   * T-0402 (RQ-0248 Q1): payouts with `status` expected to arrive on or after `arrivalFrom`
   * (seconds): `GET /v1/payouts?status=…&arrival_date[gte]=…&limit=100`, following
   * `starting_after` while `has_more`. Read-only. Each item must be a Payout with a `po_` id (the
   * payout path checks the rest); more than MAX_PAYOUT_LIST_PAGES pages is refused, so a sweep is
   * never run on a partial list.
   */
  async listPayouts(p: {
    readonly status: 'paid' | 'failed';
    readonly arrivalFrom: number;
  }): Promise<ListedPayout[]> {
    if (p.status !== 'paid' && p.status !== 'failed') {
      throw new StripeConfigError('payouts are listed by status paid or failed');
    }
    if (!Number.isSafeInteger(p.arrivalFrom) || p.arrivalFrom < 0) {
      throw new StripeConfigError('the arrival window start is whole seconds since the epoch');
    }
    const found: ListedPayout[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_PAYOUT_LIST_PAGES; page++) {
      const { status, body } = await this.#get('/v1/payouts', {
        status: p.status,
        arrival_date: { gte: String(p.arrivalFrom) },
        limit: '100',
        ...(after ? { starting_after: after } : {}),
      });
      const data = body['data'];
      const more = body['has_more'];
      if (body['object'] !== 'list' || !Array.isArray(data) || typeof more !== 'boolean') {
        throw new StripeApiError(status, 'malformed_response', 'not a list of payouts');
      }
      let last: string | undefined;
      for (const raw of data as unknown[]) {
        const o = raw as Record<string, unknown> | null;
        const id = typeof o === 'object' && o !== null ? o['id'] : undefined;
        if (
          typeof o !== 'object' ||
          o === null ||
          Array.isArray(o) ||
          o['object'] !== 'payout' ||
          typeof id !== 'string' ||
          !/^po_[A-Za-z0-9]{8,64}$/.test(id)
        ) {
          throw new StripeApiError(status, 'malformed_response', 'not a Payout');
        }
        found.push({ ...o, id });
        last = id;
      }
      if (!more) return found;
      if (!last) throw new StripeApiError(status, 'malformed_response', 'an empty page with more');
      after = last;
    }
    throw new StripeApiError(
      null,
      'too_many_payouts',
      `more than ${String(MAX_PAYOUT_LIST_PAGES * 100)} ${p.status} payouts since ${String(p.arrivalFrom)}; check Stripe by hand`,
    );
  }

  /**
   * T-0402 (RQ-0248 Q5): one balance transaction, `GET /v1/balance_transactions/<id>` (read-only),
   * with its `created` time and `source`; refused as malformed unless it has the documented shape.
   */
  async retrieveBalanceTransaction(id: string): Promise<RetrievedBalanceTransaction> {
    if (!/^txn_[A-Za-z0-9]{1,250}$/.test(id)) {
      throw new StripeConfigError('not a balance transaction id');
    }
    const { status, body } = await this.#get(`/v1/balance_transactions/${id}`, {});
    const t = balanceTransactionOf(body);
    const created = body['created'];
    const source = body['source'] ?? null;
    if (
      !t ||
      t.id !== id ||
      !isInt(created) ||
      created <= 0 ||
      (source !== null && typeof source !== 'string')
    ) {
      throw new StripeApiError(status, 'malformed_response', 'not a balance transaction');
    }
    return { ...t, created, source };
  }

  async #get(
    path: string,
    params: FormObject,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const query = formEncode(params);
    return this.#send(query === '' ? path : `${path}?${query}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${this.#key}`,
        'stripe-version': STRIPE_API_VERSION,
      },
    });
  }

  async #post(
    path: string,
    params: FormObject,
    idempotencyKey: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    if (idempotencyKey.length < 1 || idempotencyKey.length > 255) {
      throw new StripeConfigError('an idempotency key is 1–255 characters');
    }
    return this.#send(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.#key}`,
        'content-type': 'application/x-www-form-urlencoded',
        'stripe-version': STRIPE_API_VERSION,
        'idempotency-key': idempotencyKey,
      },
      body: formEncode(params),
    });
  }

  async #send(
    path: string,
    init: Parameters<HttpPost>[1],
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    // A deadline on the whole exchange (security review r10 M1(a)): the transport is asked to
    // abort, and the client stops waiting even if a transport ignores the signal.
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(
          new StripeApiError(
            null,
            'timeout',
            `the Stripe API did not answer within ${String(this.#timeoutMs)} ms`,
          ),
        );
      }, this.#timeoutMs);
    });
    let res: { status: number; text(): Promise<string> };
    let text: string;
    try {
      const exchange = (async () => {
        let r: { status: number; text(): Promise<string> };
        try {
          r = await this.#http(`${this.#base}${path}`, { ...init, signal: abort.signal });
        } catch {
          throw new StripeApiError(null, 'unreachable', 'the Stripe API could not be reached');
        }
        // Review L3: a connection lost while the answer is read is unreachable too (the outcome
        // is unknown; every caller is safe to repeat).
        let t: string;
        try {
          t = await r.text();
        } catch {
          throw new StripeApiError(null, 'unreachable', 'the Stripe answer was cut off');
        }
        return { r, t };
      })();
      // A late failure after the deadline won is not an unhandled rejection.
      exchange.catch(() => undefined);
      const got = await Promise.race([exchange, deadline]);
      res = got.r;
      text = got.t;
    } finally {
      clearTimeout(timer);
    }
    let body: Record<string, unknown> | null = null;
    try {
      const v: unknown = JSON.parse(text);
      if (typeof v === 'object' && v !== null && !Array.isArray(v))
        body = v as Record<string, unknown>;
    } catch {
      body = null;
    }
    if (res.status < 200 || res.status >= 300) {
      const err = (body?.['error'] ?? {}) as Record<string, unknown>;
      const code = typeof err['code'] === 'string' ? err['code'] : null;
      const msg = typeof err['message'] === 'string' ? err['message'].slice(0, 300) : 'no message';
      throw new StripeApiError(res.status, code, msg);
    }
    return { status: res.status, body: body ?? {} };
  }

  async #paymentLink(
    path: string,
    params: FormObject,
    idempotencyKey: string,
  ): Promise<PaymentLink> {
    const { status, body } = await this.#post(path, params, idempotencyKey);
    return this.#linkOf(status, body);
  }

  #linkOf(status: number, body: Record<string, unknown>): PaymentLink {
    const id = body['id'];
    const url = body['url'];
    const active = body['active'];
    const livemode = body['livemode'];
    if (
      typeof id !== 'string' ||
      typeof url !== 'string' ||
      !url.startsWith('https://') ||
      typeof active !== 'boolean' ||
      typeof livemode !== 'boolean'
    ) {
      throw new StripeApiError(status, 'malformed_response', 'not a Payment Link object');
    }
    if (livemode !== (this.mode === 'live')) {
      throw new StripeApiError(
        status,
        'livemode_mismatch',
        `a ${livemode ? 'live' : 'test'}-mode object was returned to a ${this.mode}-mode client`,
      );
    }
    return { id, url, active, livemode };
  }
}
