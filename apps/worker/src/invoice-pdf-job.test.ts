/**
 * SS-PLAT-377 (T-0392, DL-1474, ADR-0136 amendment 1): the worker image ships no Chromium, so the
 * `documents.invoice_pdf` outbox handler is registered only when a renderer is configured
 * (LF_CHROMIUM_EXECUTABLE_PATH). Unregistered, `ar.invoice.posted` deliveries record no handler
 * instead of failing into Sync issues.
 */
import { INVOICE_POSTED } from '@ledgerforce/ar';
import {
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  PdfRenderer,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import type { EmailSender } from '@ledgerforce/email';
import { describe, expect, it } from 'vitest';
import {
  INVOICE_PDF_HANDLER,
  INVOICE_PDF_REQUEST_HANDLER,
  invoiceHandlersFromEnv,
  invoicePdfHandlerFromEnv,
} from './invoice-pdf-job.ts';

const renderer: PdfRenderPort = {
  render: () => Promise.reject(new Error('not rendered in this test')),
};
const outbox = { publish: () => Promise.reject(new Error('not published in this test')) };

describe('SS-PLAT-377 documents.invoice_pdf only with a configured renderer [T-0392]', () => {
  it('SS-PLAT-377 no LF_CHROMIUM_EXECUTABLE_PATH (unset or empty): no handler', () => {
    expect(invoicePdfHandlerFromEnv({}, { renderer, outbox })).toBeNull();
    expect(
      invoicePdfHandlerFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: '' }, { renderer, outbox }),
    ).toBeNull();
  });

  // T-0390 (DL-1572): the PDF handler moved from ar.invoice.posted to the render request event,
  // which the outbox routes to the render queue; the scenario's intent (only with a renderer) holds.
  it('SS-PLAT-377 a configured renderer: the handler on the render request (T-0390: was ar.invoice.posted)', () => {
    const handler = invoicePdfHandlerFromEnv(
      { LF_CHROMIUM_EXECUTABLE_PATH: '/usr/lib/chromium/chromium' },
      { renderer, outbox },
    );
    expect(handler?.name).toBe(INVOICE_PDF_HANDLER);
    expect(handler?.topics).toEqual([INVOICE_PDF_REQUESTED]);
  });

  it('SS-PLAT-377 a malformed path is refused at start, as the renderer does', () => {
    expect(() =>
      invoicePdfHandlerFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: 'chromium' }, { renderer, outbox }),
    ).toThrow(/LF_CHROMIUM_EXECUTABLE_PATH/);
  });
});

/**
 * SS-PLAT-379 (T-0408, security review L-2, DL-1514): the invoice email renders the same PDF, so it
 * is gated like the PDF job. Without a configured renderer neither handler is registered and no
 * renderer is created; posted invoices are then delivered to no PDF or invoice-email handler instead
 * of failing at browser launch, retrying for 6 h and dead-lettering into Sync issues.
 */
/**
 * T-0501 security review M3 (DL-1795): the payment-link handlers are registered by every worker,
 * with or without SMTP or a Stripe key, after the render chain. Without a key no Stripe call is
 * made (prepare answers `unavailable`; a switch-off becomes a Sync issue).
 */
const LINK_HANDLERS: [string, string[]][] = [
  ['stripe.payment_link_prepare', ['stripe.payment_link.requested']],
  ['stripe.payment_link_check', ['stripe.payment_link.check']],
  ['stripe.payment_link_switch_off', ['stripe.payment_link.switch_off']],
  ['stripe.payment_link_posted', ['ledger.entry.posted']],
];
const LINK_HANDLER_NAMES = LINK_HANDLERS.map(([name]) => name);

