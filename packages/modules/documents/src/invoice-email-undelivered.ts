/**
 * The invoice page's entry for a posted invoice email that has not been delivered (T-0508 security
 * re-review 3 L-f, DL-1850). One rule: whenever the invoice email is held (`invoiceEmailHeld` in
 * @ledgerforce/ar: no delivery, and an invoice email event that failed and was not handled since,
 * or a PDF request it waits for), the page lists it, whatever the reason, with the reason and the
 * one action that sends it. Nothing is listed for an invoice that is not held, so reminders stop
 * exactly for the invoices the page lists.
 *
 * Reasons and their action, in this order:
 * 1. `recipients_not_approved` — after a person's PDF review, whom it goes to waits for a person's
 *    confirmation (`heldRecipientChange`): `confirm_recipients` on the PDF page; with no Billing To
 *    contact now, `no_contact` and `add_contact` first.
 * 2. The latest open or ignored Sync issue of the invoice's email or PDF job on an event not handled
 *    since and, for the email, not carried on by a later confirmation (an ignored issue is still
 *    listed, L-f):
 *    - `new_pdf_not_ready` (the email waits for the review's new PDF): `retry_issue`; when a PDF job
 *      issue of the invoice is open or ignored too, that one is listed instead (`pdf_failed`), since
 *      the email cannot go before the PDF exists;
 *    - `pdf_needs_review` while the stored PDF still needs a review: `review_pdf`;
 *    - `no_contact`: `add_contact`, or `retry_issue` once a contact exists;
 *    - `pdf_failed` (the PDF job failed): `retry_issue`;
 *    - anything else (the mail server, a changed recipient after its confirmation, a failure without
 *      an error code): `send_failed`, `retry_issue`.
 * 3. No such issue: the outbox is still trying (`action: 'none'`) — `new_pdf_not_ready`,
 *    `waiting_for_pdf` (a PDF request is queued) or `retrying`.
 * No addresses: the reason and action only (the PDF review panel shows recipients with its
 * permission).
 */
import { invoiceEmailHeld } from '@ledgerforce/ar';
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import { invoiceEmailRecipients } from './invoice-amounts.ts';
import { heldRecipientChange } from './invoice-email-recipients.ts';
import { checkInvoiceRendition, INVOICE_PDF_STORED } from './invoice-rendition.ts';

type Trx = Transaction<Database>;

const INVOICE_EMAIL_HANDLER = 'email.invoice_posted';
const PDF_JOB_HANDLER = 'documents.invoice_pdf';
const PDF_REQUESTED = 'documents.invoice_pdf.requested';

export type UndeliveredInvoiceEmailReason =
  | 'recipients_not_approved'
  | 'no_contact'
  | 'pdf_needs_review'
  | 'new_pdf_not_ready'
  | 'pdf_failed'
  | 'send_failed'
  | 'waiting_for_pdf'
  | 'retrying';

export type UndeliveredInvoiceEmailAction =
  'confirm_recipients' | 'add_contact' | 'review_pdf' | 'retry_issue' | 'none';

export interface UndeliveredInvoiceEmail {
  readonly reason: UndeliveredInvoiceEmailReason;
  readonly action: UndeliveredInvoiceEmailAction;
  /** The Sync issue the action retries, or the one behind the reason; null while retrying. */
  readonly issueId: string | null;
  readonly issueStatus: 'open' | 'ignored' | null;
}

interface IssueRow {
  issue_id: string;
  status: 'open' | 'ignored';
  handler: string;
  error_code: string | null;
  error_message: string;
}

/** Open or ignored Sync issues of the invoice's email and PDF job, on events not handled since. */
async function liveIssues(trx: Trx, companyId: string, invoiceId: string): Promise<IssueRow[]> {
  const { rows } = await sql<IssueRow>`
    SELECT si.id::text AS issue_id, si.status, si.handler, si.error_code, si.error_message
      FROM app.sync_issue si
      JOIN app.outbox_event e ON e.tenant_id = si.tenant_id AND e.id = si.event_id
     WHERE e.company_id = ${companyId} AND e.aggregate_id = ${invoiceId}::uuid
       AND si.handler IN (${INVOICE_EMAIL_HANDLER}, ${PDF_JOB_HANDLER})
       AND si.status IN ('open', 'ignored')
       AND NOT EXISTS (SELECT 1 FROM app.outbox_inbox x
                        WHERE x.tenant_id = e.tenant_id AND x.event_id = e.id
                          AND x.handler = si.handler)
       -- A confirmation on the PDF page published since carries the email on (its own failure is
       -- a later issue).
       AND NOT (si.handler = ${INVOICE_EMAIL_HANDLER}
                AND EXISTS (SELECT 1 FROM app.outbox_event c
                             WHERE c.company_id = ${companyId} AND c.aggregate_id = ${invoiceId}::uuid
                               AND c.topic = ${INVOICE_PDF_STORED} AND c.payload ? 'confirmationKey'
                               AND c.created_at >= si.last_failed_at))
     ORDER BY si.last_failed_at DESC, si.id DESC`.execute(trx);
  return rows;
}

