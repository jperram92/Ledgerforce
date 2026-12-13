/**
 * SS-PLAT-377 (T-0392, DL-1474, ADR-0136 amendment 1): the worker image ships no Chromium, so the
 * `documents.invoice_pdf` outbox handler is registered only when a renderer is configured
 * (LF_CHROMIUM_EXECUTABLE_PATH). Unregistered, `ar.invoice.posted` deliveries record no handler
 * instead of failing into Sync issues.
 */
import { INVOICE_POSTED } from '@ledgerforce/ar';
import type { PdfRenderPort } from '@ledgerforce/documents';
import { describe, expect, it } from 'vitest';
import { INVOICE_PDF_HANDLER, invoicePdfHandlerFromEnv } from './invoice-pdf-job.ts';

const renderer: PdfRenderPort = {
  render: () => Promise.reject(new Error('not rendered in this test')),
};

describe('SS-PLAT-377 documents.invoice_pdf only with a configured renderer [T-0392]', () => {
  it('SS-PLAT-377 no LF_CHROMIUM_EXECUTABLE_PATH (unset or empty): no handler', () => {
    expect(invoicePdfHandlerFromEnv({}, { renderer })).toBeNull();
    expect(invoicePdfHandlerFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: '' }, { renderer })).toBeNull();
  });

  it('SS-PLAT-377 a configured renderer: the handler on ar.invoice.posted', () => {
    const handler = invoicePdfHandlerFromEnv(
      { LF_CHROMIUM_EXECUTABLE_PATH: '/usr/lib/chromium/chromium' },
      { renderer },
    );
    expect(handler?.name).toBe(INVOICE_PDF_HANDLER);
    expect(handler?.topics).toEqual([INVOICE_POSTED]);
  });

  it('SS-PLAT-377 a malformed path is refused at start, as the renderer does', () => {
    expect(() =>
      invoicePdfHandlerFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: 'chromium' }, { renderer }),
    ).toThrow(/LF_CHROMIUM_EXECUTABLE_PATH/);
  });
});
