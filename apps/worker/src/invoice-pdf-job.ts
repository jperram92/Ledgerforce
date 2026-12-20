/**
 * The invoice PDF job (T-0119, ADR-0136 rule 5, RQ-0234), off the outbox consumer since T-0390
 * (RQ-0249, DL-1572..DL-1575, security review M-2). Each step is an outbox handler, so every step is
 * tenant-scoped (withTenant), exactly-once per (event, handler) by the inbox row, retried 1 min → 6 h
 * and dead-lettered into a Sync issue with one-click retry:
 *  1. `documents.invoice_pdf_request` on `ar.invoice.posted` (outbox.deliver): publishes
 *     `documents.invoice_pdf.requested`, which the outbox delivers through its render queue
 *     (outbox.render, grouped by tenant; the worker consumes it two at a time, one per tenant).
 *  2. `documents.invoice_pdf` on the request (outbox.render): checks the size cap (TOO_LARGE is
 *     permanent), renders, stores the PDF once per invoice (storeInvoiceRendition) and publishes
 *     `documents.invoice_pdf.stored` in the same transaction.
 *  3. `email.invoice_posted` on the stored event (outbox.deliver): attaches the stored PDF.
 *
 * No image ships Chromium (T-0392, DL-1474, ADR-0136 amendment 1): steps 1-2 are registered only with
 * a configured renderer (LF_CHROMIUM_EXECUTABLE_PATH); without one nothing is requested, queued or
 * dead-lettered. The email (step 3) is registered whenever SMTP is configured: it fires only when a
 * PDF was stored, so no invoice email goes out without the invoice (DL-1514, revisited by DL-1575).
 */
import { INVOICE_POSTED } from '@ledgerforce/ar';
import type { PdfRenderer } from '@ledgerforce/documents';
import {
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  pdfRendererFromEnv,
  pdfRendererOptionsFromEnv,
  RenditionError,
  storeInvoiceRendition,
  type InvoiceDocumentOptions,
  type PdfRenderPort,
  type RenderLimits,
} from '@ledgerforce/documents';
import type { Database } from '@ledgerforce/db';
import { storedInvoiceEmailHandler, type EmailSender } from '@ledgerforce/email';
import type { OutboxHandler } from '@ledgerforce/outbox';
import type { Transaction } from 'kysely';

/** Publishes an outbox event in the handler's transaction (main.ts wires `enqueue`). */
export interface InvoiceEventOutbox {
  publish(
    trx: Transaction<Database>,
    e: {
      companyId: string;
      topic: string;
      aggregateType: string;
      aggregateId: string;
      payload: Record<string, unknown>;
    },
  ): Promise<void>;
}

export const INVOICE_PDF_REQUEST_HANDLER = 'documents.invoice_pdf_request';

/** Step 1: a posted invoice asks for its PDF; nothing renders on outbox.deliver. */
export function invoicePdfRequestHandler(deps: { outbox: InvoiceEventOutbox }): OutboxHandler {
  return {
    name: INVOICE_PDF_REQUEST_HANDLER,
    topics: [INVOICE_POSTED],
    async handle(trx, event): Promise<void> {
      if (!event.companyId) {
        throw new RenditionError('NOT_FOUND', `event ${event.id} names no company`);
      }
      const partyId = event.payload['partyId'];
      await deps.outbox.publish(trx, {
        companyId: event.companyId,
        topic: INVOICE_PDF_REQUESTED,
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        payload: typeof partyId === 'string' ? { partyId } : {},
      });
    },
  };
}

export const INVOICE_PDF_HANDLER = 'documents.invoice_pdf';

/** Step 2 (outbox.render): render once, store, and announce the stored PDF. */
export function invoicePdfHandler(deps: {
  renderer: PdfRenderPort;
  outbox: InvoiceEventOutbox;
  /** The KMS of the render path: the PDF prints the designated remittance account (ADR-0079). */
  kms?: InvoiceDocumentOptions['kms'];
  /** Size cap before Chromium; default INVOICE_RENDER_LIMITS (T-0390, DL-1573). */
  limits?: RenderLimits;
}): OutboxHandler {
  return {
    name: INVOICE_PDF_HANDLER,
    topics: [INVOICE_PDF_REQUESTED],
    async handle(trx, event): Promise<void> {
      if (!event.companyId) {
        throw new RenditionError('NOT_FOUND', `event ${event.id} names no company`);
      }
      const { renditionId } = await storeInvoiceRendition(trx, {
        companyId: event.companyId,
        invoiceId: event.aggregateId,
        renderer: deps.renderer,
        sourceEventId: event.id,
        kms: deps.kms ?? null,
        ...(deps.limits ? { limits: deps.limits } : {}),
      });
      const partyId = event.payload['partyId'];
      await deps.outbox.publish(trx, {
        companyId: event.companyId,
        topic: INVOICE_PDF_STORED,
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        payload: { ...(typeof partyId === 'string' ? { partyId } : {}), renditionId },
      });
    },
  };
}

/**
 * The PDF handler when a renderer is configured (LF_CHROMIUM_EXECUTABLE_PATH set; a malformed
 * path throws, as PdfRenderer's options do), else null (T-0392, DL-1474).
 */
export function invoicePdfHandlerFromEnv(
  env: NodeJS.ProcessEnv,
  deps: Parameters<typeof invoicePdfHandler>[0],
): OutboxHandler | null {
  if (pdfRendererOptionsFromEnv(env).executablePath === undefined) return null;
  return invoicePdfHandler(deps);
}

/**
 * The invoice handlers of the worker (T-0408, T-0390). With LF_CHROMIUM_EXECUTABLE_PATH set: one
 * renderer, the PDF request and the PDF job. With SMTP: the invoice email, which attaches the
 * stored PDF, with or without a renderer here (it fires only on a stored PDF; DL-1575). Order:
 * request, PDF job, email. Unset renderer: no renderer, nothing requested or rendered, so no PDF is
 * stored and no invoice email is sent; nothing fails into Sync issues. A malformed or writable path
 * throws at start.
 */
export function invoiceHandlersFromEnv(
  env: NodeJS.ProcessEnv,
  deps: {
    sender: EmailSender | null;
    outbox: InvoiceEventOutbox;
    kms?: InvoiceDocumentOptions['kms'];
  },
): { renderer: PdfRenderer | null; handlers: OutboxHandler[] } {
  const renderer = pdfRendererFromEnv(env);
  const kms = deps.kms === undefined ? {} : { kms: deps.kms };
  const handlers: OutboxHandler[] = renderer
    ? [
        invoicePdfRequestHandler({ outbox: deps.outbox }),
        invoicePdfHandler({ renderer, outbox: deps.outbox, ...kms }),
      ]
    : [];
  if (deps.sender) handlers.push(storedInvoiceEmailHandler({ sender: deps.sender, ...kms }));
  return { renderer, handlers };
}
