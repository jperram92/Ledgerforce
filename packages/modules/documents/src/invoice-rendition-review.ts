/**
 * Earlier invoice PDF versions and a person's review of a legacy PDF (T-0487, RQ-0258,
 * DL-1711..DL-1714, migration 0119, ADR-0136 amendment 7, ADR-0143 amendment 4).
 *
 * - `listInvoiceRenditionVersions`: every stored version of an invoice's PDF, newest first, with
 *   what a person needs to know — when, why, whether it is in force, and what bank details it
 *   printed as a status (never the account id or number).
 * - `findInvoiceRenditionVersion`: one version's bytes, for the marked download of an earlier
 *   version. No email path calls it: the email attaches the current version only.
 * - `invoiceReviewView`: for a current version stored before 0118 that needs review, today's
 *   document (seller, buyer, dates, lines, totals; no bank details), the bank account a new PDF
 *   would print (masked), and the digest of today's snapshot the person's decision is bound to.
 * - `recordRenditionReview`: records the decision (`reissue` or `mismatch`), closes the invoice's
 *   open Sync issues caused by the review being needed, and for `reissue` queues one PDF request:
 *   purpose `invoice_email` when the invoice email is held (it is then sent once, with the new PDF),
 *   else `reissue_only`. A `mismatch` prints and sends nothing.
 *
 * Security review 1 (DL-1736..DL-1738):
 * - The view says, before the decision, whether an email will go out, to whom (masked) and what is
 *   still owed. Nothing owed (paid or credited in full): the PDF is issued again, no email is sent.
 *   The stored invoice email decides again at send time (packages/modules/email).
 * - After a person records `mismatch`, the same person cannot record `reissue` for that version,
 *   whatever today's details are ("same details" = the same stored PDF, which never changes; so a
 *   change and change back cannot bypass it). Another person with the permission can. The 0119
 *   trigger enforces the same.
 * - No second review while a `reissue` is pending (its request will render with today's digest);
 *   decisions are serialised per invoice with the reissue lock.
 * - A `mismatch` keeps the invoice's Sync issues open, so the invoice stays visible as needing action
 *   (and its email held, so no reminder) until it is credited or another person issues it again; the
 *   invoice page says what to do. A `reissue` resolves them (status ignored, note naming it).
 * - Failures recorded before the error code existed (T-0470 alone) count by their message.
 */
import { invoiceEmailHeld } from '@ledgerforce/ar';
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import {
  DocumentError,
  invoiceDocumentSnapshot,
  loadInvoiceDocumentForRendition,
} from './invoice-document.ts';
import type { InvoiceDocument } from './invoice-html.ts';
import {
  INVOICE_PDF_JOB_HANDLER,
  PDF_PURPOSE_INVOICE_EMAIL,
  PDF_PURPOSE_REISSUE_ONLY,
  type PdfRequestPurpose,
  type ReissueOutbox,
} from './invoice-reissue.ts';
import {
  amountIsOwed,
  invoiceAmountOwed,
  invoiceEmailRecipients,
  type InvoiceAmounts,
} from './invoice-amounts.ts';
import {
  checkInvoiceRendition,
  CUSTOMER_INVOICE,
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  snapshotDigest,
  type ReissueReason,
} from './invoice-rendition.ts';

type Trx = Transaction<Database>;

/** The invoice email's handler (packages/modules/email `email.invoice_posted`). */
const INVOICE_EMAIL_HANDLER = 'email.invoice_posted';

/**
 * A REISSUE_NEEDS_REVIEW failure, also one recorded before failures carried an error code (T-0470
 * alone; security review I-4): both messages of that error contain this phrase. Kept in step with
 * invoice-rendition.ts (PDF job) and packages/modules/email invoice-email.ts.
 */
export const NEEDS_REVIEW_MESSAGE_PHRASE = 'stored before LedgerForce recorded what';

