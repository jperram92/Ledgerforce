/**
 * T-0501 AC-5 (T-0489 re-review N6, DL-1775): the invoice's payment-link blocks (the T-0073 link and
 * the Stripe block) write an amount in a currency other than AUD with its currency code, as the
 * email's amountText does, and never with "$". AUD keeps "$1,375.00".
 *
 * SS-PLAT-555 — USD and NZD links read "Amount due 375.00 USD" / "375.00 NZD" with no "$" in the
 *   block; AUD reads "Amount due $375.00".
 */
import { describe, expect, it } from 'vitest';
import { formatMoneyIn, renderInvoiceHtml, type InvoiceDocument } from './invoice-html.ts';

const doc: InvoiceDocument = {
  supplier: { legalName: 'Harbour Co Pty Ltd', abn: '51824753556' },
  customer: { name: 'Acme Ltd', abn: null },
  invoiceNo: 'INV-000555',
  issueDate: '2026-11-05',
  dueDate: '2026-11-19',
  currency: 'USD',
  pricing: 'exclusive',
  lines: [
    {
      description: 'Services',
      quantity: '1.0000',
      unitPrice: '1250.0000',
      taxCode: 'GST',
      net: '1250.0000',
      tax: '125.0000',
      gross: '1375.0000',
    },
  ],
  net: '1250.0000',
  tax: '125.0000',
  gross: '1375.0000',
};
const link = { url: 'https://buy.stripe.com/test_t0501', amountDue: '375.0000' };

const block = (html: string, cls: string): string => {
  const m = new RegExp(`<div class="${cls}">[\\s\\S]*?</div>`).exec(html);
  if (!m) throw new Error(`no ${cls} block`);
  return m[0];
};

describe('SS-PLAT-555 the payment-link block names a currency other than AUD [T-0501]', () => {
  it('SS-PLAT-555 the T-0073 link (no saved methods): USD reads "375.00 USD", no "$"', () => {
    const b = block(renderInvoiceHtml({ ...doc, paymentLink: link }), 'pay');
    expect(b).toContain('Amount due 375.00 USD');
    expect(b).not.toContain('$');
  });

  it('SS-PLAT-555 the Stripe block: NZD reads "375.00 NZD", no "$"', () => {
    const html = renderInvoiceHtml({
      ...doc,
      currency: 'NZD',
      acceptedPaymentMethods: ['stripe'],
      paymentLink: link,
    });
    const b = block(html, 'pay pay-stripe');
    expect(b).toContain('Amount due 375.00 NZD');
    expect(b).not.toContain('$');
  });

  it('SS-PLAT-555 AUD keeps "$375.00" in both blocks', () => {
    const aud = { ...doc, currency: 'AUD', paymentLink: link };
    expect(block(renderInvoiceHtml(aud), 'pay')).toContain('Amount due $375.00');
    expect(
      block(renderInvoiceHtml({ ...aud, acceptedPaymentMethods: ['stripe'] }), 'pay pay-stripe'),
    ).toContain('Amount due $375.00');
  });

  it('SS-PLAT-555 formatMoneyIn: "$1,375.00" for AUD, "1,375.00 USD" otherwise, cents half-up', () => {
    expect(formatMoneyIn('1375.0000', 'AUD')).toBe('$1,375.00');
    expect(formatMoneyIn('1375.0050', 'USD')).toBe('1,375.01 USD');
    expect(formatMoneyIn('-12.5000', 'NZD')).toBe('-12.50 NZD');
  });
});
