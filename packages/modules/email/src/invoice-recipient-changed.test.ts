/**
 * T-0508 security review 1 L-5 (DL-1835): the RECIPIENT_CHANGED issue names every recipient up to
 * five per list and says how many more there are; its check reference comes first, so the stored
 * message (cut at 1000 characters) always keeps it.
 */
import { describeFailure } from '@ledgerforce/outbox';
import { describe, expect, it } from 'vitest';
import { InvoiceRecipientChangedError } from './invoice-email.ts';

const longDomain = (i: number) =>
  ['x' + String(i), 'a'.repeat(60), 'b'.repeat(60), 'c'.repeat(40), 'example'].join('.');
const addr = (local: string, domain: string) => [local, domain].join('@');

describe('SS-PLAT-571 the changed-recipient issue covers every recipient [T-0508 security review 1 L-5]', () => {
  it('SS-PLAT-571 seven To and six Cc: five of each named, then “and 2 more” and “and 1 more”', () => {
    const to = Array.from({ length: 7 }, (_, i) => addr(`to${String(i)}`, 'acme.example'));
    const cc = Array.from({ length: 6 }, (_, i) => addr(`cc${String(i)}`, 'acme.example'));
    const e = new InvoiceRecipientChangedError('inv-1', to, cc, 'f'.repeat(64));
    expect(e.message).toMatch(/^check f{16}: /);
    expect(e.message).toContain('and 2 more');
    expect(e.message).toContain('and 1 more');
    expect(e.message.match(/•••/g)).toHaveLength(10);
    expect(e.message).not.toContain('to0@');
  });

  it('SS-PLAT-571 very long addresses: the stored message is cut but keeps the check reference', () => {
    const to = Array.from({ length: 6 }, (_, i) => addr(`z${String(i)}`, longDomain(i)));
    const e = new InvoiceRecipientChangedError('inv-1', to, [], '0123456789abcdef'.repeat(4));
    const stored = describeFailure(e).message;
    expect(e.message.length).toBeGreaterThan(1000);
    expect(stored.length).toBeLessThanOrEqual(1000);
    expect(stored.startsWith('check 0123456789abcdef: ')).toBe(true);
  });
});
