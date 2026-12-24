/**
 * Overdue reminder email (T-0068, UC-04 step 2, DL-0402): the outbox handler for
 * `ar.reminder.queued` (published by @ledgerforce/ar `runOverdueReminders`). It emails the Billing
 * To contact (Billing CC copied; recipients rule `reminder`) once per invoice and step: the
 * dedupe key is `reminder:<invoice>:<step>`, recorded in app.email_delivery in the handler's
 * transaction. A customer without a Billing To contact is a delivery failure (retried, then a
 * Sync issue), not a silent skip.
 *
 * Seller (T-0489, RQ-0260, DL-1733): the reminder names the seller as on the invoice the customer
 * holds — the snapshot of the PDF version in force — never the company's live name (after a rename
 * a different name is what payment-redirection emails look like). Without a snapshot (no stored
 * PDF, or one stored before snapshots), it names no seller and asks the customer to check by phone.
 */
import type { Database } from '@ledgerforce/db';
import {
  CUSTOMER_INVOICE,
  findCurrentDocumentRendition,
  formatDate,
  formatMoney,
  invoiceDocumentFromSnapshot,
} from '@ledgerforce/documents';
import type { OutboxEvent, OutboxHandler } from '@ledgerforce/outbox';
import type { Transaction } from 'kysely';
import { EmailError, sendOnce } from './invoice-email.ts';
import { resolveRecipients } from './recipients.ts';
import type { EmailSender } from './sender.ts';

type Trx = Transaction<Database>;

/** Same string as @ledgerforce/ar REMINDER_QUEUED (email does not depend on ar at runtime). */
export const REMINDER_QUEUED_TOPIC = 'ar.reminder.queued';

const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** Said instead of a seller name when the PDF in force has no snapshot (DL-1733). */
export const REMINDER_SENDER_CHECK =
  'The invoice we sent shows who it is from. If you are not expecting this reminder, phone us on a number you already know.';

/** The seller as printed on the invoice's PDF in force, or null when it has no snapshot. */
async function printedSeller(
  trx: Trx,
  companyId: string,
  invoiceId: string,
): Promise<string | null> {
  const r = await findCurrentDocumentRendition(trx, companyId, CUSTOMER_INVOICE, invoiceId);
  if (r?.snapshot === null || r?.snapshot === undefined) return null;
  return invoiceDocumentFromSnapshot(r.snapshot).supplier.legalName;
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
      const seller = await printedSeller(trx, companyId, event.aggregateId);
      await sendOnce(trx, deps.sender, {
        companyId,
        purpose: 'reminder',
        key: `reminder:${event.aggregateId}:${String(step)}`,
        message: {
          to: recipients.to,
          cc: recipients.cc,
          subject: `Payment reminder: invoice ${invoiceNo} is overdue`,
          text:
            `Our records show that invoice ${invoiceNo}${seller ? ` from ${seller}` : ''} was due ` +
            `on ${formatDate(dueDate)}.\n` +
            `${formatMoney(amountDue)} is still outstanding.\n` +
            (seller ? '' : `${REMINDER_SENDER_CHECK}\n`) +
            `If you have already paid, please disregard this reminder. Otherwise please arrange ` +
            `payment or contact us.\n`,
        },
      });
    },
  };
}
