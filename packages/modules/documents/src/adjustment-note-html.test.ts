/**
 * Adjustment note template (T-0293, ADR-0140 R4, RQ-0243 Finding 1): every particular of an
 * issued note — title, number, date of issue, supplier and ABN, customer, reason, the earlier
 * document adjusted, decrease net / GST / total — escaped like the invoice template.
 */
import { describe, expect, it } from 'vitest';
import { renderAdjustmentNoteHtml, type AdjustmentNoteDocument } from './adjustment-note-html.ts';

const NOTE: AdjustmentNoteDocument = {
  adjustmentNoteNo: 'CN-000007',
  issueDate: '2026-11-20',
  sourceDate: '2026-11-20',
  supplier: { legalName: 'Northwind Consulting Pty Ltd', abn: '51824753556' },
  customer: { name: 'Acme <Pty> Ltd', abn: '53004085616' },
  contractReference: 'ADJ-1',
  reason: 'Scope reduced at the customer request',
  adjusts: 'GST attributed on ADJ-1 on 2026-11-05',
  decreaseNet: '1000.0000',
  decreaseTax: '100.0000',
  decreaseGross: '1100.0000',
};

describe('Adjustment note HTML [T-0293]', () => {
  it('SS-PLAT-375 prints every particular of the issued note', () => {
    const html = renderAdjustmentNoteHtml(NOTE);
    expect(html).toMatch(/<h1>Adjustment note<\/h1>/);
    expect(html).toContain('CN-000007');
    expect(html).toMatch(/Date of issue<\/th><td>20 Nov 2026/);
    expect(html).toContain('Northwind Consulting Pty Ltd');
    expect(html).toContain('ABN 51 824 753 556');
    expect(html).toContain('Acme &lt;Pty&gt; Ltd');
    expect(html).toContain('ABN 53 004 085 616');
    expect(html).toContain('Scope reduced at the customer request');
    expect(html).toContain('GST attributed on ADJ-1 on 2026-11-05');
    expect(html).toMatch(/Decrease \(excluding GST\)<\/td><td class="amount">\$1,000\.00/);
    expect(html).toMatch(/GST<\/td><td class="amount">\$100\.00/);
    expect(html).toMatch(/Total decrease<\/td><td class="amount">\$1,100\.00/);
    expect(html).toContain('decreasing adjustment of GST of $100.00');
    expect(html).not.toMatch(/<script/i);
  });

  it('omits the ABN lines when none is held', () => {
    const html = renderAdjustmentNoteHtml({
      ...NOTE,
      supplier: { legalName: 'Northwind', abn: null },
      customer: { name: 'Acme', abn: null },
    });
    expect(html).not.toContain('ABN');
  });
});
