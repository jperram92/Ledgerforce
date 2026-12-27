/**
 * SS-PLAT-572 (T-0475, RQ-0269, DL-1813) — the lodged form of BAS labels, written before the code
 * (RED). Code follows once T-0464 is merged.
 *
 * - Whole dollars: the presented amount with the cents left out, never rounded up, never negative.
 * - `differsInLodgedForm` is the one comparison that the T-0464 statements and the T-0465
 *   after-lodgement differences both use. Two figures differ only when their whole dollars differ,
 *   so a difference below the whole dollar raises no warning. A figure rounded up instead of
 *   truncated is a different figure on the form.
 * - `centsIn`: labels a person entered with cents. The page asks about them and never cuts them
 *   silently.
 * - `netAsLodged`: what is owed to or refunded by the ATO from the whole-dollar 1A and 1B, beside
 *   the same from the cents, and the cents left out.
 */
import { describe, expect, it } from 'vitest';
import {
  centsIn,
  differsInLodgedForm,
  lodgedForm,
  netAsLodged,
  wholeDollars,
} from './bas-lodged-form.ts';
import { PRESENTED_BAS_LABELS, type PresentedBasLabel } from './bas-presentation.ts';

const presented = (over: Partial<Record<PresentedBasLabel, string>>) =>
  Object.fromEntries(PRESENTED_BAS_LABELS.map((l) => [l, over[l] ?? '0.0000'])) as Record<
    PresentedBasLabel,
    string
  >;

describe('SS-PLAT-572 lodged form: whole dollars, cents left out, never negative [T-0475]', () => {
  it('drops the cents and never rounds up', () => {
    expect(wholeDollars('825.1100')).toBe('825.0000');
    expect(wholeDollars('825.9900')).toBe('825.0000');
    expect(wholeDollars('0.9900')).toBe('0.0000');
    expect(wholeDollars('75.0000')).toBe('75.0000');
    expect(wholeDollars('0')).toBe('0.0000');
  });

  it('refuses a negative or malformed amount: presented labels are never negative', () => {
    expect(() => wholeDollars('-0.0100')).toThrow(/negative/);
    expect(() => wholeDollars('12.3.4')).toThrow();
  });

  it('turns every presented label, G7 and G18 included, into its lodged form', () => {
    // The reviewer's example (T-0457 review 1 M2): reported at 1B 75.01 and G18 825.11.
    const out = lodgedForm(presented({ G18: '825.1100', '1B': '75.0100', G1: '1100.5000' }));
    expect(Object.keys(out).sort()).toEqual([...PRESENTED_BAS_LABELS].sort());
    expect(out.G18).toBe('825.0000');
    expect(out['1B']).toBe('75.0000');
    expect(out.G1).toBe('1100.0000');
    expect(out.G7).toBe('0.0000');
  });
});

describe('SS-PLAT-572 one comparison for T-0464 and T-0465: differences below the whole dollar raise nothing [T-0475]', () => {
  it('equal on the form when the whole dollars are equal', () => {
    expect(differsInLodgedForm('825.0000', '825.1100')).toBe(false);
    expect(differsInLodgedForm('825.9900', '825.0100')).toBe(false);
    expect(differsInLodgedForm('0.0000', '0.9900')).toBe(false);
  });

  it('different on the form when the whole dollars differ, a figure rounded up included', () => {
    expect(differsInLodgedForm('826.0000', '825.9900')).toBe(true);
    expect(differsInLodgedForm('824.0000', '825.0000')).toBe(true);
  });
});

describe('SS-PLAT-572 entered figures with cents are asked about, not cut [T-0475]', () => {
  it('names the labels entered with cents, in label order', () => {
    expect(centsIn({ G1: '1100.50', '1A': '100', '1B': '75.01' })).toEqual(['G1', '1B']);
    expect(centsIn({ G1: '1100', '1A': '100.00' })).toEqual([]);
  });
});

describe('SS-PLAT-572 what is owed to the ATO, as lodged and in cents [T-0475]', () => {
  it('payable: whole-dollar 1A less whole-dollar 1B, and the cents left out', () => {
    // 1A 1,234.56 and 1B 456.78: lodged 1,234 − 456 = 778 payable; the cents give 777.78, so the
    // whole-dollar BAS asks for 0.22 more than the GST accounts hold.
    expect(netAsLodged({ '1A': '1234.5600', '1B': '456.7800' })).toEqual({
      lodged1A: '1234.0000',
      lodged1B: '456.0000',
      netLodged: '778.0000',
      netPrepared: '777.7800',
      centsLeftOut: '0.2200',
      direction: 'payable',
    });
  });

  it('refund: 1B over 1A', () => {
    expect(netAsLodged({ '1A': '100.9900', '1B': '250.0100' })).toEqual({
      lodged1A: '100.0000',
      lodged1B: '250.0000',
      netLodged: '-150.0000',
      netPrepared: '-149.0200',
      centsLeftOut: '-0.9800',
      direction: 'refund',
    });
  });

  it('nothing owed', () => {
    expect(netAsLodged({ '1A': '0.4000', '1B': '0.3000' }).direction).toBe('nil');
  });
});
