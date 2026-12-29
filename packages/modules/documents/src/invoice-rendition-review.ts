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
 *   still owed. Re-review 1 (DL-1760, DL-1761): a held email goes out once whatever is owed (nothing
 *   owed: it says so and gives no way to pay, K-1, L-5); with no Billing To contact the page says
 *   so and promises nothing (L-10); the decision carries the promise and is refused when it changed
 *   (L-6); every earlier review is listed with its reviewer and reason (L-9); a request that failed
 *   because a detail changed (REVIEW_OUTDATED) does not keep the invoice pending once the detail is
 *   changed back (L-8).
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
 *
 * T-0508 (security re-review 2 of T-0487, DL-1801):
 * - R-1: a `reissue` is pending only while its PDF request can still run. A failure of that request
 *   whose Sync issue was ignored or resolved (any error code), or an open REVIEW_OUTDATED one (L-8),
 *   ends it: a new decision is allowed. An open failure of another kind stays pending (a retry would
 *   run it) and the view names the issue (`pendingIssueId`) so the page can offer the retry.
 * - R-3: the decision is bound to whom the held email goes. The view gives the digest of the
 *   recipients it shows; a `reissue` that would send the held email must carry it and is
 *   refused when the recipients changed (RECIPIENT_CHANGED). The digest goes with the PDF request
 *   and its stored event, and the email handler sends only to recipients with that digest; if they
 *   changed before the send it asks again (a Sync issue naming the new masked recipients). Security
 *   review 1 (DL-1835): every event on the way to the send carries it (`invoice-email-route.ts`);
 *   the recipients shown here are in full (the viewer may send there); a person confirms changed
 *   recipients on the PDF page with this permission (`invoice-email-recipients.ts`), not by a
 *   retry of the issue.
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
  invoiceAmountOwed,
  invoiceEmailRecipients,
  type InvoiceAmounts,
} from './invoice-amounts.ts';
import { invoiceEmailPayload, NO_RECIPIENTS_DIGEST } from './invoice-email-route.ts';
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
  | 'PENDING'
  /**
   * Confirming recipients (`confirmHeldEmailRecipients`): no held invoice email of this invoice
   * waits for its changed recipients to be confirmed (T-0508 security review 1 L-3).
   */
  | 'NOT_HELD'
  /** Confirming recipients: the customer has no Billing To contact now. */
  | 'NO_RECIPIENT'
  /** What happens to the email differs from what the page promised (re-review 1 L-6). */
  | 'EMAIL_CHANGED'
  /** The held email would go to other recipients than the page showed (T-0508 R-3). */
  | 'RECIPIENT_CHANGED';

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
  /** The reviewer's display name (re-review 1 L-9). */
  readonly reviewerName: string;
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
   * What a `reissue` decision does about the email: `held` sends it once (to the
   * recipients), whatever is owed: when nothing is, it says so and gives no way to pay (re-review 1
   * K-1, DL-1760); `no_recipient` sends none until the customer has a Billing To contact (L-10);
   * `not_held` sends none (already sent, or the invoice was never emailed by LedgerForce).
   */
  readonly email: {
    readonly sends: boolean;
    readonly reason: 'held' | 'not_held' | 'no_recipient';
    readonly to: readonly string[];
    readonly cc: readonly string[];
    /**
     * SHA-256 of the unmasked recipients shown (`invoiceRecipientsDigest`); null when no email is
     * sent. A `reissue` that sends must carry it (T-0508 R-3).
     */
    readonly recipientsDigest: string | null;
  };
  readonly amounts: InvoiceAmounts;
  /** A `reissue` decision is being carried out: no other decision now. */
  readonly pending: boolean;
  /**
   * While pending: the open Sync issue of the decision's PDF request that a person must retry for
   * it to run again (T-0508 R-1); null when the request is waiting to run or none failed.
   */
  readonly pendingIssueId: string | null;
  /** The viewer recorded a mismatch for this PDF. */
  readonly mismatchByViewer: boolean;
  /** The viewer may record `reissue` now (not pending, no mismatch of theirs). */
  readonly reissueAllowed: boolean;
  readonly latestReview: RenditionReview | null;
  /** Every review of this PDF, newest first, with who decided and why (re-review 1 L-9). */
  readonly reviews: readonly RenditionReview[];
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
  reviewer_name: string;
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
  reviewerName: r.reviewer_name,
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

