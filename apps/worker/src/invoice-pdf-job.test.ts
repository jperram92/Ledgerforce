/**
 * SS-PLAT-377 (T-0392, DL-1474, ADR-0136 amendment 1): the worker image ships no Chromium, so the
 * `documents.invoice_pdf` outbox handler is registered only when a renderer is configured
 * (LF_CHROMIUM_EXECUTABLE_PATH). Unregistered, `ar.invoice.posted` deliveries record no handler
 * instead of failing into Sync issues.
 */
import { INVOICE_POSTED } from '@ledgerforce/ar';
import { PdfRenderer, type PdfRenderPort } from '@ledgerforce/documents';
import type { EmailSender } from '@ledgerforce/email';
import { describe, expect, it } from 'vitest';
import {
  INVOICE_PDF_HANDLER,
  invoiceHandlersFromEnv,
  invoicePdfHandlerFromEnv,
} from './invoice-pdf-job.ts';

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

/**
 * SS-PLAT-379 (T-0408, security review L-2, DL-1514): the invoice email renders the same PDF, so it
 * is gated like the PDF job. Without a configured renderer neither handler is registered and no
 * renderer is created; posted invoices are then delivered to no PDF or invoice-email handler instead
 * of failing at browser launch, retrying for 6 h and dead-lettering into Sync issues.
 */
describe('SS-PLAT-379 the invoice email is gated like the PDF job [T-0408]', () => {
  const sender: EmailSender = { send: () => Promise.reject(new Error('not sent in this test')) };

  it('SS-PLAT-379 no renderer configured: no renderer, no PDF handler, no invoice email, with or without SMTP', () => {
    for (const env of [{}, { LF_CHROMIUM_EXECUTABLE_PATH: '' }]) {
      for (const s of [sender, null]) {
        const r = invoiceHandlersFromEnv(env, { sender: s });
        expect(r.renderer).toBeNull();
        expect(r.handlers).toEqual([]);
      }
    }
  });

  it('SS-PLAT-379 a configured renderer: the PDF job, then the invoice email when SMTP is set', async () => {
    const env = { LF_CHROMIUM_EXECUTABLE_PATH: '/usr/lib/chromium/chromium' };
    const withSmtp = invoiceHandlersFromEnv(env, { sender });
    expect(withSmtp.renderer).toBeInstanceOf(PdfRenderer);
    expect(withSmtp.handlers.map((h) => h.name)).toEqual([
      INVOICE_PDF_HANDLER,
      'email.invoice_posted',
    ]);
    const noSmtp = invoiceHandlersFromEnv(env, { sender: null });
    expect(noSmtp.handlers.map((h) => h.name)).toEqual([INVOICE_PDF_HANDLER]);
    await withSmtp.renderer?.close();
    await noSmtp.renderer?.close();
  });

  it('SS-PLAT-379 a malformed or writable renderer path is refused at start', () => {
    for (const bad of ['chromium', '/tmp/chrome']) {
      expect(() =>
        invoiceHandlersFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: bad }, { sender }),
      ).toThrow(/LF_CHROMIUM_EXECUTABLE_PATH/);
    }
  });
});
