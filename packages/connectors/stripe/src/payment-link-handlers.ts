/**
 * Payment links in the worker's invoice email (T-0501, RQ-0265, ADR-0147).
 *
 * - `storedInvoicePaymentLinks()`: the email's store. A database read only, so it may run under the
 *   email's locks. It returns the active link stored for exactly the amount owed, in the invoice's
 *   currency, and never a link for another amount.
 * - `stripePaymentLinkPrepareHandler`: on `stripe.payment_link.requested`, holding only the link
 *   lock (taken by ensureInvoicePaymentLink), it ensures the link with the client's short deadline,
 *   then publishes `documents.invoice_pdf.stored` again, with `paymentLink: 'ready'` or
 *   `'unavailable'`. A Stripe error, a timeout, a refusal or no Stripe client means `'unavailable'`:
 *   the email then goes out without a link. Nothing happens once the invoice email has been sent.
 *   A ready link also asks for a check (security review I3).
 * - Switching stale links off (security review M2, ADR-0147 amendment 1):
 *   - `stripePaymentLinkPostedHandler`: on `ledger.entry.posted`, it publishes
 *     `stripe.payment_link.check` for a company with an active link. No Stripe call.
 *   - `stripePaymentLinkCheckHandler`: on the check, one `stripe.payment_link.switch_off` per stale
 *     link (`linkStaleReason`: void invoice, format, accepted methods, currency, amount). No Stripe
 *     call.
 *   - `stripePaymentLinkSwitchOffHandler`: one link. It deactivates the link, expires its open
 *     sessions and marks the row. A failure fails that event only; it is retried, then becomes a
 *     Sync issue. No client, or a link this key does not know, is permanent.
 * - All four handlers are always registered (review M3). Their topics go to their own queue,
 *   `outbox.payment_link`, which a worker of an earlier release does not consume. A request
 *   therefore waits there and is never delivered to a worker without these handlers.
 *
 * Log lines carry the invoice id, the outcome and Stripe's error code only: never the key, a link
 * URL or a response body. Reads the subledger only; writes no ledger table. Money via decimal.js.
 */
import type { Database } from '@ledgerforce/db';
import {
  INVOICE_PAYMENT_LINK_REQUESTED,
  INVOICE_PDF_STORED,
  invoiceEmailPayload,
  invoiceEmailRouteOf,
  type InvoicePaymentLinkStore,
} from '@ledgerforce/documents';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';
import { StripeApiError, StripeConfigError, type StripeClient } from './client.ts';
import {
  ensureInvoicePaymentLink,
  expireOpenSessions,
  linkNotFoundMessage,
  PaymentLinkError,
  stripeNotConfiguredMessage,
  switchOffStripeLink,
} from './payment-link.ts';

type Trx = Transaction<Database>;

export const PAYMENT_LINK_REQUESTED = INVOICE_PAYMENT_LINK_REQUESTED;
/** Published by the API after a change that can make a link wrong without posting (RQ-0265 F9). */
export const PAYMENT_LINK_CHECK = 'stripe.payment_link.check';
/** The deadline of the link client's Stripe calls (ADR-0147 item 2). */
export const PAYMENT_LINK_TIMEOUT_MS = 5_000;
export const STRIPE_PAYMENT_LINK_PREPARE_HANDLER = 'stripe.payment_link_prepare';
export const STRIPE_PAYMENT_LINK_CHECK_HANDLER = 'stripe.payment_link_check';
/** One link to switch off (review M2): its own event, retried and raised on its own. */
export const PAYMENT_LINK_SWITCH_OFF = 'stripe.payment_link.switch_off';
export const STRIPE_PAYMENT_LINK_SWITCH_OFF_HANDLER = 'stripe.payment_link_switch_off';
export const STRIPE_PAYMENT_LINK_POSTED_HANDLER = 'stripe.payment_link_posted';
/** Must equal LEDGER_ENTRY_POSTED of @ledgerforce/outbox (structural, no dependency). */
const LEDGER_ENTRY_POSTED = 'ledger.entry.posted';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A log line: ids, outcomes and codes only. */
export type PaymentLinkLog = (line: Record<string, string | number>) => void;

interface LinkEvent {
  companyId: string | null;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
}

interface PublishPort {
  publish(
    trx: Trx,
    e: {
      companyId: string;
      topic: string;
      aggregateType: string;
      aggregateId: string;
      payload: Record<string, unknown>;
    },
  ): Promise<void>;
}

/** Stripe's (or the local) error code of a failure that may say no link, never its message. */
function codeOf(error: unknown): string | null {
  if (error instanceof StripeApiError) return error.stripeCode ?? `http_${String(error.status)}`;
  if (error instanceof PaymentLinkError) return error.code;
  if (error instanceof StripeConfigError) return 'config';
  return null;
}

