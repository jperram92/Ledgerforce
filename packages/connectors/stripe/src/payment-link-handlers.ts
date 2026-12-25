/**
 * Payment links in the worker's invoice email (T-0501, RQ-0265, ADR-0147).
 *
 * - `storedInvoicePaymentLinks()`: the email's store. A database read only, so it may run under the
 *   email's locks. It returns the active link stored for exactly the amount owed, in the invoice's
 *   currency, and never a link for another amount.
 * - `stripePaymentLinkPrepareHandler`: on `stripe.payment_link.requested`, holding only the link
 *   lock (taken by ensureInvoicePaymentLink), it ensures the link with the client's short deadline,
 *   then publishes `documents.invoice_pdf.stored` again, with `paymentLink: 'ready'` or
 *   `'unavailable'`. A Stripe error, a timeout or a refusal means `'unavailable'`: the email then goes
 *   out without a link. Nothing happens once the invoice email has been sent.
 * - `stripePaymentLinkCheckHandler`: on `ledger.entry.posted` and `stripe.payment_link.check`, it
 *   switches off every active link of the company that is no longer exact (amount or currency) or no
 *   longer allowed (live accepted methods, the billing format's payment link, a void invoice). It
 *   deactivates the link in Stripe, expires its open Checkout Sessions and marks the row. A Stripe
 *   failure fails the delivery, so the outbox retries it and then raises a Sync issue.
 *
 * Log lines carry the invoice id, the outcome and Stripe's error code only: never the key, a link
 * URL or a response body. Reads the subledger only; writes no ledger table. Money via decimal.js.
 */
import type { Database } from '@ledgerforce/db';
import {
  INVOICE_PAYMENT_LINK_REQUESTED,
  INVOICE_PDF_STORED,
  type InvoicePaymentLinkStore,
} from '@ledgerforce/documents';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';
import { StripeApiError, StripeConfigError, type StripeClient } from './client.ts';
import { ensureInvoicePaymentLink, PaymentLinkError } from './payment-link.ts';

type Trx = Transaction<Database>;

export const PAYMENT_LINK_REQUESTED = INVOICE_PAYMENT_LINK_REQUESTED;
/** Published by the API after a change that can make a link wrong without posting (RQ-0265 F9). */
export const PAYMENT_LINK_CHECK = 'stripe.payment_link.check';
/** The deadline of the link client's Stripe calls (ADR-0147 item 2). */
export const PAYMENT_LINK_TIMEOUT_MS = 5_000;
export const STRIPE_PAYMENT_LINK_PREPARE_HANDLER = 'stripe.payment_link_prepare';
export const STRIPE_PAYMENT_LINK_CHECK_HANDLER = 'stripe.payment_link_check';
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
  client: StripeClient;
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
      if (accepted && !accepted.includes('stripe')) {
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
      const purpose = event.payload['purpose'];
      await deps.outbox.publish(trx, {
        companyId,
        topic: INVOICE_PDF_STORED,
        aggregateType: event.aggregateType,
        aggregateId: invoiceId,
        payload: {
          partyId,
          ...(typeof purpose === 'string' ? { purpose } : {}),
          paymentLink: outcome,
        },
      });
    },
  };
}

interface ActiveLink {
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

export function stripePaymentLinkCheckHandler(deps: {
  client: StripeClient;
  log?: PaymentLinkLog;
}): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(trx: Trx, event: LinkEvent): Promise<void>;
} {
  const log = deps.log ?? (() => undefined);
  return {
    name: STRIPE_PAYMENT_LINK_CHECK_HANDLER,
    topics: [LEDGER_ENTRY_POSTED, PAYMENT_LINK_CHECK],
    async handle(trx, event) {
      const companyId = event.companyId;
      if (!companyId) return;
      const { rows } = await sql<ActiveLink>`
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
         ORDER BY l.invoice_id`.execute(trx);
      if (rows.length === 0) return;
      const accepted = await acceptedMethods(trx, companyId);
      const allowed = accepted === null || accepted.includes('stripe');
      for (const link of rows) {
        const owed = link.invoice_status === 'void' ? new Decimal(0) : new Decimal(link.owed);
        const exact =
          owed.equals(new Decimal(link.amount_due)) && link.currency === link.invoice_currency;
        if (allowed && link.payment_link === 'stripe' && exact) continue;
        await switchOff(trx, deps.client, companyId, link, log);
      }
    },
  };
}

async function switchOff(
  trx: Trx,
  client: StripeClient,
  companyId: string,
  link: ActiveLink,
  log: PaymentLinkLog,
): Promise<void> {
  // The same lock as ensureInvoicePaymentLink: a link being prepared is not switched off midway.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stripe_payment_link:${link.invoice_id}`}, 0))`.execute(
    trx,
  );
  const still = await trx
    .selectFrom('app.stripe_payment_link')
    .select('id')
    .where('id', '=', link.id)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!still) return;
  await client.deactivatePaymentLink(link.stripe_id);
  let expired = 0;
  for (const session of await client.listOpenCheckoutSessions(link.stripe_id)) {
    if ((await client.expireCheckoutSession(session)) === 'expired') expired++;
  }
  await trx
    .updateTable('app.stripe_payment_link')
    .set({ status: 'deactivated', deactivated_at: sql<Date>`clock_timestamp()` })
    .where('id', '=', link.id)
    .where('company_id', '=', companyId)
    .execute();
  log({
    event: 'stripe.payment_link.switched_off',
    invoiceId: link.invoice_id,
    sessionsExpired: expired,
  });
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
