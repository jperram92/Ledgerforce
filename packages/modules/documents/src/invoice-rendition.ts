/**
 * Stored renditions of issued documents (T-0119, ADR-0136, RQ-0234): the PDF of a posted invoice,
 * rendered once and kept in app.document_rendition for email (T-0042) and the Salesforce PDF link.
 *
 * - `renderCheckedPdf` runs the renderer and accepts only a PDF of at most 10 MB. Renderer errors
 *   (Chromium crash, timeout) pass through unchanged, so the outbox retries them; output that is not
 *   a usable PDF is a `RenditionError` with `retryable: false` (straight to a Sync issue).
 * - `storeInvoiceRendition` is idempotent per invoice: a stored rendition is returned without
 *   rendering; otherwise the posted invoice is loaded (tenant transaction, RLS), rendered and
 *   inserted; a concurrent insert of the same document loses quietly to the first (UNIQUE key).
 *   A missing or draft invoice is permanent, and so is an invoice over the size cap
 *   (`checkRenderSize`, TOO_LARGE before Chromium; T-0390, DL-1573).
 * - Its halves `loadInvoiceRenditionSource` and `insertInvoiceRendition` let the outbox PDF handler
 *   render between two transactions, holding no connection while Chromium runs (T-0438, DL-1603).
 *   `insertInvoiceRendition` stores only a `RenderedInvoice` that `renderInvoiceRendition` returned
 *   in this process (a checked PDF bound to its invoice), re-checks the bytes and that the invoice
 *   is a posted invoice of the company, and refuses a render whose printed remittance account is no
 *   longer the designated, active one (`RenditionStaleError`, retryable) (T-0461, DL-1648, DL-1650).
 * - Each stored PDF records which remittance account it prints: the bank-account id or an explicit
 *   "none", never the number or BSB (migration 0118); a row without the marker (stored before 0118)
 *   is "unknown". `checkInvoiceRendition` says whether the current version may still be handed out:
 *   its account is still the designated, active one, or it printed none. Otherwise (and for
 *   "unknown") the exits hand out nothing and ask for a reissue; `loadInvoiceRenditionSource` then
 *   renders again and `insertInvoiceRendition` stores the next version in
 *   app.document_rendition_reissue, keeping every earlier one (T-0470, RQ-0256, DL-1684..DL-1686).
 * The row's metadata never contains the clear remittance details the PDF prints (ADR-0079 control 4).
 */
import { createHash } from 'node:crypto';
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import {
  DocumentError,
  invoiceDocumentFromSnapshot,
  invoiceDocumentSnapshot,
  loadInvoiceDocumentForRendition,
  remittanceFor,
  type InvoiceDocumentOptions,
} from './invoice-document.ts';
import { renderInvoiceHtml } from './invoice-html.ts';
import type { RenderOptions } from './pdf.ts';

type Trx = Transaction<Database>;

/** The table's size limit (migration 0103, the same as document_attachment). */
export const DOCUMENT_RENDITION_MAX_BYTES = 10_485_760;
export const CUSTOMER_INVOICE = 'customer_invoice';
export type RenditionDocumentType = typeof CUSTOMER_INVOICE;

/** What the job needs from a renderer; `PdfRenderer` is one, tests pass a fake. */
export interface PdfRenderPort {
  render(html: string, opts?: RenderOptions): Promise<Uint8Array>;
}

export type RenditionErrorCode =
  | 'NOT_A_PDF'
  | 'TOO_LARGE'
  | 'NOT_FOUND'
  | 'NOT_POSTED'
  /** Not a `RenderedInvoice` from `renderInvoiceRendition` (T-0461, DL-1648). */
  | 'UNCHECKED_PDF'
  /** Not a source from `loadInvoiceRenditionSource` (T-0461 security review L-2, DL-1660). */
  | 'UNCHECKED_SOURCE'
  /**
   * A PDF stored before migration 0118 that may print a replaced account and has no snapshot of
   * what it printed: never reissued automatically; a person decides (T-0470 review M-1, DL-1694).
   */
  | 'REISSUE_NEEDS_REVIEW'
  /**
   * A person reviewed a legacy PDF, but the invoice details changed after they confirmed them: the
   * new render would print details nobody compared. A new review is needed (T-0487, DL-1712).
   */
  | 'REVIEW_OUTDATED';