async function acceptedMethods(trx: Trx, companyId: string): Promise<readonly string[] | null> {
  const live = await trx
    .selectFrom('app.ar_settings')
    .select('accepted_payment_methods')
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  return live?.accepted_payment_methods ?? null;
}

export function storedInvoicePaymentLinks(): InvoicePaymentLinkStore {
  return {
    async lookup(trx, companyId, invoiceId, amountOwed) {
      const row = (
        await sql<{
          payment_link: string | null;
          currency: string;
          url: string | null;
          amount_due: string | null;
          link_currency: string | null;
        }>`
          SELECT f.payment_link, i.currency, l.url, l.amount_due, l.currency AS link_currency
            FROM app.sales_invoice i
            LEFT JOIN app.billing_format f
              ON f.tenant_id = i.tenant_id AND f.company_id = i.company_id AND f.id = i.billing_format_id
            LEFT JOIN app.stripe_payment_link l
              ON l.tenant_id = i.tenant_id AND l.company_id = i.company_id AND l.invoice_id = i.id
             AND l.status = 'active'
           WHERE i.company_id = ${companyId}::uuid AND i.id = ${invoiceId}::uuid`.execute(trx)
      ).rows[0];
      if (!row || row.payment_link !== 'stripe') return { kind: 'not_used' };
      if (
        row.url !== null &&
        row.amount_due !== null &&
        row.link_currency === row.currency &&
        new Decimal(row.amount_due).equals(new Decimal(amountOwed))
      ) {
        return { kind: 'link', link: { url: row.url, amountDue: row.amount_due } };
      }
      return { kind: 'missing' };
    },
  };
}

export function stripePaymentLinkPrepareHandler(deps: {
  /** Null without LF_STRIPE_SECRET_KEY: the answer is then `unavailable` (review M3). */
  client: StripeClient | null;
  outbox: PublishPort;
  log?: PaymentLinkLog;
}): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(trx: Trx, event: LinkEvent): Promise<void>;
} {
  const log = deps.log ?? (() => undefined);
  return {
    name: STRIPE_PAYMENT_LINK_PREPARE_HANDLER,
    topics: [PAYMENT_LINK_REQUESTED],
    async handle(trx, event) {
      const companyId = event.companyId;
      const invoiceId = event.aggregateId;
      const partyId = event.payload['partyId'];
      if (!companyId || !UUID.test(invoiceId) || typeof partyId !== 'string') return;
      const sent = await trx
        .selectFrom('app.email_delivery')
        .select('id')
        .where('company_id', '=', companyId)
        .where('dedupe_key', '=', `invoice:${invoiceId}`)
        .executeTakeFirst();
      if (sent) return;
      let outcome: 'ready' | 'unavailable' = 'ready';
      const accepted = await acceptedMethods(trx, companyId);
      if ((accepted && !accepted.includes('stripe')) || !deps.client) {
        outcome = 'unavailable';
      } else {
        try {
          // Holds the link lock only; the email's locks are not held here (ADR-0147 item 2).
          await ensureInvoicePaymentLink(trx, deps.client, companyId, invoiceId);
        } catch (error) {
          const code = codeOf(error);
          if (code === null) throw error;
          outcome = 'unavailable';
          log({ event: 'stripe.payment_link.unavailable', invoiceId, code });
        }
      }
      log({ event: 'stripe.payment_link.prepared', invoiceId, outcome });
      // Carries the route, the recipients a person approved included (T-0508 security review 1
      // M-1 route a, DL-1835): the email checks them again before it sends.
      const route = invoiceEmailRouteOf(event.payload);
      if (!route) return;
      await deps.outbox.publish(trx, {
        companyId,
        topic: INVOICE_PDF_STORED,
        aggregateType: event.aggregateType,
        aggregateId: invoiceId,
        payload: invoiceEmailPayload(route, { paymentLink: outcome }),
      });
      // Review I3: a receipt committed while the link was being made is seen by this check, which
      // runs after this transaction commits.
      if (outcome === 'ready') await requestPaymentLinkCheck(trx, deps.outbox, companyId);
    },
  };
}

interface StoredLink {
  id: string;
  invoice_id: string;
  stripe_id: string;
  amount_due: string;
  currency: string;
  invoice_status: string;
  invoice_currency: string;
  payment_link: string | null;
  owed: string;
}

/** What decides whether a stored active link may stay payable (ADR-0147 item 3). */
export interface LinkFacts {
  /** The invoice's AR open amount (NUMERIC text). */
  readonly owed: string;
  readonly invoiceStatus: string;
  readonly amountDue: string;
  readonly currency: string;
  readonly invoiceCurrency: string;
  /** The billing format's payment link (`stripe`, `none`, or null without a format). */
  readonly paymentLink: string | null;
  /** The live accepted payment methods include Stripe (or none are set). */
  readonly stripeAccepted: boolean;
}

