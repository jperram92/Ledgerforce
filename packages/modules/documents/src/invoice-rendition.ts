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
 *   A missing or draft invoice is permanent.
 * The row's metadata never contains the remittance account the PDF may print (ADR-0079 control 4).
 */
import { createHash } from 'node:crypto';
import type { Database } from '@ledgerforce/db';
import type { Transaction } from 'kysely';
import {
  DocumentError,
  loadInvoiceDocument,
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

export type RenditionErrorCode = 'NOT_A_PDF' | 'TOO_LARGE' | 'NOT_FOUND' | 'NOT_POSTED';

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

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

export async function renderCheckedPdf(
  renderer: PdfRenderPort,
  html: string,
): Promise<{ content: Uint8Array; sha256: string }> {
  const content = await renderer.render(html);
  if (content.length < PDF_MAGIC.length || PDF_MAGIC.some((b, i) => content[i] !== b)) {
    throw new RenditionError('NOT_A_PDF', 'the renderer returned no PDF');
  }
  if (content.length > DOCUMENT_RENDITION_MAX_BYTES) {
    throw new RenditionError(
      'TOO_LARGE',
      `the PDF has ${String(content.length)} bytes; at most ${String(DOCUMENT_RENDITION_MAX_BYTES)} are stored`,
    );
  }
  return { content, sha256: createHash('sha256').update(content).digest('hex') };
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
}

export async function storeInvoiceRendition(
  trx: Trx,
  input: StoreInvoiceRenditionInput,
): Promise<{ stored: boolean; renditionId: string }> {
  const existing = await findDocumentRendition(
    trx,
    input.companyId,
    CUSTOMER_INVOICE,
    input.invoiceId,
  );
  if (existing) return { stored: false, renditionId: existing.id };
  let doc;
  try {
    doc = await loadInvoiceDocument(trx, input.companyId, input.invoiceId, {
      kms: input.kms ?? null,
    });
  } catch (e) {
    if (e instanceof DocumentError) throw new RenditionError(e.code, e.message);
    throw e;
  }
  const pdf = await renderCheckedPdf(input.renderer, renderInvoiceHtml(doc));
  const inserted = await trx
    .insertInto('app.document_rendition')
    .values({
      company_id: input.companyId,
      document_type: CUSTOMER_INVOICE,
      document_id: input.invoiceId,
      file_name: `${doc.invoiceNo}.pdf`,
      content_type: 'application/pdf',
      size_bytes: pdf.content.length,
      sha256: pdf.sha256,
      content: Buffer.from(pdf.content),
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