/** A failure no retry can fix: the outbox dead-letters it at once (describeFailure). */
export class RenditionError extends Error {
  readonly code: RenditionErrorCode;
  readonly retryable = false;
  /** The code as the outbox records it (`describeFailure` reads `errorCode`; T-0487). */
  readonly errorCode: RenditionErrorCode;
  constructor(code: RenditionErrorCode, message: string) {
    super(message);
    this.name = 'RenditionError';
    this.code = code;
    this.errorCode = code;
  }
}

/**
 * The render printed a remittance account that is no longer the designated, active one when the
 * PDF is stored (T-0461 AC-4, DL-1650). Retryable: the outbox retries, and the retry renders again
 * with the account in force then. Nothing was stored.
 */
export class RenditionStaleError extends Error {
  readonly code = 'REMITTANCE_CHANGED';
  readonly retryable = true;
  constructor(message: string) {
    super(message);
    this.name = 'RenditionStaleError';
  }
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

/** A PDF `renderCheckedPdf` accepted: starts with %PDF-, at most 10 MB, `sha256` of `content`. */
export interface CheckedPdf {
  readonly content: Uint8Array;
  readonly sha256: string;
}

function checkPdfBytes(content: Uint8Array): void {
  if (content.length < PDF_MAGIC.length || PDF_MAGIC.some((b, i) => content[i] !== b)) {
    throw new RenditionError('NOT_A_PDF', 'the renderer returned no PDF');
  }
  if (content.length > DOCUMENT_RENDITION_MAX_BYTES) {
    throw new RenditionError(
      'TOO_LARGE',
      `the PDF has ${String(content.length)} bytes; at most ${String(DOCUMENT_RENDITION_MAX_BYTES)} are stored`,
    );
  }
}

const sha256Of = (content: Uint8Array): string =>
  createHash('sha256').update(content).digest('hex');

export async function renderCheckedPdf(renderer: PdfRenderPort, html: string): Promise<CheckedPdf> {
  const content = await renderer.render(html);
  checkPdfBytes(content);
  return Object.freeze({ content, sha256: sha256Of(content) });
}

/**
 * The render chain's events (T-0390, RQ-0249 F2/F3, DL-1572): the worker publishes the request when
 * an invoice is posted (the outbox delivers it through its render queue) and the stored event once
 * the PDF is in app.document_rendition; the invoice email follows the stored event.
 */
export const INVOICE_PDF_REQUESTED = 'documents.invoice_pdf.requested';
export const INVOICE_PDF_STORED = 'documents.invoice_pdf.stored';

/** Bounds checked before Chromium (T-0390, RQ-0249 F4, DL-1573, security review M-2). */
export interface RenderLimits {
  readonly maxLines: number;
  readonly maxHtmlBytes: number;
}

/**
 * At most 1,000 lines (the database's own limit, invoice_line.line_no 1..1000, so no postable
 * invoice is refused) and 4 MiB of HTML (the largest valid invoice is about 3 MB with escapes and
 * the largest logo; RQ-0249 X1).
 */
export const INVOICE_RENDER_LIMITS: RenderLimits = Object.freeze({
  maxLines: 1000,
  maxHtmlBytes: 4 * 1024 * 1024,
});

/** Refuses an invoice too large to render: a permanent `TOO_LARGE` (dead letter at once). */
export function checkRenderSize(
  lines: number,
  html: string,
  limits: RenderLimits = INVOICE_RENDER_LIMITS,
): void {
  if (lines > limits.maxLines) {
    throw new RenditionError(
      'TOO_LARGE',
      `the invoice has ${String(lines)} lines; at most ${String(limits.maxLines)} are rendered`,
    );
  }
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > limits.maxHtmlBytes) {
    throw new RenditionError(
      'TOO_LARGE',
      `the invoice HTML has ${String(bytes)} bytes; at most ${String(limits.maxHtmlBytes)} are rendered`,
    );
  }
}