/**
 * Why a stored active link must be switched off, or null to keep it (review L4: each rule is
 * tested): a void invoice, a format that no longer offers Stripe links, Stripe no longer accepted,
 * another currency, or another amount than is owed.
 */
export function linkStaleReason(
  l: LinkFacts,
): 'void' | 'format' | 'methods' | 'currency' | 'amount' | null {
  if (l.invoiceStatus === 'void') return 'void';
  if (l.paymentLink !== 'stripe') return 'format';
  if (!l.stripeAccepted) return 'methods';
  if (l.currency !== l.invoiceCurrency) return 'currency';
  if (!new Decimal(l.owed).equals(new Decimal(l.amountDue))) return 'amount';
  return null;
}

/** The company's active links with what decides them (one link with `linkId`). */
async function storedLinks(trx: Trx, companyId: string, linkId: string | null) {
  const { rows } = await sql<StoredLink>`
    SELECT l.id, l.invoice_id, l.stripe_id, l.amount_due::text, l.currency,
           i.status AS invoice_status, i.currency AS invoice_currency, f.payment_link,
           (SELECT coalesce(sum(s.open_amount), 0)::text FROM app.subledger_entry s
             WHERE s.company_id = i.company_id AND s.entry_id = i.entry_id
               AND s.control_role = 'AR_CONTROL') AS owed
      FROM app.stripe_payment_link l
      JOIN app.sales_invoice i
        ON i.tenant_id = l.tenant_id AND i.company_id = l.company_id AND i.id = l.invoice_id
      LEFT JOIN app.billing_format f
        ON f.tenant_id = i.tenant_id AND f.company_id = i.company_id AND f.id = i.billing_format_id
     WHERE l.company_id = ${companyId}::uuid AND l.status = 'active'
           ${linkId ? sql`AND l.id = ${linkId}::uuid` : sql``}
     ORDER BY l.invoice_id`.execute(trx);
  const accepted = await acceptedMethods(trx, companyId);
  const stripeAccepted = accepted === null || accepted.includes('stripe');
  return rows.map((link) => ({
    link,
    reason: linkStaleReason({
      owed: link.owed,
      invoiceStatus: link.invoice_status,
      amountDue: link.amount_due,
      currency: link.currency,
      invoiceCurrency: link.invoice_currency,
      paymentLink: link.payment_link,
      stripeAccepted,
    }),
  }));
}

/**
 * On `ledger.entry.posted` (review M2): asks for a check of the company's links, and nothing else.
 * No Stripe call, so this handler cannot fail because of Stripe and never holds back the other
 * handlers of the posting. A company with no active link is not asked.
 */
export function stripePaymentLinkPostedHandler(deps: { outbox: PublishPort }): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(trx: Trx, event: LinkEvent): Promise<void>;
} {
  return {
    name: STRIPE_PAYMENT_LINK_POSTED_HANDLER,
    topics: [LEDGER_ENTRY_POSTED],
    async handle(trx, event) {
      const companyId = event.companyId;
      if (!companyId) return;
      const any = await trx
        .selectFrom('app.stripe_payment_link')
        .select('id')
        .where('company_id', '=', companyId)
        .where('status', '=', 'active')
        .limit(1)
        .executeTakeFirst();
      if (any) await requestPaymentLinkCheck(trx, deps.outbox, companyId);
    },
  };
}

/**
 * On `stripe.payment_link.check` (review M2): finds the company's active links that are stale and
 * publishes one `stripe.payment_link.switch_off` per link, so each is switched off, retried and, if
 * it keeps failing, raised as a Sync issue on its own. No Stripe call here. A link that already has
 * an undelivered switch-off event is not asked again (one Sync issue per link).
 */