/** Every review of a stored version, newest first, with the reviewer's name. */
async function reviewsOf(
  trx: Trx,
  companyId: string,
  renditionId: string,
): Promise<RenditionReview[]> {
  const rows = await trx
    .selectFrom('app.document_rendition_review as r')
    .innerJoin('app.app_user as u', (j) =>
      j.onRef('u.tenant_id', '=', 'r.tenant_id').onRef('u.id', '=', 'r.reviewed_by'),
    )
    .select(REVIEW_COLUMNS.map((c) => `r.${c}` as const))
    .select('u.display_name as reviewer_name')
    .where('r.company_id', '=', companyId)
    .where('r.rendition_id', '=', renditionId)
    .orderBy('r.reviewed_at', 'desc')
    .orderBy('r.id', 'desc')
    .execute();
  return rows.map(reviewOf);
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
  const reviews = await reviewsOf(trx, input.companyId, rendition.id);
  const latestReview = reviews[0] ?? null;
  const { pending, issueId: pendingIssueId } = await pendingState(
    trx,
    input.companyId,
    latestReview,
    digest,
  );
  const mismatchByViewer = input.viewerId
    ? await mismatchRecordedBy(trx, input.companyId, rendition.id, input.viewerId)
    : false;
  const promise = await emailPromise(trx, input.companyId, input.invoiceId, emailHeld);
  return {
    renditionId: rendition.id,
    version: rendition.version,
    fileName: rendition.fileName,
    storedAt: rendition.createdAt,
    digest,
    document,
    remittance: await remittanceShown(trx, input.companyId, doc),
    emailHeld,
    email: promise,
    amounts,
    pending,
    pendingIssueId,
    mismatchByViewer,
    reissueAllowed: !pending && !mismatchByViewer,
    latestReview,
    reviews,
  };
}

/**
 * What a `reissue` decision does about the email (see InvoiceReviewView.email). The decision must
 * carry the same `sends` the page showed (re-review 1 L-6).
 */
async function emailPromise(
  trx: Trx,
  companyId: string,
  invoiceId: string,
  held: boolean,
): Promise<InvoiceReviewView['email']> {
  if (!held) return { sends: false, reason: 'not_held', to: [], cc: [], recipientsDigest: null };
  // In full: only a person with the review permission sees this (security review 1 L-2).
  const r = await invoiceEmailRecipients(trx, companyId, await partyOf(trx, companyId, invoiceId), {
    full: true,
  });
  if (r.to.length === 0 || r.digest === null)
    return { sends: false, reason: 'no_recipient', to: [], cc: [], recipientsDigest: null };
  return { sends: true, reason: 'held', to: r.to, cc: r.cc, recipientsDigest: r.digest };
}

/**
 * Whether a `reissue` review's PDF request can still run (see the file comment, R-1): its digest is
 * still today's, and its request has no Sync issue that ends it — ignored or resolved (any error
 * code; a person gave it up, T-0508 R-1), or open with REVIEW_OUTDATED (a detail changed and was
 * changed back after the failure; re-review 1 L-8). A new decision then replaces it. An open issue
 * of another kind keeps it pending (a retry runs the request) and is returned for the page.
 */
async function pendingState(
  trx: Trx,
  companyId: string,
  latest: RenditionReview | null,
  digest: string,
): Promise<{ pending: boolean; issueId: string | null }> {
  if (latest?.outcome !== 'reissue' || latest.snapshotSha256 !== digest)
    return { pending: false, issueId: null };
  const { rows } = await sql<{ id: string; status: string; error_code: string | null }>`
    SELECT si.id::text, si.status, si.error_code FROM app.sync_issue si
      JOIN app.outbox_event e ON e.tenant_id = si.tenant_id AND e.id = si.event_id
     WHERE e.company_id = ${companyId} AND e.topic = ${INVOICE_PDF_REQUESTED}
       AND e.payload ->> 'reviewId' = ${latest.id}
       AND si.handler = ${INVOICE_PDF_JOB_HANDLER}
     ORDER BY si.id`.execute(trx);
  const ended = rows.some(
    (r) =>
      r.status === 'ignored' ||
      r.status === 'resolved' ||
      (r.status === 'open' && r.error_code === 'REVIEW_OUTDATED'),
  );
  if (ended) return { pending: false, issueId: null };
  return { pending: true, issueId: rows.find((r) => r.status === 'open')?.id ?? null };
}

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
  /**
   * Whether the page said the held email would be sent (`email.sends` of the view; re-review 1
   * L-6). When given and no longer true, the decision is refused (EMAIL_CHANGED).
   */
  emailPromised?: boolean;
  /**
   * The recipients digest the page showed (`email.recipientsDigest`; T-0508 R-3). When the held
   * email would be sent and `emailPromised` is given, it must equal today's (RECIPIENT_CHANGED).
   */
  emailRecipientsDigest?: string | null;
}

