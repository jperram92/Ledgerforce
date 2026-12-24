/**
 * Overdue reminder email (T-0068, UC-04 step 2, DL-0402): the outbox handler for
 * `ar.reminder.queued` (published by @ledgerforce/ar `runOverdueReminders`). It emails the Billing
 * To contact (Billing CC copied; recipients rule `reminder`) once per invoice and step: the
 * dedupe key is `reminder:<invoice>:<step>`, recorded in app.email_delivery in the handler's
 * transaction. A customer without a Billing To contact is a delivery failure (retried, then a
 * Sync issue), not a silent skip.
 *
 * Seller (T-0489, RQ-0260, DL-1733): the reminder names the seller as on the invoice the customer
 * holds — the snapshot of the PDF version in force — never a different live name (after a rename a
 * different name is what payment-redirection emails look like). When LedgerForce never stored or
 * emailed the invoice, there is nothing to contradict, so it names the seller from the company's
 * current settings (security review L2). Only when the printed seller is unknown (a PDF stored
 * before snapshots, or an invoice email sent without a stored PDF) does it leave the name out, in
 * the reviewer's wording.
 *
 * Amount (security review L1, I2): what is owed when the reminder is sent, read under the invoice
 * email's lock and the open-item lock (a receipt being allocated waits for the send, or the
 * reminder waits for the receipt); nothing owed, no reminder. A currency other than AUD is named.
 */
import type { Database } from '@ledgerforce/db';
import {
  amountIsOwed,
  CUSTOMER_INVOICE,
  findCurrentDocumentRendition,
  formatDate,
  invoiceAmountOwed,
  invoiceDocumentFromSnapshot,
} from '@ledgerforce/documents';
import type { OutboxEvent, OutboxHandler } from '@ledgerforce/outbox';
import { sql, type Transaction } from 'kysely';
import { amountText } from './amount-text.ts';
import { alreadySent, EmailError, sendOnce } from './invoice-email.ts';
import { resolveRecipients } from './recipients.ts';
import type { EmailSender } from './sender.ts';

type Trx = Transaction<Database>;

/** Same string as @ledgerforce/ar REMINDER_QUEUED (email does not depend on ar at runtime). */
export const REMINDER_QUEUED_TOPIC = 'ar.reminder.queued';

const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/**
 * Said instead of a seller name when the seller printed on the customer's copy is unknown (T-0489
 * security review L2, the reviewer's wording). Kept as the export name of DL-1733's line.
 */
export const REMINDER_SENDER_CHECK =
  'We have left our name out because we cannot confirm how it appears on your copy. Check that you have an invoice with this number and who it is from.\n' +
  'This email contains no bank details or payment link. If anything looks wrong, phone the business on a number you already have, not one from an email.';

/**
 * The seller to name: as printed on the PDF in force (its snapshot); the company's current name
 * when LedgerForce never stored or emailed the invoice; null when the printed seller is unknown.
 */
async function sellerToName(
  trx: Trx,
  companyId: string,
  invoiceId: string,
): Promise<string | null> {
  const r = await findCurrentDocumentRendition(trx, companyId, CUSTOMER_INVOICE, invoiceId);
  if (r) {
    if (r.snapshot === null || r.snapshot === undefined) return null;
    return invoiceDocumentFromSnapshot(r.snapshot).supplier.legalName;
  }
  if (await alreadySent(trx, companyId, `invoice:${invoiceId}`)) return null;
  const c = await trx
    .selectFrom('app.company')
    .select('legal_name')
    .where('id', '=', companyId)
    .executeTakeFirst();
  return c?.legal_name ?? null;
}

export function reminderEmailHandler(deps: { sender: EmailSender }): OutboxHandler {
  return {
    name: 'email.reminder_queued',
    topics: [REMINDER_QUEUED_TOPIC],
    async handle(trx: Trx, event: OutboxEvent): Promise<void> {
      const companyId = event.companyId;
      const p = event.payload;
      const partyId = text(p['partyId']);
      const invoiceNo = text(p['invoiceNo']);
      const dueDate = text(p['dueDate']);
      const amountDue = text(p['amountDue']);
      const step = p['step'];
      if (
        !companyId ||
        !partyId ||
        !invoiceNo ||
        !dueDate ||
        !amountDue ||
        typeof step !== 'number'
      ) {
        throw new EmailError('INVALID_EVENT', `event ${event.id} is not a complete reminder`);
      }
      const recipients = await resolveRecipients(trx, companyId, partyId, 'reminder');
      if (recipients.to.length === 0) {
        throw new EmailError(
          'NO_RECIPIENT',
          `reminder for invoice ${invoiceNo}: the customer has no Billing To contact`,
        );
      }
      const invoiceId = event.aggregateId;
      // The invoice email's lock, then the open-item lock (same order as the invoice email).
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`lf.invoice_email:${invoiceId}`}, 0))`.execute(
        trx,
      );
      const amounts = await invoiceAmountOwed(trx, companyId, invoiceId, { lock: true });
      if (!amountIsOwed(amounts.owed)) return;
      const inv = await trx
        .selectFrom('app.sales_invoice')
        .select('currency')
        .where('company_id', '=', companyId)
        .where('id', '=', invoiceId)
        .executeTakeFirst();
      const owed = amountText(amounts.owed, inv?.currency ?? 'AUD');
      const seller = await sellerToName(trx, companyId, invoiceId);
      await sendOnce(trx, deps.sender, {
        companyId,
        purpose: 'reminder',
        key: `reminder:${invoiceId}:${String(step)}`,
        message: {
          to: recipients.to,
          cc: recipients.cc,
          subject: `Payment reminder: invoice ${invoiceNo} is overdue`,
          text: seller
            ? `Our records show that invoice ${invoiceNo} from ${seller} was due on ` +
              `${formatDate(dueDate)}.\n` +
              `${owed} is still outstanding.\n` +
              `If you have already paid, please disregard this reminder. Otherwise please arrange ` +
              `payment or contact us.\n`
            : `This is a reminder about invoice ${invoiceNo}, due on ${formatDate(dueDate)}. ` +
              `${owed} is still outstanding.\n` +
              `${REMINDER_SENDER_CHECK}\n`,
        },
      });
    },
  };
}