/** What remittance account a stored PDF prints (migration 0118; T-0470, RQ-0256 F6). */
export type PrintedRemittance =
  | { readonly kind: 'account'; readonly bankAccountId: string }
  | { readonly kind: 'none' }
  /** Stored without the marker (before 0118): never read as "none printed". */
  | { readonly kind: 'unknown' };

export type ReissueReason = 'remittance_changed' | 'remittance_unknown';

/** The version a new render replaces (T-0470). */
export interface RenditionSupersedes {
  readonly id: string;
  readonly version: number;
  readonly reason: ReissueReason;
}

export interface StoredRendition {
  id: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  content: Buffer;
  createdAt: Date;
}

export async function findDocumentRendition(
  trx: Trx,
  companyId: string,
  documentType: RenditionDocumentType,
  documentId: string,
): Promise<StoredRendition | null> {
  const r = await trx
    .selectFrom('app.document_rendition')
    .select(['id', 'file_name', 'sha256', 'size_bytes', 'content', 'created_at'])
    .where('company_id', '=', companyId)
    .where('document_type', '=', documentType)
    .where('document_id', '=', documentId)
    .executeTakeFirst();
  return r
    ? {
        id: r.id,
        fileName: r.file_name,
        sha256: r.sha256,
        sizeBytes: r.size_bytes,
        content: r.content,
        createdAt: r.created_at,
      }
    : null;
}

export interface StoreInvoiceRenditionInput {
  companyId: string;
  invoiceId: string;
  renderer: PdfRenderPort;
  /** The outbox event whose delivery renders it; null outside a delivery. */
  sourceEventId: string | null;
  /** The KMS of the render path: prints the designated remittance account (ADR-0079). */
  kms?: InvoiceDocumentOptions['kms'];
  /** Size cap checked before rendering; default INVOICE_RENDER_LIMITS (T-0390). */
  limits?: RenderLimits;
}

/** The latest version of a stored rendition: 1 is the original, 2+ reissues (migration 0118). */
export interface CurrentRendition extends StoredRendition {
  version: number;
  printed: PrintedRemittance;
  /** What it prints except bank details (0118); null for a PDF stored before 0118. */
  snapshot: unknown;
}

const printedOf = (printed: string | null, bankAccountId: string | null): PrintedRemittance =>
  printed === 'account' && bankAccountId
    ? { kind: 'account', bankAccountId }
    : printed === 'none'
      ? { kind: 'none' }
      : { kind: 'unknown' };

/** The current (highest) version of a document's stored rendition, or null when none is stored. */
export async function findCurrentDocumentRendition(
  trx: Trx,
  companyId: string,
  documentType: RenditionDocumentType,
  documentId: string,
): Promise<CurrentRendition | null> {
  const { rows } = await sql<{
    id: string;
    version: number;
    file_name: string;
    sha256: string;
    size_bytes: number;
    content: Buffer;
    created_at: Date;
    remittance_printed: string | null;
    remittance_bank_account_id: string | null;
    document_snapshot: unknown;
  }>`
    SELECT id, version, file_name, sha256, size_bytes, content, created_at,
           remittance_printed, remittance_bank_account_id, document_snapshot
      FROM (SELECT id, 1 AS version, file_name, sha256, size_bytes, content, created_at,
                   remittance_printed, remittance_bank_account_id, document_snapshot
              FROM app.document_rendition
             WHERE company_id = ${companyId} AND document_type = ${documentType}
               AND document_id = ${documentId}::uuid
            UNION ALL
            SELECT id, version, file_name, sha256, size_bytes, content, created_at,
                   remittance_printed, remittance_bank_account_id, document_snapshot
              FROM app.document_rendition_reissue
             WHERE company_id = ${companyId} AND document_type = ${documentType}
               AND document_id = ${documentId}::uuid) v
     ORDER BY version DESC
     LIMIT 1`.execute(trx);
  const r = rows[0];
  return r
    ? {
        id: r.id,
        version: r.version,
        fileName: r.file_name,
        sha256: r.sha256,
        sizeBytes: r.size_bytes,
        content: r.content,
        createdAt: r.created_at,
        printed: printedOf(r.remittance_printed, r.remittance_bank_account_id),
        snapshot: r.document_snapshot ?? null,
      }
    : null;
}

