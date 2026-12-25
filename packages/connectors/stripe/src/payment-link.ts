/**
 * One Stripe Payment Link per invoice and amount due (T-0073, RQ-0115, ADR-0048).
 *
 * Called when a posted invoice is rendered for sending (the `ar.invoice.posted` email handler),
 * never inside the posting transaction. Only invoices whose billing format's payment method is
 * `stripe` get a link. The amount due is the invoice's AR open item (receipts, credit notes and
 * write-offs reduce it); the stored active link is reused while it matches. When the amount due
 * changes, the old link is deactivated in Stripe and marked here, then a new one is created; when
 * nothing is due, no link. The Stripe call carries an idempotency key derived from the invoice and
 * the amount in cents and the number of links already stored (v2, T-0501), so a retry after a
 * rolled-back transaction gets the same link back and a repeated amount gets a new one.
 * Reads the subledger only; writes nothing to ledger tables. Money via decimal.js.
 */
import type { Database } from '@ledgerforce/db';
import type { InvoicePaymentLinkProvider } from '@ledgerforce/documents';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';
import { StripeApiError, type StripeClient } from './client.ts';

type Trx = Transaction<Database>;

/**
 * Shown by Stripe on a link that was switched off. T-0501 review I4: a part-paid invoice gets no
 * new invoice, so the message does not send the customer to "the latest invoice".
 */
export const PAYMENT_LINK_INACTIVE_MESSAGE =
  'This payment link is no longer valid: the amount owed has changed or the invoice is settled. Please contact the sender for the amount still owed.';

/**
 * `LINK_NOT_FOUND_FOR_KEY` (the configured key does not know the link: another Stripe account, or a
 * test link after a move to live mode) and `STRIPE_NOT_CONFIGURED` (no key) are permanent
 * (`retryable: false`): the outbox raises a Sync issue at once, which a person resolves and retries
 * (T-0501 security review M2, M3).
 */
export class PaymentLinkError extends Error {
  readonly code:
    | 'NOT_FOUND'
    | 'NOT_POSTED'
    | 'AMOUNT_NOT_CENTS'
    | 'LINK_NOT_FOUND_FOR_KEY'
    | 'STRIPE_NOT_CONFIGURED';
  readonly retryable: boolean;
  /** The code as the Sync issue shows it (`describeFailure` reads `errorCode`). */
  readonly errorCode: string;
  constructor(code: PaymentLinkError['code'], message: string) {
    super(message);
    this.name = 'PaymentLinkError';
    this.code = code;
    this.errorCode = code;
    this.retryable = code !== 'LINK_NOT_FOUND_FOR_KEY' && code !== 'STRIPE_NOT_CONFIGURED';
  }
}

/**
 * Switch a link off in Stripe: deactivate it, then expire each of its open Checkout Sessions (a
 * session opened before cannot be paid once expired, RQ-0265 S2). Used by the check's switch-off
 * and by `ensureInvoicePaymentLink` when it replaces a link (review I2). A 404 on the link is
 * LINK_NOT_FOUND_FOR_KEY. Returns the number of sessions expired. Safe to repeat.
 */
/**
 * The Sync issue texts of a switch-off that cannot work (T-0501 security re-review N4, DL-1796 addendum 1):
 * what to do, and how the issue closes. A Retry with a key that finds the link succeeds whether
 * the link is still active (deactivated now) or was switched off in Stripe by a person (recorded).
 */
export const linkNotFoundMessage = (invoiceId: string) =>
  `The Stripe key set on the workers cannot find the payment link of invoice ${invoiceId}: it was ` +
  `made with another Stripe account or mode, and it may still be payable. Set LF_STRIPE_SECRET_KEY ` +
  `to that account's key and press Retry: the worker then switches the link off, or records that ` +
  `it is already off, and the issue closes. If you ignore this issue instead, the link stays ` +
  `marked active and the next payment or credit for this company raises it again.`;

export const stripeNotConfiguredMessage = (invoiceId: string) =>
  `LF_STRIPE_SECRET_KEY is not set on this worker, so the Stripe payment link of invoice ` +
  `${invoiceId}, still payable for an amount no longer owed, cannot be switched off. Set ` +
  `LF_STRIPE_SECRET_KEY on every worker and press Retry: the worker then switches the link off, or ` +
  `records that it is already off, and the issue closes. If you ignore this issue instead, the ` +
  `next payment or credit for this company raises it again.`;

export async function switchOffStripeLink(
  client: StripeClient,
  stripeId: string,
  invoiceId: string,
): Promise<number> {
  try {
    await client.deactivatePaymentLink(stripeId);
  } catch (error) {
    if (error instanceof StripeApiError && error.status === 404) {
      throw new PaymentLinkError('LINK_NOT_FOUND_FOR_KEY', linkNotFoundMessage(invoiceId));
    }
    throw error;
  }
  return expireOpenSessions(client, stripeId);
}

/** Expire each open Checkout Session of a link; returns how many were expired. */
export async function expireOpenSessions(client: StripeClient, stripeId: string): Promise<number> {
  let expired = 0;
  for (const session of await client.listOpenCheckoutSessions(stripeId)) {
    if ((await client.expireCheckoutSession(session)) === 'expired') expired++;
  }
  return expired;
}

export interface StoredPaymentLink {
  readonly stripeId: string;
  readonly url: string;
  /** NUMERIC text, 4 decimals. */
  readonly amountDue: string;
  readonly currency: string;
  readonly livemode: boolean;
}