/** Whether a version is the one in force, an earlier one, or the current one that is blocked. */
export type RenditionVersionState =
  /** The current version, handed out by every exit. */
  | 'current'
  /** An earlier version: never handed out; downloaded only marked as replaced. */
  | 'replaced'
  /** The current version, stored before 0118 and possibly printing a replaced account. */
  | 'needs_review'
  /** The current version, printing an account no longer in force; a reissue is on its way. */
  | 'outdated';

/** What bank details a version printed, as a status. */
export type PrintedBankDetails = 'none' | 'in_force' | 'replaced' | 'not_recorded';

export interface RenditionVersionInfo {
  readonly version: number;
  readonly id: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly createdAt: Date;
  /** Why this version was issued; null for the original. */
  readonly reason: ReissueReason | null;
  readonly state: RenditionVersionState;
  readonly printed: PrintedBankDetails;
}

interface VersionRow {
  id: string;
  version: number;
  file_name: string;
  size_bytes: number;
  created_at: Date;
  reason: ReissueReason | null;
  remittance_printed: string | null;
  remittance_bank_account_id: string | null;
}

async function versionRows(trx: Trx, companyId: string, invoiceId: string): Promise<VersionRow[]> {
  const { rows } = await sql<VersionRow>`
    SELECT id, 1 AS version, file_name, size_bytes, created_at, NULL::text AS reason,
           remittance_printed, remittance_bank_account_id
      FROM app.document_rendition
     WHERE company_id = ${companyId} AND document_type = ${CUSTOMER_INVOICE}
       AND document_id = ${invoiceId}::uuid
    UNION ALL
    SELECT id, version, file_name, size_bytes, created_at, reason,
           remittance_printed, remittance_bank_account_id
      FROM app.document_rendition_reissue
     WHERE company_id = ${companyId} AND document_type = ${CUSTOMER_INVOICE}
       AND document_id = ${invoiceId}::uuid
     ORDER BY version DESC`.execute(trx);
  return rows;
}

async function designatedAccount(trx: Trx, companyId: string): Promise<string | null> {
  const { rows } = await sql<{ id: string }>`
    SELECT b.id FROM app.ar_settings s
      JOIN app.bank_account b
        ON b.tenant_id = s.tenant_id AND b.company_id = s.company_id
       AND b.id = s.remittance_bank_account_id
     WHERE s.company_id = ${companyId} AND b.status = 'active'`.execute(trx);
  return rows[0]?.id ?? null;
}

/** Every stored version of an invoice's PDF, newest first; empty when none is stored. */
export async function listInvoiceRenditionVersions(
  trx: Trx,
  companyId: string,
  invoiceId: string,
): Promise<RenditionVersionInfo[]> {
  const rows = await versionRows(trx, companyId, invoiceId);
  if (rows.length === 0) return [];
  const check = await checkInvoiceRendition(trx, companyId, invoiceId);
  const designated = await designatedAccount(trx, companyId);
  const top = rows[0]?.version;
  return rows.map((r) => {
    const state: RenditionVersionState =
      r.version !== top
        ? 'replaced'
        : check.status === 'outdated'
          ? check.reason === 'remittance_unknown'
            ? 'needs_review'
            : 'outdated'
          : 'current';
    const printed: PrintedBankDetails =
      r.remittance_printed === 'none'
        ? 'none'
        : r.remittance_printed === 'account'
          ? r.remittance_bank_account_id === designated
            ? 'in_force'
            : 'replaced'
          : 'not_recorded';
    return {
      version: r.version,
      id: r.id,
      fileName: r.file_name,
      sizeBytes: r.size_bytes,
      createdAt: r.created_at,
      reason: r.reason,
      state,
      printed,
    };
  });
}