/**
 * The company's designated, active remittance account id, or null. With `lock`, the company's
 * ar_settings row is held FOR SHARE until the transaction ends. That alone keeps the designation
 * fixed: a new designation (maker-checker approval) updates the row, and so does archiving the
 * designated account, whose 0072 release trigger clears it. The bank-account row is not locked:
 * locking it after ar_settings, while an archive locks it before ar_settings, deadlocked (40P01;
 * T-0470 security review L-2, DL-1696). Not in a READ ONLY transaction.
 */
async function designatedRemittanceAccount(
  trx: Trx,
  companyId: string,
  lock: boolean,
): Promise<string | null> {
  if (lock) {
    await sql`SELECT 1 FROM app.ar_settings WHERE company_id = ${companyId} FOR SHARE`.execute(trx);
  }
  const { rows } = await sql<{ id: string }>`
    SELECT b.id FROM app.ar_settings s
      JOIN app.bank_account b
        ON b.tenant_id = s.tenant_id AND b.company_id = s.company_id
       AND b.id = s.remittance_bank_account_id
     WHERE s.company_id = ${companyId} AND b.status = 'active'`.execute(trx);
  return rows[0]?.id ?? null;
}

/**
 * Holds the company's remittance designation (its ar_settings row, FOR SHARE) until the
 * transaction ends: an exit calls it before it reads anything that prints the account, so the body
 * and the PDF it sends see one designation (T-0470).
 */
export async function lockRemittanceDesignation(trx: Trx, companyId: string): Promise<void> {
  await designatedRemittanceAccount(trx, companyId, true);
}

/**
 * Whether the records prove that a PDF stored before 0118 printed no account: the company has no
 * designated account now and never had a remittance account approved. Migration 0071 set no
 * designation and the 0072 guard allows one only through an approved change, so then none was
 * ever printed (T-0470 security review M-1, RQ-0256 F8, DL-1694).
 */
async function neverHadRemittanceAccount(trx: Trx, companyId: string): Promise<boolean> {
  const { rows } = await sql<{ ever: boolean }>`
    SELECT EXISTS (SELECT 1 FROM app.remittance_account_change
                    WHERE company_id = ${companyId} AND status = 'approved')
        OR EXISTS (SELECT 1 FROM app.ar_settings
                    WHERE company_id = ${companyId} AND remittance_bank_account_id IS NOT NULL)
        AS ever`.execute(trx);
  return rows[0]?.ever === false;
}

/** Whether a stored invoice PDF may be handed out by an exit (email, API download, Salesforce link). */
export type RenditionCheck =
  | { status: 'missing' }
  | { status: 'current'; rendition: CurrentRendition }
  | { status: 'outdated'; rendition: CurrentRendition; reason: ReissueReason };

/**
 * The rule of every exit (T-0470, RQ-0256 F6): the current version may be handed out when it
 * printed no account, or its account is still the designated, active remittance account. A
 * version whose account was replaced or archived is `remittance_changed`; one whose account is
 * unknown (stored before 0118) is current only when the records prove it printed none, and is
 * otherwise `remittance_unknown`. Both outdated kinds hand out nothing; a `remittance_changed`
 * version is reissued from its snapshot, a `remittance_unknown` one needs a person
 * (REISSUE_NEEDS_REVIEW). `lock` holds the designation until the transaction ends (see above).
 */
