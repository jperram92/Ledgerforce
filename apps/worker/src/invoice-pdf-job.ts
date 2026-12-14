/**
 * The invoice PDF job (T-0119, ADR-0136 rule 5, RQ-0234). `documents.invoice_pdf` is the outbox
 * handler of `ar.invoice.posted`, so its pg-boss job is the outbox delivery job (outbox-worker.ts):
 * - tenant-scoped: `deliver` runs it in a withTenant transaction; RLS hides other tenants' rows;
 * - idempotent: the inbox row makes the effect once per (event, handler), and
 *   storeInvoiceRendition keeps one PDF per invoice across events and Sync-issue retries;
 * - retried: a Chromium failure or timeout fails the delivery, pg-boss retries it (1 min → 6 h);
 * - dead-lettered: a permanent failure (`RenditionError`, retryable false) or exhausted retries
 *   become a Sync issue (sync-issue-worker.ts) with one-click retry.
 * Registered before `email.invoice_posted` so the stored PDF exists by the time email runs.
 *
 * The worker image ships no Chromium (T-0392, DL-1474, ADR-0136 amendment 1), so main.ts registers
 * the handler only through `invoicePdfHandlerFromEnv`, i.e. when LF_CHROMIUM_EXECUTABLE_PATH names a
 * renderer; otherwise posted invoices are delivered to no PDF handler instead of dead-lettering.
 * The invoice email renders the same PDF, so it is gated the same way (`invoiceHandlersFromEnv`,
 * T-0408, security review L-2, DL-1514): without a renderer no invoice email is sent either, and no
 * renderer is created (L-1).
 */
import { INVOICE_POSTED } from '@ledgerforce/ar';
import type { PdfRenderer } from '@ledgerforce/documents';
import {
  pdfRendererFromEnv,
  pdfRendererOptionsFromEnv,
  RenditionError,
  storeInvoiceRendition,
  type InvoiceDocumentOptions,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import { invoiceEmailHandler, type EmailSender } from '@ledgerforce/email';
import type { OutboxHandler } from '@ledgerforce/outbox';

export const INVOICE_PDF_HANDLER = 'documents.invoice_pdf';

export function invoicePdfHandler(deps: {
  renderer: PdfRenderPort;
  /** The KMS of the render path: the PDF prints the designated remittance account (ADR-0079). */
  kms?: InvoiceDocumentOptions['kms'];
}): OutboxHandler {
  return {
    name: INVOICE_PDF_HANDLER,
    topics: [INVOICE_POSTED],
    async handle(trx, event): Promise<void> {
      if (!event.companyId) {
        throw new RenditionError('NOT_FOUND', `event ${event.id} names no company`);
      }
      await storeInvoiceRendition(trx, {
        companyId: event.companyId,
        invoiceId: event.aggregateId,
        renderer: deps.renderer,
        sourceEventId: event.id,
        kms: deps.kms ?? null,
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
 * The invoice handlers of the worker (T-0408, DL-1514). With LF_CHROMIUM_EXECUTABLE_PATH set: one
 * renderer, the PDF job and — when SMTP is configured — the invoice email, in that order so the
 * stored PDF exists when email runs. Unset: no renderer and no handler, so `ar.invoice.posted` is
 * delivered to neither instead of every delivery failing at browser launch, retrying for 6 h and
 * dead-lettering into Sync issues. A malformed or writable path throws at start.
 */
export function invoiceHandlersFromEnv(
  env: NodeJS.ProcessEnv,
  deps: { sender: EmailSender | null; kms?: InvoiceDocumentOptions['kms'] },
): { renderer: PdfRenderer | null; handlers: OutboxHandler[] } {
  const renderer = pdfRendererFromEnv(env);
  if (!renderer) return { renderer: null, handlers: [] };
  const kms = deps.kms === undefined ? {} : { kms: deps.kms };
  const handlers = [invoicePdfHandler({ renderer, ...kms })];
  if (deps.sender) handlers.push(invoiceEmailHandler({ sender: deps.sender, renderer, ...kms }));
  return { renderer, handlers };
}