/**
 * The invoice's open Sync issues caused by the review being needed (PDF job and invoice email), and
 * PDF requests of an earlier review that failed because a detail changed (REVIEW_OUTDATED, L-8):
 * a new `reissue` decision replaces them.
 */
async function openReviewIssues(trx: Trx, companyId: string, invoiceId: string): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    SELECT si.id FROM app.sync_issue si
      JOIN app.outbox_event e ON e.tenant_id = si.tenant_id AND e.id = si.event_id
     WHERE e.company_id = ${companyId} AND e.aggregate_id = ${invoiceId}::uuid
       AND si.status = 'open'
       AND ((si.handler = ${INVOICE_PDF_JOB_HANDLER} AND e.topic = ${INVOICE_PDF_REQUESTED})
            OR (si.handler = ${INVOICE_EMAIL_HANDLER} AND e.topic = ${INVOICE_PDF_STORED}))
       AND (si.error_code IN ('REISSUE_NEEDS_REVIEW', 'REVIEW_OUTDATED')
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
): Promise<{
  review: RenditionReview;
  created: boolean;
  requested: PdfRequestPurpose | null;
  /** The recipients digest the decision approved for the held email (audit), or null. */
  recipientsSha256?: string | null;
}> {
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
    const replayed = (await reviewsOf(trx, input.companyId, prior.rendition_id)).find(
      (r) => r.id === prior.id,
    );
    if (!replayed) throw new Error(`review ${prior.id} not readable`);
    return { review: replayed, created: false, requested: null };
  }
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`lf.invoice_pdf_reissue:${input.invoiceId}`}, 0))`.execute(
    trx,
  );
  const rendition = await versionNeedingReview(trx, input.companyId, input.invoiceId, true);
  const latest = (await reviewsOf(trx, input.companyId, rendition.id))[0] ?? null;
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
  if ((await pendingState(trx, input.companyId, latest, digest)).pending) {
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
  const now = await emailPromise(trx, input.companyId, input.invoiceId, held);
  if (input.emailPromised !== undefined && input.outcome === 'reissue') {
    if (now.sends !== input.emailPromised) {
      throw new RenditionReviewRefused(
        'EMAIL_CHANGED',
        now.sends
          ? 'the page said no email would be sent, but the held invoice email would be sent now; reload the page and check again'
          : 'the page said the held invoice email would be sent, but it would not be sent now (' +
              (now.reason === 'no_recipient'
                ? 'the customer has no Billing To contact'
                : 'it is no longer waiting for this check') +
              '); reload the page and check again',
      );
    }
    if (now.sends && input.emailRecipientsDigest !== now.recipientsDigest) {
      throw new RenditionReviewRefused(
        'RECIPIENT_CHANGED',
        'the held invoice email would now go to other recipients than the page showed; reload the page and check who it goes to',
      );
    }
  }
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
  const review = (await reviewsOf(trx, input.companyId, rendition.id)).find(
    (r) => r.id === inserted.id,
  );
  if (!review) throw new Error(`review ${inserted.id} not readable after insert`);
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
  // The held email goes out once whatever is owed: when nothing is, it says so and gives no way to
  // pay (re-review 1 K-1, L-5, DL-1760; supersedes DL-1736's "nothing owed, no email").
  const purpose = held ? PDF_PURPOSE_INVOICE_EMAIL : PDF_PURPOSE_REISSUE_ONLY;
  // T-0508 R-3: whom the person saw it going to; the email handler checks it at the send. No
  // Billing To contact now: the digest of no recipients, so a contact added later is asked about
  // (security review 1 M-1 route c, DL-1835).
  const recipientsSha256 = held ? (now.recipientsDigest ?? NO_RECIPIENTS_DIGEST) : null;
  await outbox.publish(trx, {
    companyId: input.companyId,
    topic: INVOICE_PDF_REQUESTED,
    aggregateType: 'sales_invoice',
    aggregateId: input.invoiceId,
    payload: invoiceEmailPayload({ partyId, purpose, reviewId: review.id, recipientsSha256 }),
  });
  return { review, created: true, requested: purpose, recipientsSha256 };
}