export async function checkInvoiceRendition(
  trx: Trx,
  companyId: string,
  invoiceId: string,
  opts: { lock?: boolean } = {},
): Promise<RenditionCheck> {
  const rendition = await findCurrentDocumentRendition(trx, companyId, CUSTOMER_INVOICE, invoiceId);
  if (!rendition) return { status: 'missing' };
  const { printed } = rendition;
  const designated = await designatedRemittanceAccount(trx, companyId, opts.lock === true);
  if (printed.kind === 'unknown') {
    return (await neverHadRemittanceAccount(trx, companyId))
      ? { status: 'current', rendition }
      : { status: 'outdated', rendition, reason: 'remittance_unknown' };
  }
  if (printed.kind === 'none') return { status: 'current', rendition };
  return printed.bankAccountId === designated
    ? { status: 'current', rendition }
    : { status: 'outdated', rendition, reason: 'remittance_changed' };
}

/**
 * What to render for an invoice, or its stored rendition (T-0438, RQ-0252): the first half of
 * `storeInvoiceRendition`, in a tenant transaction. Missing, draft and oversized invoices are
 * permanent `RenditionError`s, as there. Writes nothing.
 */
export type InvoiceRenditionSource =
  | { kind: 'stored'; renditionId: string }
  | {
      kind: 'source';
      companyId: string;
      invoiceId: string;
      fileName: string;
      html: string;
      /** The remittance account the HTML prints, or null; never printed itself (DL-1650). */
      remittanceBankAccountId: string | null;
      /** The stored version this render replaces (T-0470); absent or null for the first PDF. */
      supersedes?: RenditionSupersedes | null;
      /** What the HTML prints except bank details, stored with the PDF (0118, review M-1). */
      snapshot: string;
    };

/**
 * The sources `loadInvoiceRenditionSource` returned in this process (frozen): the only ones
 * `renderInvoiceRendition` renders, so a render is always of a loaded posted invoice, within the
 * size cap, with the remittance account it really prints (T-0461 security review L-2, DL-1660).
 */
const loadedSources = new WeakSet<object>();

export async function loadInvoiceRenditionSource(
  trx: Trx,
  input: Pick<StoreInvoiceRenditionInput, 'companyId' | 'invoiceId' | 'kms' | 'limits'>,
): Promise<InvoiceRenditionSource> {
  // A stored version still in force is reused; an outdated one is replaced by a new render (T-0470).
  const existing = await checkInvoiceRendition(trx, input.companyId, input.invoiceId);
  if (existing.status === 'current') return { kind: 'stored', renditionId: existing.rendition.id };
  const supersedes: RenditionSupersedes | null =
    existing.status === 'outdated'
      ? Object.freeze({
          id: existing.rendition.id,
          version: existing.rendition.version,
          reason: existing.reason,
        })
      : null;
  let loaded;
  if (existing.status === 'outdated') {
    loaded = await reissueDocument(trx, input, existing);
  } else {
    try {
      loaded = await loadInvoiceDocumentForRendition(trx, input.companyId, input.invoiceId, {
        kms: input.kms ?? null,
      });
    } catch (e) {
      if (e instanceof DocumentError) throw new RenditionError(e.code, e.message);
      throw e;
    }
  }
  const { doc, remittanceBankAccountId } = loaded;
  const snapshot = invoiceDocumentSnapshot(doc);
  const html = renderInvoiceHtml(doc);
  checkRenderSize(doc.lines.length, html, input.limits);
  const source = Object.freeze({
    kind: 'source' as const,
    companyId: input.companyId,
    invoiceId: input.invoiceId,
    fileName: `${doc.invoiceNo}.pdf`,
    html,
    remittanceBankAccountId,
    supersedes,
    snapshot,
  });
  loadedSources.add(source);
  return source;
}

/** SHA-256 (hex) of a snapshot: what a person's review of a legacy PDF fixes (T-0487, DL-1712). */
export function snapshotDigest(snapshot: string): string {
  return createHash('sha256').update(snapshot, 'utf8').digest('hex');
}