describe('SS-PLAT-379 the invoice email is gated like the PDF job [T-0408]', () => {
  const sender: EmailSender = { send: () => Promise.reject(new Error('not sent in this test')) };

  // T-0390 (DL-1575, revisits DL-1514): the invoice email no longer renders; it follows the stored
  // PDF (documents.invoice_pdf.stored). With SMTP it is registered with or without a renderer, and
  // without a renderer no PDF is stored, so no invoice email is sent and nothing dead-letters — the
  // scenario's outcome holds; only the email handler's registration changed.
  it('SS-PLAT-379 no renderer configured: no renderer, no PDF request or PDF handler; the stored-PDF email only with SMTP', () => {
    for (const env of [{}, { LF_CHROMIUM_EXECUTABLE_PATH: '' }]) {
      const withSmtp = invoiceHandlersFromEnv(env, { sender, outbox });
      expect(withSmtp.renderer).toBeNull();
      expect(withSmtp.handlers.map((h) => [h.name, h.topics])).toEqual([
        ['email.invoice_posted', [INVOICE_PDF_STORED]],
        ...LINK_HANDLERS,
      ]);
      const noSmtp = invoiceHandlersFromEnv(env, { sender: null, outbox });
      expect(noSmtp.renderer).toBeNull();
      expect(noSmtp.handlers.map((h) => [h.name, h.topics])).toEqual(LINK_HANDLERS);
    }
  });

  it('SS-PLAT-379 a configured renderer: the PDF request, the PDF job, then the invoice email when SMTP is set', async () => {
    const env = { LF_CHROMIUM_EXECUTABLE_PATH: '/usr/lib/chromium/chromium' };
    const withSmtp = invoiceHandlersFromEnv(env, { sender, outbox });
    expect(withSmtp.renderer).toBeInstanceOf(PdfRenderer);
    expect(withSmtp.handlers.map((h) => h.name)).toEqual([
      INVOICE_PDF_REQUEST_HANDLER,
      INVOICE_PDF_HANDLER,
      'email.invoice_posted',
      ...LINK_HANDLER_NAMES,
    ]);
    const noSmtp = invoiceHandlersFromEnv(env, { sender: null, outbox });
    expect(noSmtp.handlers.map((h) => h.name)).toEqual([
      INVOICE_PDF_REQUEST_HANDLER,
      INVOICE_PDF_HANDLER,
      ...LINK_HANDLER_NAMES,
    ]);
    await withSmtp.renderer?.close();
    await noSmtp.renderer?.close();
  });

  it('SS-PLAT-379 a malformed or writable renderer path is refused at start', () => {
    for (const bad of ['chromium', '/tmp/chrome']) {
      expect(() =>
        invoiceHandlersFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: bad }, { sender, outbox }),
      ).toThrow(/LF_CHROMIUM_EXECUTABLE_PATH/);
    }
  });
});

/**
 * SS-PLAT-411 (T-0390, RQ-0249 F2/F3, DL-1572): the chain that takes rendering off the outbox
 * consumer. ar.invoice.posted → `documents.invoice_pdf_request` (cheap, on outbox.deliver) →
 * documents.invoice_pdf.requested (outbox.render) → `documents.invoice_pdf` (render + store) →
 * documents.invoice_pdf.stored → `email.invoice_posted` (attaches the stored PDF, never renders).
 */
describe('SS-PLAT-411 handler topics of the render chain [T-0390]', () => {
  it('SS-PLAT-411 each handler listens to the previous step of the chain', () => {
    const env = { LF_CHROMIUM_EXECUTABLE_PATH: '/usr/lib/chromium/chromium' };
    const sender: EmailSender = { send: () => Promise.reject(new Error('not sent')) };
    const r = invoiceHandlersFromEnv(env, { sender, outbox });
    expect(r.handlers.map((h) => [h.name, h.topics])).toEqual([
      [INVOICE_PDF_REQUEST_HANDLER, [INVOICE_POSTED]],
      [INVOICE_PDF_HANDLER, [INVOICE_PDF_REQUESTED]],
      ['email.invoice_posted', [INVOICE_PDF_STORED]],
      ...LINK_HANDLERS,
    ]);
    return r.renderer?.close();
  });
});