/** One stored version with its bytes, or null when the invoice has no such version. */
export async function findInvoiceRenditionVersion(
  trx: Trx,
  companyId: string,
  invoiceId: string,
  version: number,
): Promise<(RenditionVersionInfo & { content: Buffer; sha256: string }) | null> {
  const info = (await listInvoiceRenditionVersions(trx, companyId, invoiceId)).find(
    (v) => v.version === version,
  );
  if (!info) return null;
  const table = version === 1 ? 'app.document_rendition' : 'app.document_rendition_reissue';
  const r = await trx
    .selectFrom(table)
    .select(['content', 'sha256'])
    .where('id', '=', info.id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  return r ? { ...info, content: r.content, sha256: r.sha256 } : null;
}

export type RenditionReviewRefusal =
  /** No posted invoice with a stored PDF in this company. */
  | 'NOT_FOUND'
  /** The current PDF does not need a review (it is in force, or is reissued from its snapshot). */
  | 'NOT_NEEDED'
  /** Today's details differ from what the person saw (digest). */
  | 'DETAILS_CHANGED'
  /** `reissue` without all three confirmations. */
  | 'NOT_CONFIRMED'
  /** A reason of 10 to 500 characters is required. */
  | 'INVALID_REASON'
  /** The Idempotency-Key was used for a review of another invoice. */
  | 'KEY_REUSED'
  /** This person recorded a mismatch for this PDF; another person must decide to issue it again. */
  | 'NEEDS_ANOTHER_PERSON'
  /** A decision to issue it again is being carried out. */
  | 'PENDING';

export class RenditionReviewRefused extends Error {
  readonly reason: RenditionReviewRefusal;
  constructor(reason: RenditionReviewRefusal, message: string) {
    super(message);
    this.name = 'RenditionReviewRefused';
    this.reason = reason;
  }
}

export interface RenditionReview {
  readonly id: string;
  readonly renditionId: string;
  readonly outcome: 'reissue' | 'mismatch';
  readonly sellerMatches: boolean;
  readonly buyerMatches: boolean;
  readonly linesMatch: boolean;
  readonly reason: string;
  readonly snapshotSha256: string;
  readonly syncIssueIds: readonly string[];
  readonly reviewedBy: string;
  readonly reviewedAt: Date;
}

/** Today's document of a review: what a new PDF would print, without bank details. */
export type ReviewDocument = Omit<InvoiceDocument, 'bankTransfer' | 'paymentLink' | 'branding'>;

export interface InvoiceReviewView {
  /** The version under review (the original, stored before 0118). */
  readonly renditionId: string;
  readonly version: number;
  readonly fileName: string;
  readonly storedAt: Date;
  /** SHA-256 of today's snapshot; the decision must carry it. */
  readonly digest: string;
  readonly document: ReviewDocument;
  /** The bank account a new PDF would print, masked; null when it would print none. */
  readonly remittance: { name: string; bsb: string; last3: string } | null;
  /** The invoice email is held and would be sent once after a `reissue` decision. */
  readonly emailHeld: boolean;
  /**
   * What a `reissue` decision does about the email: `held` sends it once (to the masked
   * recipients), `nothing_owed` sends none (paid or credited), `not_held` sends none (already sent,
   * or the invoice was never emailed by LedgerForce).
   */
  readonly email: {
    readonly sends: boolean;
    readonly reason: 'held' | 'not_held' | 'nothing_owed';
    readonly to: readonly string[];
    readonly cc: readonly string[];
  };
  readonly amounts: InvoiceAmounts;
  /** A `reissue` decision is being carried out: no other decision now. */
  readonly pending: boolean;
  /** The viewer recorded a mismatch for this PDF. */
  readonly mismatchByViewer: boolean;
  /** The viewer may record `reissue` now (not pending, no mismatch of theirs). */
  readonly reissueAllowed: boolean;
  readonly latestReview: RenditionReview | null;
}

const reviewOf = (r: {
  id: string;
  rendition_id: string;
  outcome: 'reissue' | 'mismatch';
  seller_matches: boolean;
  buyer_matches: boolean;
  lines_match: boolean;
  reason: string;
  snapshot_sha256: string;
  sync_issue_ids: string[];
  reviewed_by: string;
  reviewed_at: Date;
}): RenditionReview => ({
  id: r.id,
  renditionId: r.rendition_id,
  outcome: r.outcome,
  sellerMatches: r.seller_matches,
  buyerMatches: r.buyer_matches,
  linesMatch: r.lines_match,
  reason: r.reason,
  snapshotSha256: r.snapshot_sha256,
  syncIssueIds: r.sync_issue_ids,
  reviewedBy: r.reviewed_by,
  reviewedAt: r.reviewed_at,
});

const REVIEW_COLUMNS = [
  'id',
  'rendition_id',
  'outcome',
  'seller_matches',
  'buyer_matches',
  'lines_match',
  'reason',
  'snapshot_sha256',
  'sync_issue_ids',
  'reviewed_by',
  'reviewed_at',
] as const;

async function latestReviewOf(
  trx: Trx,
  companyId: string,
  renditionId: string,
): Promise<RenditionReview | null> {
  const r = await trx
    .selectFrom('app.document_rendition_review')
    .select(REVIEW_COLUMNS)
    .where('company_id', '=', companyId)
    .where('rendition_id', '=', renditionId)
    .orderBy('reviewed_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  return r ? reviewOf(r) : null;
}

/** The current version when it needs a review, else a refusal. */
async function versionNeedingReview(trx: Trx, companyId: string, invoiceId: string, lock: boolean) {
  const check = await checkInvoiceRendition(trx, companyId, invoiceId, { lock });
  if (check.status === 'missing') {
    throw new RenditionReviewRefused('NOT_FOUND', `invoice ${invoiceId} has no stored PDF`);
  }
  if (
    check.status !== 'outdated' ||
    check.reason !== 'remittance_unknown' ||
    check.rendition.snapshot !== null
  ) {
    throw new RenditionReviewRefused(
      'NOT_NEEDED',
      'the PDF of this invoice does not need a review: it is in force, or LedgerForce reissues it by itself',
    );
  }
  return check.rendition;
}

/** Today's document and its digest (no KMS: bank details are not part of the snapshot). */
async function todaysDocument(trx: Trx, companyId: string, invoiceId: string) {
  let loaded;
  try {
    loaded = await loadInvoiceDocumentForRendition(trx, companyId, invoiceId, { kms: null });
  } catch (e) {
    if (e instanceof DocumentError) throw new RenditionReviewRefused('NOT_FOUND', e.message);
    throw e;
  }
  const { doc } = loaded;
  return { doc, digest: snapshotDigest(invoiceDocumentSnapshot(doc)) };
}

/** The designated account a new PDF would print (masked), or null. */
async function remittanceShown(
  trx: Trx,
  companyId: string,
  doc: InvoiceDocument,
): Promise<InvoiceReviewView['remittance']> {
  if (!doc.acceptedPaymentMethods?.includes('bank_transfer')) return null;
  const { rows } = await sql<{ account_name: string; bsb: string; last3: string }>`
    SELECT b.account_name, b.bsb, b.account_number_last3 AS last3
      FROM app.ar_settings s
      JOIN app.bank_account b
        ON b.tenant_id = s.tenant_id AND b.company_id = s.company_id
       AND b.id = s.remittance_bank_account_id
     WHERE s.company_id = ${companyId} AND b.status = 'active' AND b.currency = ${doc.currency}`.execute(
    trx,
  );
  const r = rows[0];
  return r ? { name: r.account_name, bsb: r.bsb, last3: r.last3 } : null;
}

/** What a person compares before deciding (see the file comment). */
export async function invoiceReviewView(
  trx: Trx,
  input: { companyId: string; invoiceId: string; viewerId?: string },
): Promise<InvoiceReviewView> {
  const rendition = await versionNeedingReview(trx, input.companyId, input.invoiceId, false);
  const { doc, digest } = await todaysDocument(trx, input.companyId, input.invoiceId);
  const { bankTransfer: _b, paymentLink: _p, branding: _br, ...document } = doc;
  void _b;
  void _p;
  void _br;
  const emailHeld = await invoiceEmailHeld(trx, input.companyId, input.invoiceId);
  const amounts = await invoiceAmountOwed(trx, input.companyId, input.invoiceId);
  const latestReview = await latestReviewOf(trx, input.companyId, rendition.id);
  const pending = isPending(latestReview, digest);
  const mismatchByViewer = input.viewerId
    ? await mismatchRecordedBy(trx, input.companyId, rendition.id, input.viewerId)
    : false;
  const reason = !emailHeld ? 'not_held' : amountIsOwed(amounts.owed) ? 'held' : 'nothing_owed';
  const recipients =
    reason === 'held'
      ? await invoiceEmailRecipients(
          trx,
          input.companyId,
          await partyOf(trx, input.companyId, input.invoiceId),
        )
      : { to: [], cc: [] };
  return {
    renditionId: rendition.id,
    version: rendition.version,
    fileName: rendition.fileName,
    storedAt: rendition.createdAt,
    digest,
    document,
    remittance: await remittanceShown(trx, input.companyId, doc),
    emailHeld,
    email: { sends: reason === 'held', reason, to: recipients.to, cc: recipients.cc },
    amounts,
    pending,
    mismatchByViewer,
    reissueAllowed: !pending && !mismatchByViewer,
    latestReview,
  };
}

/** A `reissue` review whose request will render: its digest is still today's. */
const isPending = (latest: RenditionReview | null, digest: string): boolean =>
  latest?.outcome === 'reissue' && latest.snapshotSha256 === digest;

async function mismatchRecordedBy(
  trx: Trx,
  companyId: string,
  renditionId: string,
  userId: string,
): Promise<boolean> {
  const r = await trx
    .selectFrom('app.document_rendition_review')
    .select('id')
    .where('company_id', '=', companyId)
    .where('rendition_id', '=', renditionId)
    .where('outcome', '=', 'mismatch')
    .where('reviewed_by', '=', userId)
    .executeTakeFirst();
  return r !== undefined;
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

export interface RecordRenditionReviewInput {
  companyId: string;
  invoiceId: string;
  outcome: 'reissue' | 'mismatch';
  /** The digest of the view the person decided on. */
  digest: string;
  reason: string;
  sellerMatches: boolean;
  buyerMatches: boolean;
  linesMatch: boolean;
  reviewedBy: string;
  idempotencyKey: string;
}

/** The invoice's open Sync issues caused by the review being needed (PDF job and invoice email). */
async function openReviewIssues(trx: Trx, companyId: string, invoiceId: string): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    SELECT si.id FROM app.sync_issue si
      JOIN app.outbox_event e ON e.tenant_id = si.tenant_id AND e.id = si.event_id
     WHERE e.company_id = ${companyId} AND e.aggregate_id = ${invoiceId}::uuid
       AND si.status = 'open'
       AND ((si.handler = ${INVOICE_PDF_JOB_HANDLER} AND e.topic = ${INVOICE_PDF_REQUESTED})
            OR (si.handler = ${INVOICE_EMAIL_HANDLER} AND e.topic = ${INVOICE_PDF_STORED}))
       AND (si.error_code = 'REISSUE_NEEDS_REVIEW'
            OR (si.error_code IS NULL
                AND strpos(si.error_message, ${NEEDS_REVIEW_MESSAGE_PHRASE}) > 0))
     ORDER BY si.id
     FOR UPDATE OF si`.execute(trx);
  return rows.map((r) => r.id);
}

/**
 * Records a person's decision on a legacy PDF (see the file comment). Serialised per invoice with
 * the reissue lock. The same reviewer and Idempotency-Key replay the stored review (`created:
 * false`) and queue nothing.
 */
export async function recordRenditionReview(
  trx: Trx,
  outbox: ReissueOutbox,
  input: RecordRenditionReviewInput,
): Promise<{ review: RenditionReview; created: boolean; requested: PdfRequestPurpose | null }> {
  const prior = await trx
    .selectFrom('app.document_rendition_review')
    .select([...REVIEW_COLUMNS, 'document_id'])
    .where('company_id', '=', input.companyId)
    .where('reviewed_by', '=', input.reviewedBy)
    .where('idempotency_key', '=', input.idempotencyKey)
    .executeTakeFirst();
  if (prior) {
    if (prior.document_id !== input.invoiceId) {
      throw new RenditionReviewRefused(
        'KEY_REUSED',
        'this Idempotency-Key was used for the review of another invoice',
      );
    }
    return { review: reviewOf(prior), created: false, requested: null };
  }
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`lf.invoice_pdf_reissue:${input.invoiceId}`}, 0))`.execute(
    trx,
  );
  const rendition = await versionNeedingReview(trx, input.companyId, input.invoiceId, true);
  const latest = await latestReviewOf(trx, input.companyId, rendition.id);
  const reason = input.reason.trim();
  if (reason.length < 10 || reason.length > 500) {
    throw new RenditionReviewRefused(
      'INVALID_REASON',
      'say in 10 to 500 characters what you compared and what you found',
    );
  }
  if (
    input.outcome === 'reissue' &&
    !(input.sellerMatches && input.buyerMatches && input.linesMatch)
  ) {
    throw new RenditionReviewRefused(
      'NOT_CONFIRMED',
      'the invoice is issued again only when the seller, the buyer and the lines and amounts all match the PDF',
    );
  }
  const { digest } = await todaysDocument(trx, input.companyId, input.invoiceId);
  if (isPending(latest, digest)) {
    throw new RenditionReviewRefused(
      'PENDING',
      'a decision to issue this invoice again is being carried out; wait for the new PDF',
    );
  }
  if (digest !== input.digest) {
    throw new RenditionReviewRefused(
      'DETAILS_CHANGED',
      'the invoice details changed since the page was loaded; compare them again',
    );
  }
  if (
    input.outcome === 'reissue' &&
    (await mismatchRecordedBy(trx, input.companyId, rendition.id, input.reviewedBy))
  ) {
    throw new RenditionReviewRefused(
      'NEEDS_ANOTHER_PERSON',
      'you recorded that this PDF does not match the invoice today, so another person with the ' +
        'permission must decide to issue it again. To correct the invoice, credit it and raise a new one.',
    );
  }
  const held = await invoiceEmailHeld(trx, input.companyId, input.invoiceId);
  const amounts = await invoiceAmountOwed(trx, input.companyId, input.invoiceId);
  const issues = await openReviewIssues(trx, input.companyId, input.invoiceId);
  const inserted = await trx
    .insertInto('app.document_rendition_review')
    .values({
      company_id: input.companyId,
      document_type: CUSTOMER_INVOICE,
      document_id: input.invoiceId,
      rendition_id: rendition.id,
      outcome: input.outcome,
      seller_matches: input.sellerMatches,
      buyer_matches: input.buyerMatches,
      lines_match: input.linesMatch,
      reason,
      snapshot_sha256: digest,
      sync_issue_ids: issues,
      idempotency_key: input.idempotencyKey,
      reviewed_by: input.reviewedBy,
    })
    .returning(REVIEW_COLUMNS)
    .executeTakeFirstOrThrow();
  const review = reviewOf(inserted);
  if (issues.length > 0 && review.outcome === 'reissue') {
    await sql`
      UPDATE app.sync_issue
         SET status = 'ignored',
             note = ${`Resolved by PDF review ${review.id} (reissue)`},
             status_changed_by = ${input.reviewedBy}::uuid
       WHERE id = ANY(${issues}::uuid[]) AND status = 'open'`.execute(trx);
  }
  // A mismatch leaves the issues open as they are (security review L-2): the invoice stays listed
  // as needing action. An open issue's text cannot change without a status change (0030 trigger);
  // the invoice page shows the mismatch and what to do next.
  if (input.outcome !== 'reissue') return { review, created: true, requested: null };
  const partyId = await partyOf(trx, input.companyId, input.invoiceId);
  // Nothing owed (paid or credited): the PDF is issued again, the email is not sent (DL-1736).
  const purpose =
    held && amountIsOwed(amounts.owed) ? PDF_PURPOSE_INVOICE_EMAIL : PDF_PURPOSE_REISSUE_ONLY;
  await outbox.publish(trx, {
    companyId: input.companyId,
    topic: INVOICE_PDF_REQUESTED,
    aggregateType: 'sales_invoice',
    aggregateId: input.invoiceId,
    payload: { partyId, purpose, reviewId: review.id },
  });
  return { review, created: true, requested: purpose };
}
