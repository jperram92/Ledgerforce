/**
 * The invoice page's entry for a posted invoice email that has not been delivered (T-0508 security
 * re-review 3 L-f, DL-1850; re-review 4). One rule: whenever the invoice email is held
 * (`invoiceEmailHeld` in @ledgerforce/ar: no delivery, and a step of the email's chain — the PDF
 * job, the payment-link job or the email itself — failed and was not handled since, or a PDF request
 * it waits for), the page lists it, whatever the reason, with the reason and the one action that
 * sends it. Nothing is listed for an invoice that is not held, so reminders stop
 * exactly for the invoices the page lists.
 *
 * Reasons and their action, in this order:
 * 1. `recipients_not_approved` — after a person's PDF review, whom it goes to waits for a person's
 *    confirmation (`heldRecipientChange`): `confirm_recipients` on the PDF page; with no Billing To
 *    contact now, `no_contact` and `add_contact` first.
 * 2. The latest open or ignored Sync issue of a step of the chain on an event not handled since (an
 *    ignored issue is still listed, L-f), leaving out an email issue carried on by a later
 *    confirmation and any issue a later reissue review replaced (named in its `sync_issue_ids`,
 *    L-k: the page then describes the approved email, not the old issue):
 *    - `new_pdf_not_ready` (the email waits for the review's new PDF): `retry_issue`; when a PDF job
 *      issue of the invoice is open or ignored too, that one is listed instead, since the email
 *      cannot go before the PDF exists (its request may be one only to open the PDF, when the
 *      email was still queued at the review). Otherwise a PDF issue of a `reissue_only` request is
 *      not the email's and is skipped;
 *    - `pdf_needs_review` while the stored PDF still needs a review and the issue asks for one
 *      (`REISSUE_NEEDS_REVIEW`, or `REVIEW_OUTDATED`: the details changed after the review, L-j):
 *      `review_pdf`, since a retry would fail the same way;
 *    - `payment_link_failed` (the payment-link job failed, L-l): `retry_issue`;
 *    - `no_contact`: `add_contact`, or `retry_issue` once a contact exists;
 *    - `pdf_failed` (the PDF job failed): `retry_issue`;
 *    - anything else (the mail server, a changed recipient after its confirmation, a failure without
 *      an error code): `send_failed`, `retry_issue`.
 * 3. No such issue: the outbox is still trying (`action: 'none'`) — `new_pdf_not_ready`,
 *    `waiting_for_pdf` (a PDF request the email waits for is queued, or the posting's first request
 *    failed and is retried, L-m) or `retrying`.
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
const PAYMENT_LINK_HANDLER = 'stripe.payment_link_prepare';
/** Codes of a PDF job or email issue that only a person's review of the PDF clears (L-j). */
const NEEDS_REVIEW_CODES = new Set(['REISSUE_NEEDS_REVIEW', 'REVIEW_OUTDATED']);

export type UndeliveredInvoiceEmailReason =
  | 'recipients_not_approved'
  | 'no_contact'
  | 'pdf_needs_review'
  | 'new_pdf_not_ready'
  | 'pdf_failed'
  | 'payment_link_failed'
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
  /** A PDF job issue's request purpose (`reissue_only` counts only for an email waiting on it). */
  purpose: string | null;
}

/** Open or ignored Sync issues of the email's chain, on events not handled since (see above). */
async function liveIssues(trx: Trx, companyId: string, invoiceId: string): Promise<IssueRow[]> {
  const { rows } = await sql<IssueRow>`
    SELECT si.id::text AS issue_id, si.status, si.handler, si.error_code, si.error_message,
           e.payload ->> 'purpose' AS purpose
      FROM app.sync_issue si
      JOIN app.outbox_event e ON e.tenant_id = si.tenant_id AND e.id = si.event_id
     WHERE e.company_id = ${companyId} AND e.aggregate_id = ${invoiceId}::uuid
       AND (si.handler IN (${INVOICE_EMAIL_HANDLER}, ${PAYMENT_LINK_HANDLER})
            OR (si.handler = ${PDF_JOB_HANDLER} AND e.topic = ${PDF_REQUESTED}))
       AND si.status IN ('open', 'ignored')
       -- Replaced by a later reissue review (L-k).
       AND NOT EXISTS (SELECT 1 FROM app.document_rendition_review r
                        WHERE r.company_id = ${companyId} AND r.document_id = ${invoiceId}::uuid
                          AND r.outcome = 'reissue' AND si.id = ANY(r.sync_issue_ids))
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
      purpose: null,
    };
    return change.recipientsDigest
      ? entry('recipients_not_approved', 'confirm_recipients', issue)
      : entry('no_contact', 'add_contact', issue);
  }
  const issues = await liveIssues(trx, companyId, invoiceId);
  /** Whether a person must review the PDF before this issue can succeed (L-j). */
  const needsReview = async (issue: IssueRow): Promise<boolean> => {
    if (!issue.error_code || !NEEDS_REVIEW_CODES.has(issue.error_code)) return false;
    const check = await checkInvoiceRendition(trx, companyId, invoiceId);
    return check.status === 'outdated' && check.reason === 'remittance_unknown';
  };
  const pdfFailed = async (issue: IssueRow) =>
    (await needsReview(issue))
      ? entry('pdf_needs_review', 'review_pdf', issue)
      : entry('pdf_failed', 'retry_issue', issue);
  // A PDF request only to open the PDF is in the chain only for an email waiting on that PDF.
  const latest = issues.find((i) => i.handler !== PDF_JOB_HANDLER || i.purpose !== 'reissue_only');
  if (latest) {
    if (latest.handler === INVOICE_EMAIL_HANDLER && latest.error_code === 'NEW_PDF_PENDING') {
      const pdf = issues.find((i) => i.handler === PDF_JOB_HANDLER);
      return pdf ? pdfFailed(pdf) : entry('new_pdf_not_ready', 'retry_issue', latest);
    }
    if (latest.handler === PDF_JOB_HANDLER) return pdfFailed(latest);
    if (latest.handler === PAYMENT_LINK_HANDLER) {
      return entry('payment_link_failed', 'retry_issue', latest);
    }
    if (await needsReview(latest)) return entry('pdf_needs_review', 'review_pdf', latest);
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
       AND e.topic = ${PDF_REQUESTED}
       AND (e.payload ->> 'purpose' = 'invoice_email'
            OR (e.payload ->> 'purpose' IS DISTINCT FROM 'reissue_only'
                AND EXISTS (SELECT 1 FROM app.outbox_delivery_failure f
                             WHERE f.tenant_id = e.tenant_id AND f.event_id = e.id
                               AND f.handler = ${PDF_JOB_HANDLER})))
       AND NOT EXISTS (SELECT 1 FROM app.outbox_inbox x
                        WHERE x.tenant_id = e.tenant_id AND x.event_id = e.id
                          AND x.handler = ${PDF_JOB_HANDLER})
     LIMIT 1`.execute(trx);
  return waiting.length > 0
    ? entry('waiting_for_pdf', 'none', null)
    : entry('retrying', 'none', null);
}