export function stripePaymentLinkCheckHandler(deps: {
  outbox: PublishPort;
  log?: PaymentLinkLog;
}): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(trx: Trx, event: LinkEvent): Promise<void>;
} {
  const log = deps.log ?? (() => undefined);
  return {
    name: STRIPE_PAYMENT_LINK_CHECK_HANDLER,
    topics: [PAYMENT_LINK_CHECK],
    async handle(trx, event) {
      const companyId = event.companyId;
      if (!companyId) return;
      for (const { link, reason } of await storedLinks(trx, companyId, null)) {
        if (reason === null) continue;
        // Re-review N2: the link lock first, so a switch-off still running for this link has
        // committed (its inbox row is visible) before we decide that it is waiting.
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stripe_payment_link:${link.invoice_id}`}, 0))`.execute(
          trx,
        );
        // Re-review N1 (DL-1796 addendum 1): waiting = not delivered and not ended for good. An event whose
        // Sync issue was ignored or resolved is over, so the link is asked for again; an open or
        // retried issue is still waiting (at most one open issue per link). `outbox.deliver` is the
        // handler of an issue for a delivery abandoned without a recorded error.
        const pending = await sql<{ id: string }>`
          SELECT e.id FROM app.outbox_event e
           WHERE e.company_id = ${companyId}::uuid AND e.topic = ${PAYMENT_LINK_SWITCH_OFF}
             AND e.aggregate_type = 'stripe_payment_link' AND e.aggregate_id = ${link.id}::uuid
             AND NOT EXISTS (SELECT 1 FROM app.outbox_inbox i
                              WHERE i.event_id = e.id
                                AND i.handler = ${STRIPE_PAYMENT_LINK_SWITCH_OFF_HANDLER})
             AND NOT EXISTS (SELECT 1 FROM app.sync_issue si
                              WHERE si.event_id = e.id
                                AND si.handler IN (${STRIPE_PAYMENT_LINK_SWITCH_OFF_HANDLER},
                                                   'outbox.deliver')
                                AND si.status IN ('ignored', 'resolved'))
           LIMIT 1`.execute(trx);
        if (pending.rows.length > 0) continue;
        await deps.outbox.publish(trx, {
          companyId,
          topic: PAYMENT_LINK_SWITCH_OFF,
          aggregateType: 'stripe_payment_link',
          aggregateId: link.id,
          payload: { invoiceId: link.invoice_id },
        });
        log({ event: 'stripe.payment_link.stale', invoiceId: link.invoice_id, reason });
      }
    },
  };
}

/**
 * On `stripe.payment_link.switch_off`: switches one link off. Under the link lock it reads the row
 * again; a link no longer active, or no longer stale, is left alone. Then it deactivates the link
 * in Stripe, expires its open Checkout Sessions and marks the row. A Stripe failure fails this event
 * only: it is retried, then raised as a Sync issue. Without a Stripe client, or for a link the key
 * does not know, it fails permanently (Sync issue at once, review M2 and M3).
 */
export function stripePaymentLinkSwitchOffHandler(deps: {
  client: StripeClient | null;
  log?: PaymentLinkLog;
}): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(trx: Trx, event: LinkEvent): Promise<void>;
} {
  const log = deps.log ?? (() => undefined);
  return {
    name: STRIPE_PAYMENT_LINK_SWITCH_OFF_HANDLER,
    topics: [PAYMENT_LINK_SWITCH_OFF],
    async handle(trx, event) {
      const companyId = event.companyId;
      const invoiceId = event.payload['invoiceId'];
      if (!companyId || !UUID.test(event.aggregateId) || typeof invoiceId !== 'string') return;
      // The same lock as ensureInvoicePaymentLink: a link being prepared is not switched off midway.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stripe_payment_link:${invoiceId}`}, 0))`.execute(
        trx,
      );
      const [found] = await storedLinks(trx, companyId, event.aggregateId);
      if (!found || found.reason === null) return;
      if (!deps.client) {
        throw new PaymentLinkError('STRIPE_NOT_CONFIGURED', stripeNotConfiguredMessage(invoiceId));
      }
      // Re-review N4: read the link first. One a person already switched off in Stripe is recorded
      // as off (its sessions still expired); one this key cannot find says what to do.
      let current: { active: boolean };
      try {
        current = await deps.client.retrievePaymentLink(found.link.stripe_id);
      } catch (error) {
        if (error instanceof StripeApiError && error.status === 404) {
          throw new PaymentLinkError('LINK_NOT_FOUND_FOR_KEY', linkNotFoundMessage(invoiceId));
        }
        throw error;
      }
      const expired = current.active
        ? await switchOffStripeLink(deps.client, found.link.stripe_id, invoiceId)
        : await expireOpenSessions(deps.client, found.link.stripe_id);
      await trx
        .updateTable('app.stripe_payment_link')
        .set({ status: 'deactivated', deactivated_at: sql<Date>`clock_timestamp()` })
        .where('id', '=', found.link.id)
        .where('company_id', '=', companyId)
        .execute();
      log({
        event: 'stripe.payment_link.switched_off',
        invoiceId,
        reason: found.reason,
        outcome: current.active ? 'deactivated' : 'already_off',
        sessionsExpired: expired,
      });
    },
  };
}

/**
 * Asks the worker to check the company's payment links (RQ-0265 F9): the API calls it, in the same
 * transaction, after a change that can make a link wrong without posting an entry.
 */
export async function requestPaymentLinkCheck(
  trx: Trx,
  outbox: PublishPort,
  companyId: string,
): Promise<void> {
  await outbox.publish(trx, {
    companyId,
    topic: PAYMENT_LINK_CHECK,
    aggregateType: 'company',
    aggregateId: companyId,
    payload: {},
  });
}
