/**
 * Invoices whose invoice email is held (T-0487, RQ-0258 F8/F9, DL-1714, DL-1715; one rule since
 * T-0508 security re-review 3, DL-1850). Used by the overdue reminder run (no reminder for an
 * invoice the customer never received), by the review of a legacy invoice PDF (send the held email
 * once afterwards) and by the invoice page's list of undelivered invoice emails
 * (`undeliveredInvoiceEmail` in @ledgerforce/documents), which lists exactly these invoices.
 *
 * One rule over the invoice email's own chain (security re-review 4, DL-1850 amended): the email is
 * held when no invoice email was delivered (`app.email_delivery` under `invoice:<id>`) and a step
 * of its chain failed and has not been handled since, or the email waits for a PDF request:
 * - a step failed: a delivery failure (`app.outbox_delivery_failure`) of one of the chain's
 *   handlers on an event of the invoice without a handled mark (`app.outbox_inbox`) for that
 *   handler. The chain's handlers are the email itself (`email.invoice_posted`), the PDF job
 *   (`documents.invoice_pdf`) on any PDF request except one only to open the PDF
 *   (`reissue_only`), the posting's first request included (L-m), and the payment-link job
 *   (`stripe.payment_link_prepare`, asked for only by the email, L-l). Decided by the event's
 *   state, never by the error code, so any reason counts, failures recorded before failures
 *   carried an error code included (L-g), and an ignored Sync issue does not end it (L-f): only a
 *   delivery or a later handling of that event does (I-1);
 * - the email waits for a PDF request: a `documents.invoice_pdf.requested` with the explicit
 *   purpose `invoice_email` (asked for by the stored email handler or a review) not handled yet.
 * A posting's first request that never ran and never failed (no renderer configured) does not
 * count: reminders must not stop for that alone.
 * Names are spelled out here (not imported from @ledgerforce/documents or @ledgerforce/email,
 * which depend on this package): they are the outbox's stable topic and handler names.
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';

type Trx = Transaction<Database>;

const INVOICE_EMAIL_HANDLER = 'email.invoice_posted';
const PDF_JOB_HANDLER = 'documents.invoice_pdf';
const PDF_REQUESTED = 'documents.invoice_pdf.requested';
const PAYMENT_LINK_HANDLER = 'stripe.payment_link_prepare';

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
                       AND (f.handler IN (${INVOICE_EMAIL_HANDLER}, ${PAYMENT_LINK_HANDLER})
                            OR (f.handler = ${PDF_JOB_HANDLER}
                                AND e.topic = ${PDF_REQUESTED}
                                AND e.payload ->> 'purpose' IS DISTINCT FROM 'reissue_only'))
                       AND NOT EXISTS (SELECT 1 FROM app.outbox_inbox x
                                        WHERE x.tenant_id = e.tenant_id AND x.event_id = e.id
                                          AND x.handler = f.handler))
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