/**
 * v2 (T-0501, RQ-0265 F8): `n` is the number of links already stored for the invoice, so an amount
 * that comes back (100 → 60 → 100) gets a new link instead of Stripe's replay of the deactivated
 * one, while a retry after a rolled-back transaction sees the same `n` and gets the same link.
 */
export const paymentLinkIdempotencyKey = (invoiceId: string, cents: string, n: number) =>
  `lf-plink-v2-${invoiceId}-${cents}-${String(n)}`;

export async function ensureInvoicePaymentLink(
  trx: Trx,
  client: StripeClient,
  companyId: string,
  invoiceId: string,
): Promise<StoredPaymentLink | null> {
  // One caller at a time per invoice (two senders must not both create a link).
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stripe_payment_link:${invoiceId}`}, 0))`.execute(
    trx,
  );
  const inv = (
    await sql<{
      tenant_id: string;
      status: 'draft' | 'posted' | 'void';
      invoice_no: string | null;
      currency: string;
      entry_id: string | null;
      payment_link: 'none' | 'stripe' | null;
    }>`
      SELECT i.tenant_id, i.status, i.invoice_no, i.currency, i.entry_id, f.payment_link
        FROM app.sales_invoice i
        LEFT JOIN app.billing_format f
          ON f.tenant_id = i.tenant_id AND f.company_id = i.company_id AND f.id = i.billing_format_id
       WHERE i.company_id = ${companyId}::uuid AND i.id = ${invoiceId}::uuid`.execute(trx)
  ).rows[0];
  if (!inv)
    throw new PaymentLinkError('NOT_FOUND', `invoice ${invoiceId} is not in company ${companyId}`);
  if (inv.payment_link !== 'stripe') return null;
  if (inv.status === 'draft' || !inv.entry_id || !inv.invoice_no) {
    throw new PaymentLinkError(
      'NOT_POSTED',
      `invoice ${invoiceId} is a draft; only posted invoices are payable`,
    );
  }
  const open = (
    await sql<{ open: string }>`
      SELECT coalesce(sum(open_amount), 0)::text AS open FROM app.subledger_entry
       WHERE company_id = ${companyId}::uuid AND entry_id = ${inv.entry_id}::uuid
         AND control_role = 'AR_CONTROL'`.execute(trx)
  ).rows[0]?.open;
  const due = inv.status === 'void' ? new Decimal(0) : new Decimal(open ?? '0');

  const current = await trx
    .selectFrom('app.stripe_payment_link')
    .select(['id', 'stripe_id', 'url', 'amount_due', 'currency', 'livemode'])
    .where('company_id', '=', companyId)
    .where('invoice_id', '=', invoiceId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  // Reused only for the same amount in the invoice's currency (review I2).
  if (current && due.equals(current.amount_due) && current.currency === inv.currency) {
    return {
      stripeId: current.stripe_id,
      url: current.url,
      amountDue: current.amount_due,
      currency: current.currency,
      livemode: current.livemode,
    };
  }
  if (current) {
    await switchOffStripeLink(client, current.stripe_id, invoiceId);
    await trx
      .updateTable('app.stripe_payment_link')
      .set({ status: 'deactivated', deactivated_at: sql<Date>`clock_timestamp()` })
      .where('id', '=', current.id)
      .execute();
  }
  if (due.lte(0)) return null;

  const cents = due.times(100);
  if (!cents.isInteger()) {
    throw new PaymentLinkError(
      'AMOUNT_NOT_CENTS',
      `amount due ${due.toFixed()} is not whole cents`,
    );
  }
  const stored = await trx
    .selectFrom('app.stripe_payment_link')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('company_id', '=', companyId)
    .where('invoice_id', '=', invoiceId)
    .executeTakeFirstOrThrow();
  const key = paymentLinkIdempotencyKey(invoiceId, cents.toFixed(0), Number(stored.n));
  const meta = {
    lf_tenant_id: inv.tenant_id,
    lf_company_id: companyId,
    lf_invoice_id: invoiceId,
    lf_invoice_no: inv.invoice_no,
  };
  const link = await client.createPaymentLink(
    {
      currency: inv.currency,
      unitAmountCents: cents.toFixed(0),
      name: `Invoice ${inv.invoice_no}`,
      singleUse: true,
      inactiveMessage: PAYMENT_LINK_INACTIVE_MESSAGE,
      metadata: meta,
    },
    key,
  );
  await trx
    .insertInto('app.stripe_payment_link')
    .values({
      company_id: companyId,
      invoice_id: invoiceId,
      amount_due: due.toFixed(4),
      currency: inv.currency,
      stripe_id: link.id,
      url: link.url,
      livemode: link.livemode,
      idempotency_key: key,
      deactivated_at: null,
    })
    .execute();
  return {
    stripeId: link.id,
    url: link.url,
    amountDue: due.toFixed(4),
    currency: inv.currency,
    livemode: link.livemode,
  };
}

/** The documents/email port backed by Stripe. */
export function stripeInvoicePaymentLinks(client: StripeClient): InvoicePaymentLinkProvider {
  return {
    async ensure(trx, companyId, invoiceId) {
      const link = await ensureInvoicePaymentLink(trx, client, companyId, invoiceId);
      return link ? { url: link.url, amountDue: link.amountDue } : null;
    },
  };
}
