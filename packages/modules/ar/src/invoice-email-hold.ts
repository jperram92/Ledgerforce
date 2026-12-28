/**
 * Invoices whose invoice email is held (T-0487, RQ-0258 F8/F9, DL-1714, DL-1715). Used by the
 * overdue reminder run (no reminder for an invoice the customer never received) and by the review
 * of a legacy invoice PDF (send the held email once afterwards).
 *
 * An invoice's email is held when no invoice email was delivered (`app.email_delivery` under
 * `invoice:<id>`) and either
 * - its invoice email failed because the stored PDF needs a person's review (a delivery failure of
 *   `email.invoice_posted` with `REISSUE_NEEDS_REVIEW` on an event of the invoice; one recorded
 *   before failures carried an error code is recognised by its message), or
 * - a PDF request that a held invoice email waits for has not been handled by the PDF job yet: a
 *   `documents.invoice_pdf.requested` with the explicit purpose `invoice_email`, which only the
 *   stored email handler (holding an email whose PDF is outdated) and a review publish. The first
 *   request of a posting carries no purpose and does not count: without a configured renderer it is
 *   never handled, and reminders must not stop for that alone.
 * - (T-0508 R-3, DL-1801) its held email was not sent because the customer's Billing To contact
 *   changed after a person's PDF review decided to send it (`RECIPIENT_CHANGED`): it waits for a
 *   person to check the new recipient and retry.
 * - (T-0508 security review 2, DL-1843) its email failed NO_RECIPIENT and a person's PDF review
 *   decided to issue the invoice again: the PDF page shows the held email and asks a person to add
 *   a contact and confirm it; no reminder goes out for an invoice the customer never received.
 *   A RECIPIENT_CHANGED wait also covers an event without approved recipients after such a review.
 * Names are spelled out here (not imported from @ledgerforce/documents or @ledgerforce/email,
 * which depend on this package): they are the outbox's stable topic and handler names.
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';

type Trx = Transaction<Database>;

const INVOICE_EMAIL_HANDLER = 'email.invoice_posted';
const PDF_JOB_HANDLER = 'documents.invoice_pdf';
const PDF_REQUESTED = 'documents.invoice_pdf.requested';
const NEEDS_REVIEW = 'REISSUE_NEEDS_REVIEW';
const RECIPIENT_CHANGED = 'RECIPIENT_CHANGED';
const NO_RECIPIENT = 'NO_RECIPIENT';
/**
 * A failure recorded before failures carried an error code (T-0470 alone, security review I-4):
 * both messages of REISSUE_NEEDS_REVIEW contain this phrase (documents NEEDS_REVIEW_MESSAGE_PHRASE).
 */
const NEEDS_REVIEW_PHRASE = 'stored before LedgerForce recorded what';

/** The ids among `invoiceIds` whose invoice email is held (see the file comment). */
export async function invoicesWithHeldEmail(
  trx: Trx,
  companyId: string,
  invoiceIds: readonly string[],
): Promise<Set<string>> {
  if (invoiceIds.length === 0) return new Set();
  const { rows } = await sql<{ id: string }>`
    SELECT i.id::text AS id
      FROM unnest(${[...invoiceIds]}::uuid[]) AS i(id)
     WHERE NOT EXISTS (SELECT 1 FROM app.email_delivery d
                        WHERE d.company_id = ${companyId}
                          AND d.dedupe_key = 'invoice:' || i.id::text)
       AND (EXISTS (SELECT 1 FROM app.outbox_event e
                      JOIN app.outbox_delivery_failure f
                        ON f.tenant_id = e.tenant_id AND f.event_id = e.id
                     WHERE e.company_id = ${companyId} AND e.aggregate_id = i.id
                       AND f.handler = ${INVOICE_EMAIL_HANDLER}
                       AND (f.error_code IN (${NEEDS_REVIEW}, ${RECIPIENT_CHANGED})
                            OR (f.error_code IS NULL
                                AND strpos(f.error_message, ${NEEDS_REVIEW_PHRASE}) > 0)
                            OR (f.error_code = ${NO_RECIPIENT}
                                AND EXISTS (SELECT 1 FROM app.document_rendition_review r
                                             WHERE r.company_id = ${companyId}
                                               AND r.document_id = i.id
                                               AND r.outcome = 'reissue'))))
            OR EXISTS (SELECT 1 FROM app.outbox_event e
                        WHERE e.company_id = ${companyId} AND e.aggregate_id = i.id
                          AND e.topic = ${PDF_REQUESTED}
                          AND e.payload ->> 'purpose' = 'invoice_email'
                          AND NOT EXISTS (SELECT 1 FROM app.outbox_inbox x
                                           WHERE x.tenant_id = e.tenant_id AND x.event_id = e.id
                                             AND x.handler = ${PDF_JOB_HANDLER})))`.execute(trx);
  return new Set(rows.map((r) => r.id));
}

/** Whether the invoice email of one invoice is held. */
export async function invoiceEmailHeld(
  trx: Trx,
  companyId: string,
  invoiceId: string,
): Promise<boolean> {
  return (await invoicesWithHeldEmail(trx, companyId, [invoiceId])).has(invoiceId);
}