async function partyOf(trx: Trx, companyId: string, invoiceId: string): Promise<string> {
  const inv = await trx
    .selectFrom('app.sales_invoice')
    .select('party_id')
    .where('company_id', '=', companyId)
    .where('id', '=', invoiceId)
    .executeTakeFirstOrThrow();
  return inv.party_id;
}

const entry = (
  reason: UndeliveredInvoiceEmailReason,
  action: UndeliveredInvoiceEmailAction,
  issue: IssueRow | null,
): UndeliveredInvoiceEmail => ({
  reason,
  action,
  issueId: issue?.issue_id ?? null,
  issueStatus: issue?.status ?? null,
});

/** The undelivered invoice email of an invoice, or null (see the file comment). */
export async function undeliveredInvoiceEmail(
  trx: Trx,
  companyId: string,
  invoiceId: string,
): Promise<UndeliveredInvoiceEmail | null> {
  if (!(await invoiceEmailHeld(trx, companyId, invoiceId))) return null;
  const change = await heldRecipientChange(trx, companyId, invoiceId);
  if (change) {
    const issue: IssueRow = {
      issue_id: change.issueId,
      status: change.issueStatus,
      handler: INVOICE_EMAIL_HANDLER,
      error_code: null,
      error_message: '',
    };
    return change.recipientsDigest
      ? entry('recipients_not_approved', 'confirm_recipients', issue)
      : entry('no_contact', 'add_contact', issue);
  }
  const issues = await liveIssues(trx, companyId, invoiceId);
  const latest = issues[0];
  if (latest) {
    if (latest.handler === INVOICE_EMAIL_HANDLER && latest.error_code === 'NEW_PDF_PENDING') {
      const pdf = issues.find((i) => i.handler === PDF_JOB_HANDLER);
      return pdf
        ? entry('pdf_failed', 'retry_issue', pdf)
        : entry('new_pdf_not_ready', 'retry_issue', latest);
    }
    if (latest.error_code === 'REISSUE_NEEDS_REVIEW') {
      const check = await checkInvoiceRendition(trx, companyId, invoiceId);
      if (check.status === 'outdated' && check.reason === 'remittance_unknown') {
        return entry('pdf_needs_review', 'review_pdf', latest);
      }
    }
    if (latest.handler === PDF_JOB_HANDLER) return entry('pdf_failed', 'retry_issue', latest);
    if (latest.error_code === 'NO_RECIPIENT') {
      const now = await invoiceEmailRecipients(
        trx,
        companyId,
        await partyOf(trx, companyId, invoiceId),
      );
      return entry('no_contact', now.digest ? 'retry_issue' : 'add_contact', latest);
    }
    return entry('send_failed', 'retry_issue', latest);
  }
  // No issue: the outbox is still trying.
  const { rows: failed } = await sql<{ error_code: string | null }>`
    SELECT d.error_code
      FROM app.outbox_event e
      JOIN app.outbox_delivery_failure d ON d.tenant_id = e.tenant_id AND d.event_id = e.id
     WHERE e.company_id = ${companyId} AND e.aggregate_id = ${invoiceId}::uuid
       AND d.handler = ${INVOICE_EMAIL_HANDLER}
       AND NOT EXISTS (SELECT 1 FROM app.outbox_inbox x
                        WHERE x.tenant_id = e.tenant_id AND x.event_id = e.id
                          AND x.handler = ${INVOICE_EMAIL_HANDLER})
     ORDER BY d.failed_at DESC, d.id DESC LIMIT 1`.execute(trx);
  if (failed[0]?.error_code === 'NEW_PDF_PENDING') return entry('new_pdf_not_ready', 'none', null);
  const { rows: waiting } = await sql<{ n: number }>`
    SELECT 1 AS n FROM app.outbox_event e
     WHERE e.company_id = ${companyId} AND e.aggregate_id = ${invoiceId}::uuid
       AND e.topic = ${PDF_REQUESTED} AND e.payload ->> 'purpose' = 'invoice_email'
       AND NOT EXISTS (SELECT 1 FROM app.outbox_inbox x
                        WHERE x.tenant_id = e.tenant_id AND x.event_id = e.id
                          AND x.handler = ${PDF_JOB_HANDLER})
     LIMIT 1`.execute(trx);
  return waiting.length > 0
    ? entry('waiting_for_pdf', 'none', null)
    : entry('retrying', 'none', null);
}