/** The latest review of a stored version (migration 0119, T-0487), or null. */
export async function latestRenditionReview(
  trx: Trx,
  companyId: string,
  renditionId: string,
): Promise<{ id: string; outcome: 'reissue' | 'mismatch'; snapshotSha256: string } | null> {
  const { rows } = await sql<{
    id: string;
    outcome: 'reissue' | 'mismatch';
    snapshot_sha256: string;
  }>`
    SELECT id, outcome, snapshot_sha256 FROM app.document_rendition_review
     WHERE company_id = ${companyId} AND rendition_id = ${renditionId}::uuid
     ORDER BY reviewed_at DESC, id DESC
     LIMIT 1`.execute(trx);
  const r = rows[0];
  return r ? { id: r.id, outcome: r.outcome, snapshotSha256: r.snapshot_sha256 } : null;
}

/**
 * The document a reissue prints (T-0470 security review M-1, DL-1694): the replaced version's
 * snapshot, unchanged, with the remittance block of the account in force now. Nothing else is read
 * live. A version without a snapshot (stored before 0118) is never reissued automatically:
 * REISSUE_NEEDS_REVIEW — unless a person reviewed it and confirmed today's seller, buyer and lines
 * match it (latest review `reissue`, T-0487, DL-1712): then today's document is rendered, after
 * checking it is still exactly what the person saw (its snapshot's digest), else REVIEW_OUTDATED.
 */
async function reissueDocument(
  trx: Trx,
  input: Pick<StoreInvoiceRenditionInput, 'companyId' | 'invoiceId' | 'kms'>,
  existing: Extract<RenditionCheck, { status: 'outdated' }>,
) {
  if (existing.reason === 'remittance_unknown' || existing.rendition.snapshot === null) {
    const { rows } = await sql<{ invoice_no: string | null }>`
      SELECT invoice_no FROM app.sales_invoice
       WHERE company_id = ${input.companyId} AND id = ${input.invoiceId}::uuid`.execute(trx);
    const no = rows[0]?.invoice_no ?? input.invoiceId;
    const review =
      existing.rendition.snapshot === null
        ? await latestRenditionReview(trx, input.companyId, existing.rendition.id)
        : null;
    if (review?.outcome === 'reissue') {
      let loaded;
      try {
        loaded = await loadInvoiceDocumentForRendition(trx, input.companyId, input.invoiceId, {
          kms: input.kms ?? null,
        });
      } catch (e) {
        if (e instanceof DocumentError) throw new RenditionError(e.code, e.message);
        throw e;
      }
      if (snapshotDigest(invoiceDocumentSnapshot(loaded.doc)) !== review.snapshotSha256) {
        throw new RenditionError(
          'REVIEW_OUTDATED',
          `invoice ${no}: its details changed after a person reviewed its PDF (review ` +
            `${review.id}), so the new PDF would show details nobody compared. Nothing was stored; ` +
            'review the invoice again on its page.',
        );
      }
      return loaded;
    }
    throw new RenditionError(
      'REISSUE_NEEDS_REVIEW',
      `invoice ${no}: its PDF was stored before LedgerForce recorded what a PDF prints, and the ` +
        'company has had a remittance account since, so it may print a replaced account. It is ' +
        'not reissued or sent automatically: check the invoice and its bank details, then issue it ' +
        'again by hand (T-0487). Nothing was stored.',
    );
  }
  const printed = invoiceDocumentFromSnapshot(existing.rendition.snapshot);
  const r = await remittanceFor(trx, input.companyId, {
    kms: input.kms ?? null,
    currency: printed.currency,
    acceptedPaymentMethods: printed.acceptedPaymentMethods,
  });
  return {
    doc: { ...printed, bankTransfer: r.bankTransfer },
    remittanceBankAccountId: r.remittanceBankAccountId,
  };
}

