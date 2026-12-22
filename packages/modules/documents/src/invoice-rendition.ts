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
 * The row's metadata never contains the remittance account the PDF may print (ADR-0079 control 4).
 */
import { createHash } from 'node:crypto';
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import {
  DocumentError,
  loadInvoiceDocumentForRendition,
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
  | 'UNCHECKED_SOURCE';

/** A failure no retry can fix: the outbox dead-letters it at once (describeFailure). */
export class RenditionError extends Error {
  readonly code: RenditionErrorCode;
  readonly retryable = false;
  constructor(code: RenditionErrorCode, message: string) {
    super(message);
    this.name = 'RenditionError';
    this.code = code;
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
  const existing = await findDocumentRendition(
    trx,
    input.companyId,
    CUSTOMER_INVOICE,
    input.invoiceId,
  );
  if (existing) return { kind: 'stored', renditionId: existing.id };
  let loaded;
  try {
    loaded = await loadInvoiceDocumentForRendition(trx, input.companyId, input.invoiceId, {
      kms: input.kms ?? null,
    });
  } catch (e) {
    if (e instanceof DocumentError) throw new RenditionError(e.code, e.message);
    throw e;
  }
  const { doc, remittanceBankAccountId } = loaded;
  const html = renderInvoiceHtml(doc);
  checkRenderSize(doc.lines.length, html, input.limits);
  const source = Object.freeze({
    kind: 'source' as const,
    companyId: input.companyId,
    invoiceId: input.invoiceId,
    fileName: `${doc.invoiceNo}.pdf`,
    html,
    remittanceBankAccountId,
  });
  loadedSources.add(source);
  return source;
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
