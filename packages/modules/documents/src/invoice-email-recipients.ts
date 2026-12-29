/**
 * A held invoice email whose recipients changed after a person's PDF review, and the confirmation
 * of the new recipients (T-0508 security review 1 L-3, L-4, DL-1835).
 *
 * The email handler sends a reviewed email only to the recipients the review approved; when they
 * changed it fails with RECIPIENT_CHANGED (permanent, a Sync issue naming them masked), and so does
 * an event without approved recipients after a reissue review (security review 2 M-2, DL-1843).
 * A NO_RECIPIENT failure after a reissue review is shown too: with no contact the page says to add
 * one, and once one exists it asks for the confirmation without a retry of the issue (L-c). A retry of
 * that issue only checks again. A person with the PDF review permission (and its step-up) sees the
 * held email and its new recipients in full on the invoice's PDF page and confirms them there. The
 * page offers this while the latest failure of the invoice email is RECIPIENT_CHANGED and its issue
 * is open or ignored (an ignored issue does not hide it), the email was not sent, and no
 * confirmation was published since.
 *
 * The confirmation publishes the stored-PDF event again with the confirmed recipients digest
 * (`invoiceEmailPayload`), so every later step, the payment link included, checks against what the
 * person confirmed; a further change asks again. Serialised with the email by its per-invoice lock.
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import { invoiceEmailRecipients } from './invoice-amounts.ts';
import { invoiceEmailPayload, invoiceEmailRouteOf } from './invoice-email-route.ts';
import type { ReissueOutbox } from './invoice-reissue.ts';
import { RenditionReviewRefused } from './invoice-rendition-review.ts';
import { INVOICE_PDF_STORED } from './invoice-rendition.ts';

type Trx = Transaction<Database>;

const INVOICE_EMAIL_HANDLER = 'email.invoice_posted';
const RECIPIENT_CHANGED = 'RECIPIENT_CHANGED';
const NO_RECIPIENT = 'NO_RECIPIENT';

/** What the PDF page shows of a held email whose recipients changed (see the file comment). */
export interface HeldRecipientChange {
  readonly issueId: string;
  readonly issueStatus: 'open' | 'ignored';
  readonly failedAt: Date;
  /** Whom it would go to now, in full: shown only with the PDF review permission (L-2). */
  readonly to: readonly string[];
  readonly cc: readonly string[];
  /** The digest of those recipients; null when the customer has no Billing To contact now. */
  readonly recipientsDigest: string | null;
  /** The first 16 characters of the digest, as the Sync issue names them ("check …"). */
  readonly reference: string | null;
}

interface LatestFailure {
  issue_id: string;
  status: string;
  error_code: string | null;
  last_failed_at: Date;
  event_id: string;
  aggregate_type: string;
  payload: Record<string, unknown>;
}

/** The latest Sync issue of the invoice email, when it is a held recipient change. */
async function latestRecipientChange(
  trx: Trx,
  companyId: string,
  invoiceId: string,
): Promise<LatestFailure | null> {
  const { rows } = await sql<LatestFailure>`
    SELECT si.id::text AS issue_id, si.status, si.error_code, si.last_failed_at,
           e.id::text AS event_id, e.aggregate_type, e.payload
      FROM app.sync_issue si
      JOIN app.outbox_event e ON e.tenant_id = si.tenant_id AND e.id = si.event_id
     WHERE e.company_id = ${companyId} AND e.aggregate_id = ${invoiceId}::uuid
       AND si.handler = ${INVOICE_EMAIL_HANDLER}
       AND NOT EXISTS (SELECT 1 FROM app.email_delivery d
                        WHERE d.company_id = ${companyId}
                          AND d.dedupe_key = ${`invoice:${invoiceId}`})
     ORDER BY si.last_failed_at DESC, si.id DESC
     LIMIT 1`.execute(trx);
  const r = rows[0];
  if (!r || (r.status !== 'open' && r.status !== 'ignored')) return null;
  if (r.error_code !== RECIPIENT_CHANGED) {
    // NO_RECIPIENT after a reissue review: the email waits for a contact and then for a person
    // to confirm it; the page offers it as soon as a contact exists, without a retry (L-c).
    if (r.error_code !== NO_RECIPIENT) return null;
    const reviewed = await trx
      .selectFrom('app.document_rendition_review')
      .select('id')
      .where('company_id', '=', companyId)
      .where('document_id', '=', invoiceId)
      .where('outcome', '=', 'reissue')
      .executeTakeFirst();
    if (!reviewed) return null;
  }
  // A confirmation published after this failure handles it; its own failure is a later issue.
  const { rows: confirmed } = await sql<{ n: number }>`
    SELECT 1 AS n FROM app.outbox_event
     WHERE company_id = ${companyId} AND aggregate_id = ${invoiceId}::uuid
       AND topic = ${INVOICE_PDF_STORED} AND payload ? 'confirmationKey'
       AND created_at >= ${r.last_failed_at}
     LIMIT 1`.execute(trx);
  return confirmed.length > 0 ? null : r;
}