/**
 * A checked PDF bound to the invoice it was rendered for. Only `renderInvoiceRendition` makes
 * one; `insertInvoiceRendition` refuses any other object, a copy included (T-0461, DL-1648).
 */
export interface RenderedInvoice {
  readonly companyId: string;
  readonly invoiceId: string;
  readonly fileName: string;
  readonly pdf: CheckedPdf;
  readonly remittanceBankAccountId: string | null;
  /** The stored version this render replaces, or null for the first PDF (T-0470). */
  readonly supersedes: RenditionSupersedes | null;
  /** What it prints except bank details (0118, review M-1). */
  readonly snapshot: string;
  readonly [renderedInvoiceBrand]: true;
}
declare const renderedInvoiceBrand: unique symbol;

/** The objects `renderInvoiceRendition` returned in this process (the runtime half of the brand). */
const renderedInvoices = new WeakSet<object>();

/** Render a loaded invoice with no transaction needed (Chromium may take up to its timeout). */
export async function renderInvoiceRendition(
  renderer: PdfRenderPort,
  source: Extract<InvoiceRenditionSource, { kind: 'source' }>,
): Promise<RenderedInvoice> {
  if (!loadedSources.has(source)) {
    throw new RenditionError(
      'UNCHECKED_SOURCE',
      'renderInvoiceRendition renders only what loadInvoiceRenditionSource returned',
    );
  }
  const pdf = await renderCheckedPdf(renderer, source.html);
  const rendered = Object.freeze({
    companyId: source.companyId,
    invoiceId: source.invoiceId,
    fileName: source.fileName,
    pdf,
    remittanceBankAccountId: source.remittanceBankAccountId,
    supersedes: source.supersedes ?? null,
    snapshot: source.snapshot,
  }) as RenderedInvoice;
  renderedInvoices.add(rendered);
  return rendered;
}

/**
 * The checks of `insertInvoiceRendition`, in its transaction: the invoice is a posted invoice of
 * the company (under RLS, so of this tenant), and the printed remittance account, if any, is still
 * the designated, active one (DL-1650). Without a row lock: an approval committing between this
 * check and the commit stores the PDF as if rendered just before the change (ADR-0136, amendment 5 note of T-0461).
 */
async function recheckForStore(trx: Trx, r: RenderedInvoice): Promise<void> {
  const { rows } = await sql<{ status: string; invoice_no: string | null }>`
    SELECT status, invoice_no FROM app.sales_invoice
     WHERE company_id = ${r.companyId} AND id = ${r.invoiceId}::uuid`.execute(trx);
  const inv = rows[0];
  if (!inv) {
    throw new RenditionError(
      'NOT_FOUND',
      `invoice ${r.invoiceId} is not in company ${r.companyId}`,
    );
  }
  if (inv.status === 'draft' || !inv.invoice_no) {
    throw new RenditionError('NOT_POSTED', `invoice ${r.invoiceId} is not posted`);
  }
  if (r.remittanceBankAccountId === null) return;
  const { rows: current } = await sql<{ id: string }>`
    SELECT b.id FROM app.ar_settings s
      JOIN app.bank_account b
        ON b.tenant_id = s.tenant_id AND b.company_id = s.company_id
       AND b.id = s.remittance_bank_account_id
     WHERE s.company_id = ${r.companyId} AND b.status = 'active'`.execute(trx);
  if (current[0]?.id !== r.remittanceBankAccountId) {
    throw new RenditionStaleError(
      `invoice ${r.invoiceId}: the remittance account changed during the render; render again`,
    );
  }
}

/**
 * Stores a rendered, checked PDF once per invoice (the second half of `storeInvoiceRendition`): a
 * concurrent insert of the same document loses quietly and returns the winner's id (T-0438).
 * Accepts only a `RenderedInvoice` from `renderInvoiceRendition` (else UNCHECKED_PDF), checks the
 * bytes again (they are mutable) and re-checks the invoice and remittance account (T-0461).
 * Records the printed account with the PDF; a render that supersedes an outdated version is stored
 * as the next version in app.document_rendition_reissue (T-0470).
 */
