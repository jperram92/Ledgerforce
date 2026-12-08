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
 */
import { INVOICE_POSTED } from '@ledgerforce/ar';
import {
  RenditionError,
  storeInvoiceRendition,
  type InvoiceDocumentOptions,
  type PdfRenderPort,
} from '@ledgerforce/documents';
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
