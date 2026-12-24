/**
 * Reissue requests for a stored invoice PDF (T-0470 security review M-2 and L-1, DL-1695, DL-1696).
 *
 * `documents.invoice_pdf.requested` carries a purpose:
 * - `invoice_email` — the invoice email waits for this PDF (posting, or an email held because its
 *   PDF printed a replaced account). The stored event that follows sends the email.
 * - `reissue_only` — a download or the Salesforce link found the PDF outdated. The PDF job stores
 *   the next version and announces it only when it stored one; the email ignores a stored event
 *   with this purpose, so opening a PDF never emails the customer.
 * A request or stored event without a purpose was queued before T-0470, when every request came from
 * a posting: it is `invoice_email` (`pdfRequestPurposeOf`).
 *
 * `requestInvoiceReissue` queues at most one pending reissue per invoice: it takes a transaction
 * advisory lock for the invoice, and publishes only when no request for the invoice is still waiting
 * for the PDF job (no inbox row for `documents.invoice_pdf`; a request older than
 * `REISSUE_REQUEST_LOST_AFTER_SECONDS` with no recorded failure is taken as lost). `invoiceReissueState` tells the API
 * whether such a request is waiting and since when, or has failed, so a person is told when the PDF
 * cannot be prepared (no renderer configured, or rendering keeps failing).
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import { INVOICE_PDF_REQUESTED } from './invoice-rendition.ts';

type Trx = Transaction<Database>;

/** The name of the PDF job's outbox handler (apps/worker `INVOICE_PDF_HANDLER`). */
export const INVOICE_PDF_JOB_HANDLER = 'documents.invoice_pdf';

/**
 * A request without an inbox row counts as pending (and blocks a new request) only while it is
 * younger than this, or its last recorded failure is younger than this, or an unresolved Sync issue
 * (`open` or `retried`) exists for it. Otherwise it is taken as lost — its job is gone (e.g. a
 * pg-boss table restored without it, or lost between retries) and nothing is left to retry it — and
 * a new request can be queued (T-0470 re-reviews 2 and 3, L-1, DL-1701, DL-1703). Six hours is the
 * outbox's longest retry backoff, so a job that is still retrying has a recent failure. A Sync issue
 * the person ignored no longer blocks. A late run of the lost request is harmless: a reissue-only
 * request never emails, and a request that finds the PDF in force stores nothing.
 */
export const REISSUE_REQUEST_LOST_AFTER_SECONDS = 6 * 60 * 60;

export type PdfRequestPurpose = 'invoice_email' | 'reissue_only';
export const PDF_PURPOSE_INVOICE_EMAIL: PdfRequestPurpose = 'invoice_email';
export const PDF_PURPOSE_REISSUE_ONLY: PdfRequestPurpose = 'reissue_only';

/** The purpose of a request or stored event; absent (queued before T-0470) is `invoice_email`. */
export function pdfRequestPurposeOf(payload: Record<string, unknown>): PdfRequestPurpose {
  return payload['purpose'] === PDF_PURPOSE_REISSUE_ONLY
    ? PDF_PURPOSE_REISSUE_ONLY
    : PDF_PURPOSE_INVOICE_EMAIL;
}

/** Publishes an outbox event in the caller's transaction. */
export interface ReissueOutbox {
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

export interface InvoiceReissueState {
  /** A request for this invoice is waiting for the PDF job. */
  readonly pending: boolean;
  /** When the oldest waiting request was queued, or null. */
  readonly since: Date | null;
  /** Seconds the oldest waiting request has waited, by the database clock; null when none. */
  readonly waitedSeconds: number | null;
  /** A waiting request has a recorded delivery failure (a Sync issue or a retry). */
  readonly failed: boolean;
}

/** Whether a PDF request for the invoice is waiting for the PDF job, since when, and if it failed. */
export async function invoiceReissueState(
  trx: Trx,
  input: { companyId: string; invoiceId: string },
): Promise<InvoiceReissueState> {
  const { rows } = await sql<{ since: Date | null; waited: number | null; failed: boolean }>`
    SELECT min(e.created_at) AS since,
           floor(extract(epoch FROM clock_timestamp() - min(e.created_at)))::int AS waited,
           coalesce(bool_or(EXISTS (
             SELECT 1 FROM app.outbox_delivery_failure f
              WHERE f.tenant_id = e.tenant_id AND f.event_id = e.id
                AND f.handler = ${INVOICE_PDF_JOB_HANDLER})), false) AS failed
      FROM app.outbox_event e
     WHERE e.company_id = ${input.companyId}
       AND e.topic = ${INVOICE_PDF_REQUESTED}
       AND e.aggregate_id = ${input.invoiceId}::uuid
       AND NOT EXISTS (SELECT 1 FROM app.outbox_inbox i
                        WHERE i.tenant_id = e.tenant_id AND i.event_id = e.id
                          AND i.handler = ${INVOICE_PDF_JOB_HANDLER})
       AND (e.created_at > clock_timestamp() - make_interval(secs => ${REISSUE_REQUEST_LOST_AFTER_SECONDS}::int)
            OR EXISTS (SELECT 1 FROM app.outbox_delivery_failure f
                        WHERE f.tenant_id = e.tenant_id AND f.event_id = e.id
                          AND f.handler = ${INVOICE_PDF_JOB_HANDLER}
                          AND f.failed_at > clock_timestamp() - make_interval(secs => ${REISSUE_REQUEST_LOST_AFTER_SECONDS}::int))
            OR EXISTS (SELECT 1 FROM app.sync_issue si
                        WHERE si.tenant_id = e.tenant_id AND si.event_id = e.id
                          AND si.handler = ${INVOICE_PDF_JOB_HANDLER}
                          AND si.status IN ('open', 'retried')))`.execute(trx);
  const r = rows[0];
  const since = r?.since ?? null;
  const waited = r?.waited ?? null;
  return {
    pending: since !== null,
    since,
    waitedSeconds: waited,
    failed: r?.failed === true,
  };
}

/**
 * Queues one reissue-only request for the invoice unless one is already waiting: `requested` or
 * `pending`. Serialised per invoice by a transaction advisory lock, so parallel downloads queue one.
 * The invoice must be visible in the company (RLS); otherwise nothing is queued (`pending` is not
 * returned for an invoice that does not exist: the caller has checked it).
 */
export async function requestInvoiceReissue(
  trx: Trx,
  outbox: ReissueOutbox,
  input: { companyId: string; invoiceId: string },
): Promise<'requested' | 'pending'> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`lf.invoice_pdf_reissue:${input.invoiceId}`}, 0))`.execute(
    trx,
  );
  if ((await invoiceReissueState(trx, input)).pending) return 'pending';
  const inv = await trx
    .selectFrom('app.sales_invoice')
    .select('party_id')
    .where('company_id', '=', input.companyId)
    .where('id', '=', input.invoiceId)
    .executeTakeFirst();
  if (!inv) throw new Error(`invoice ${input.invoiceId} is not in company ${input.companyId}`);
  await outbox.publish(trx, {
    companyId: input.companyId,
    topic: INVOICE_PDF_REQUESTED,
    aggregateType: 'sales_invoice',
    aggregateId: input.invoiceId,
    payload: { partyId: inv.party_id, purpose: PDF_PURPOSE_REISSUE_ONLY },
  });
  return 'requested';
}