async function partyOfInvoice(trx: Trx, companyId: string, invoiceId: string): Promise<string> {
  const inv = await trx
    .selectFrom('app.sales_invoice')
    .select('party_id')
    .where('company_id', '=', companyId)
    .where('id', '=', invoiceId)
    .executeTakeFirstOrThrow();
  return inv.party_id;
}

/**
 * Whether the invoice email waits for a person to confirm its changed recipients (no addresses):
 * the PDF versions list says so, so the invoice page can show where to confirm (L-3).
 */
export async function invoiceEmailWaitsForRecipients(
  trx: Trx,
  companyId: string,
  invoiceId: string,
): Promise<boolean> {
  return (await latestRecipientChange(trx, companyId, invoiceId)) !== null;
}

/** The held recipient change of an invoice's email, or null (see the file comment). */
export async function heldRecipientChange(
  trx: Trx,
  companyId: string,
  invoiceId: string,
): Promise<HeldRecipientChange | null> {
  const f = await latestRecipientChange(trx, companyId, invoiceId);
  if (!f) return null;
  const r = await invoiceEmailRecipients(
    trx,
    companyId,
    await partyOfInvoice(trx, companyId, invoiceId),
    { full: true },
  );
  return {
    issueId: f.issue_id,
    issueStatus: f.status === 'ignored' ? 'ignored' : 'open',
    failedAt: f.last_failed_at,
    to: r.to,
    cc: r.cc,
    recipientsDigest: r.digest,
    reference: r.digest?.slice(0, 16) ?? null,
  };
}

export interface ConfirmHeldEmailRecipientsInput {
  readonly companyId: string;
  readonly invoiceId: string;
  /** The person confirming (PDF review permission and step-up, checked by the caller). */
  readonly confirmedBy: string;
  /** The digest of the recipients the page showed (`HeldRecipientChange.recipientsDigest`). */
  readonly recipientsDigest: string;
  readonly idempotencyKey: string;
}

/**
 * Confirms the recipients the PDF page showed and sends the held email to them (see the file
 * comment). The same Idempotency-Key replays (`created: false`) and queues nothing.
 */
export async function confirmHeldEmailRecipients(
  trx: Trx,
  outbox: ReissueOutbox,
  input: ConfirmHeldEmailRecipientsInput,
): Promise<{ created: boolean; recipientsSha256: string; issueId: string | null }> {
  const replay = async () => {
    const { rows } = await sql<{ aggregate_id: string; payload: Record<string, unknown> }>`
      SELECT aggregate_id::text, payload FROM app.outbox_event
       WHERE company_id = ${input.companyId} AND topic = ${INVOICE_PDF_STORED}
         AND payload ->> 'confirmationKey' = ${input.idempotencyKey}
       LIMIT 1`.execute(trx);
    return rows[0] ?? null;
  };
  const replayed = (prior: { aggregate_id: string; payload: Record<string, unknown> }) => {
    if (prior.aggregate_id !== input.invoiceId) {
      throw new RenditionReviewRefused(
        'KEY_REUSED',
        'this Idempotency-Key was used for the confirmation of another invoice',
      );
    }
    return {
      created: false,
      recipientsSha256: String(prior.payload['recipientsSha256']),
      issueId: null,
    };
  };
  const before = await replay();
  if (before) return replayed(before);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`lf.invoice_email:${input.invoiceId}`}, 0))`.execute(
    trx,
  );
  const after = await replay();
  if (after) return replayed(after);
  const failure = await latestRecipientChange(trx, input.companyId, input.invoiceId);
  if (!failure) {
    throw new RenditionReviewRefused(
      'NOT_HELD',
      'the invoice email of this invoice is not waiting for its recipients to be confirmed',
    );
  }
  const now = await heldRecipientChange(trx, input.companyId, input.invoiceId);
  if (!now?.recipientsDigest) {
    throw new RenditionReviewRefused(
      'NO_RECIPIENT',
      'the customer has no Billing To contact now; add one, then confirm whom the email goes to',
    );
  }
  if (now.recipientsDigest !== input.recipientsDigest) {
    throw new RenditionReviewRefused(
      'RECIPIENT_CHANGED',
      'the held invoice email would now go to other recipients than the page showed; reload the page and check who it goes to',
    );
  }
  const route = invoiceEmailRouteOf(failure.payload);
  if (!route) throw new Error(`event ${failure.event_id} names no customer`);
  await outbox.publish(trx, {
    companyId: input.companyId,
    topic: INVOICE_PDF_STORED,
    aggregateType: failure.aggregate_type,
    aggregateId: input.invoiceId,
    payload: invoiceEmailPayload(
      { ...route, recipientsSha256: now.recipientsDigest },
      { confirmationKey: input.idempotencyKey },
    ),
  });
  if (failure.status === 'open') {
    await sql`
      UPDATE app.sync_issue
         SET status = 'ignored',
             note = ${`Recipients confirmed on the invoice's PDF page (check ${now.reference ?? ''})`},
             status_changed_by = ${input.confirmedBy}::uuid
       WHERE id = ${failure.issue_id}::uuid AND status = 'open'`.execute(trx);
  }
  return { created: true, recipientsSha256: now.recipientsDigest, issueId: failure.issue_id };
}