export async function insertInvoiceRendition(
  trx: Trx,
  rendered: RenderedInvoice,
  opts: { sourceEventId: string | null },
): Promise<{ stored: boolean; renditionId: string }> {
  if (!renderedInvoices.has(rendered)) {
    throw new RenditionError(
      'UNCHECKED_PDF',
      'insertInvoiceRendition stores only what renderInvoiceRendition returned',
    );
  }
  // Check a private copy: the caller's Uint8Array could still change during the awaits below.
  const content = Buffer.from(rendered.pdf.content);
  checkPdfBytes(content);
  if (sha256Of(content) !== rendered.pdf.sha256) {
    throw new RenditionError('NOT_A_PDF', 'the PDF changed after it was checked');
  }
  await recheckForStore(trx, rendered);
  const input = { ...rendered, sourceEventId: opts.sourceEventId };
  // What the PDF prints, recorded with it: the account id or "none", never the details (0118).
  const printed = {
    remittance_printed:
      input.remittanceBankAccountId === null ? ('none' as const) : ('account' as const),
    remittance_bank_account_id: input.remittanceBankAccountId,
    document_snapshot: input.snapshot,
  };
  if (input.supersedes) {
    // A new version; the replaced one stays as it is (T-0470). A concurrent reissue of the same
    // version loses quietly to the first, as the original insert does.
    const reissued = await trx
      .insertInto('app.document_rendition_reissue')
      .values({
        company_id: input.companyId,
        document_type: CUSTOMER_INVOICE,
        document_id: input.invoiceId,
        version: input.supersedes.version + 1,
        supersedes_id: input.supersedes.id,
        reason: input.supersedes.reason,
        file_name: input.fileName,
        content_type: 'application/pdf',
        size_bytes: content.length,
        sha256: input.pdf.sha256,
        content,
        source_event_id: input.sourceEventId,
        ...printed,
      })
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'company_id', 'document_type', 'document_id', 'version'])
          .doNothing(),
      )
      .returning('id')
      .executeTakeFirst();
    if (reissued) return { stored: true, renditionId: reissued.id };
    const latest = await findCurrentDocumentRendition(
      trx,
      input.companyId,
      CUSTOMER_INVOICE,
      input.invoiceId,
    );
    if (!latest) throw new Error(`invoice ${input.invoiceId}: reissue conflict without a row`);
    return { stored: false, renditionId: latest.id };
  }
  const inserted = await trx
    .insertInto('app.document_rendition')
    .values({
      company_id: input.companyId,
      document_type: CUSTOMER_INVOICE,
      document_id: input.invoiceId,
      file_name: input.fileName,
      content_type: 'application/pdf',
      size_bytes: content.length,
      sha256: input.pdf.sha256,
      content,
      source_event_id: input.sourceEventId,
      ...printed,
    })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'company_id', 'document_type', 'document_id']).doNothing(),
    )
    .returning('id')
    .executeTakeFirst();
  if (inserted) return { stored: true, renditionId: inserted.id };
  const winner = await findDocumentRendition(
    trx,
    input.companyId,
    CUSTOMER_INVOICE,
    input.invoiceId,
  );
  if (!winner) throw new Error(`invoice ${input.invoiceId}: rendition conflict without a row`);
  return { stored: false, renditionId: winner.id };
}

/** Load, render and store in one transaction (callers outside the split outbox delivery). */
export async function storeInvoiceRendition(
  trx: Trx,
  input: StoreInvoiceRenditionInput,
): Promise<{ stored: boolean; renditionId: string }> {
  const source = await loadInvoiceRenditionSource(trx, input);
  if (source.kind === 'stored') return { stored: false, renditionId: source.renditionId };
  const rendered = await renderInvoiceRendition(input.renderer, source);
  return insertInvoiceRendition(trx, rendered, { sourceEventId: input.sourceEventId });
}
