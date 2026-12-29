/**
 * T-0537 (SS-PLAT-589, SS-PLAT-591) and T-0124 (SS-PLAT-592): the words and the request of the
 * customer payment form. No arithmetic: amounts stay the API's decimal strings.
 */
import { describe, expect, it } from 'vitest';
import {
  bankCustomerWarning,
  itemLabel,
  localToday,
  MULTI_CUSTOMER_NOTE,
  paymentRequest,
  similarText,
  TRANSACTION_GST_NOTE,
  UNALLOCATED_NOTE,
  unallocatedNote,
} from './payment-logic.ts';
import type { OpenItem } from './client.ts';

const OPENING: OpenItem = {
  kind: 'opening',
  id: 'o1',
  document_no: 'INV-0991',
  document_date: '2026-09-15',
  due_date: '2026-10-15',
  party_id: 'p1',
  party_name: 'Acme Pty Ltd',
  amount: '1375.0000',
  open: '1375.0000',
};
const INVOICE: OpenItem = {
  ...OPENING,
  kind: 'invoice',
  id: 'i1',
  document_no: 'INV-000123',
  document_date: '2026-11-05',
};

describe('SS-PLAT-592 open items in the form [T-0124]', () => {
  it('names an invoice from the old system as such', () => {
    expect(itemLabel(OPENING)).toBe('INV-0991, from your old system, dated 15 Sept 2026');
    expect(itemLabel(INVOICE)).toBe('INV-000123, dated 5 Nov 2026');
  });
});

describe('SS-PLAT-589 the payment request [T-0537]', () => {
  const form = {
    companyId: 'c1',
    partyId: 'p1',
    date: '2026-11-20',
    amount: ' 1375.00 ',
    method: 'eft' as const,
    depositGl: 'g1',
    reference: ' INV-0991 ',
    allocations: [
      { item: OPENING, amount: '1375.00' },
      { item: INVOICE, amount: '' },
    ],
  };
  it('sends opening items as opening_item_id, invoices as invoice_id, skips empty allocations, trims', () => {
    expect(paymentRequest(form)).toEqual({
      company_id: 'c1',
      party_id: 'p1',
      receipt_date: '2026-11-20',
      amount: '1375.00',
      method: 'eft',
      deposit_to: { account_id: 'g1' },
      reference: 'INV-0991',
      allocations: [{ opening_item_id: 'o1', amount: '1375.00' }],
    });
    expect(
      paymentRequest({ ...form, allocations: [{ item: INVOICE, amount: '10' }], reference: '' }),
    ).toEqual(expect.objectContaining({ allocations: [{ invoice_id: 'i1', amount: '10' }] }));
    expect(paymentRequest({ ...form, reference: '' })).not.toHaveProperty('reference');
  });
  it('is incomplete without a customer, an account, a date or an amount of at most 2 places', () => {
    for (const over of [
      { partyId: '' },
      { depositGl: '' },
      { date: '' },
      { amount: '1.234' },
      { amount: 'x' },
      { amount: '0' },
    ])
      expect(paymentRequest({ ...form, ...over })).toBeNull();
  });
  it('today in the browser time zone', () => {
    expect(localToday(new Date(2026, 11, 29, 23, 30))).toBe('2026-12-29');
  });
});

describe('SS-PLAT-591 perhaps the same payment, and the unallocated amount [T-0537]', () => {
  it('describes a receipt that may be the same payment', () => {
    expect(
      similarText({
        id: 'r',
        receipt_no: 'R-0003',
        receipt_date: '2026-11-18',
        amount: '77.7000',
        method: 'card',
        reference: null,
        stripe: true,
        matched: false,
      }),
    ).toBe('R-0003: 77.70 received 18 Nov 2026, a card payment through Stripe.');
    expect(
      similarText({
        id: 'r',
        receipt_no: 'R-0001',
        receipt_date: '2026-11-10',
        amount: '77.7000',
        method: 'eft',
        reference: 'INV-9',
        stripe: false,
        matched: true,
      }),
    ).toBe('R-0001: 77.70 received 10 Nov 2026, reference INV-9, already matched to a bank line.');
  });
  it('explains an unallocated amount in one sentence (T-0534 section 3 words); nothing when all is allocated', () => {
    expect(unallocatedNote('200.0000')).toBe(
      '200.00 of this payment is not allocated to an invoice. GST on it is not in this BAS unless the invoice it pays is already counted: allocate it, dated the day you received it, once you know which invoice it pays.',
    );
    expect(unallocatedNote('0.0000')).toBeNull();
    expect(UNALLOCATED_NOTE).toBe(
      'Any part not allocated to an invoice stays on the customer’s account. GST on it is not in this BAS unless the invoice it pays is already counted.',
    );
  });
});

describe('SS-PLAT-590 the bank transaction page [T-0537 AC-3]', () => {
  it('says plainly what an entry without a GST code means', () => {
    expect(TRANSACTION_GST_NOTE).toBe(
      'This entry has no GST code, so it will not be in your BAS. Record customer payments as receipts and supplier costs as bills.',
    );
    expect(MULTI_CUSTOMER_NOTE).toMatch(/several customers/);
  });
  it('warns when a customer owes exactly this amount: entered as a transaction the sale counts twice', () => {
    expect(bankCustomerWarning([OPENING, { ...INVOICE, party_name: 'Beta Pty Ltd' }])).toBe(
      'This may be a customer payment: Acme Pty Ltd owes exactly this amount on INV-0991; Beta Pty Ltd on INV-000123. If it is, record it as a customer payment instead: entered here it would count the sale twice.',
    );
    expect(bankCustomerWarning([])).toBeNull();
  });
});
