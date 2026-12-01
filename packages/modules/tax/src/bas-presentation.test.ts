/**
 * SS-PLAT-230: BAS preparation never presents a negative label (T-0218, T-0204 AC-7, review
 * finding 11, ADR-0089 addendum A R10, Approved GP-029/GP-044, RQ-0206 Q1, DL-1140).
 *
 * A netted negative taxable-sales amount (G1 − G2 − G3 − G4) is presented as a decreasing
 * adjustment at G18 and its negative GST at 1B; a netted negative G10/G11 at G7 and its negative
 * 1B at 1A. 1A − 1B (the amount payable) is unchanged. A label with no adjustment line (G2, G3,
 * G4, G13, G14, W1, W2) that is still negative is refused, never clamped.
 */
import fc from 'fast-check';
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { BAS_LABELS, type BasLabel } from './bas.ts';
import { PRESENTED_BAS_LABELS, presentBas, type PresentedBasLabel } from './bas-presentation.ts';

const zero = Object.fromEntries(BAS_LABELS.map((l) => [l, '0.0000'])) as Record<BasLabel, string>;
const raw = (v: Partial<Record<BasLabel, string>>) => ({ ...zero, ...v });
const presented = (v: Partial<Record<PresentedBasLabel, string>>) =>
  Object.fromEntries(PRESENTED_BAS_LABELS.map((l) => [l, v[l] ?? '0.0000']));

const refusal = (f: () => unknown) => {
  try {
    f();
    return { code: 'accepted', message: '' };
  } catch (e) {
    return e as { code: string; message: string };
  }
};

describe('SS-PLAT-230: BAS preparation presents netted negatives as adjustments, never as negative labels', () => {
  it('SS-PLAT-230 GP-044a alone in a period (G1 −11,000.00, 1A −1,000.00) is presented as G18 11,000.00 and 1B 1,000.00 with G1 and 1A nil [T-0218]', () => {
    const p = presentBas(raw({ G1: '-11000.0000', '1A': '-1000.0000' }));
    expect(p.labels).toEqual(presented({ G18: '11000.0000', '1B': '1000.0000' }));
    expect(p.moves).toEqual([
      { from: 'G1', to: 'G18', amount: '11000.0000' },
      { from: '1A', to: '1B', amount: '1000.0000' },
    ]);
  });

  it('SS-PLAT-230 GP-029 credit note alone in a later period (G1 −220.00, 1A −20.00) is presented as the ato_adjustment figures: 1B 20.00, worksheet G18 220.00 [T-0218]', () => {
    const p = presentBas(raw({ G1: '-220.0000', '1A': '-20.0000' }));
    expect(p.labels).toEqual(presented({ G18: '220.0000', '1B': '20.0000' }));
  });

  it('SS-PLAT-230 only the taxable part of G1 moves: GST-free and input-taxed sales stay in G1 [T-0218]', () => {
    // 5,000.00 exports (G2) + 1,000.00 input taxed (G4) and a taxable net decrease of 11,000.00.
    const p = presentBas(
      raw({ G1: '-5000.0000', G2: '5000.0000', G4: '1000.0000', '1A': '-1000.0000' }),
    );
    expect(p.labels).toEqual(
      presented({
        G1: '6000.0000',
        G2: '5000.0000',
        G4: '1000.0000',
        G18: '11000.0000',
        '1B': '1000.0000',
      }),
    );
    expect(p.moves).toEqual([
      { from: 'G1', to: 'G18', amount: '11000.0000' },
      { from: '1A', to: '1B', amount: '1000.0000' },
    ]);
  });

  it('SS-PLAT-230 positive taxable sales with GST-free sales larger than a taxable decrease leave G1 unchanged; positive labels pass through [T-0218]', () => {
    const r = raw({
      G1: '11000.0000',
      G2: '2000.0000',
      G11: '550.0000',
      '1A': '900.0000',
      '1B': '50.0000',
    });
    const p = presentBas(r);
    expect(p.labels).toEqual(presented(r));
    expect(p.moves).toEqual([]);
  });

  it('SS-PLAT-230 purchases netted below zero (supplier credit notes) are presented at G7 and their GST at 1A, added to sales GST already there [T-0218]', () => {
    const p = presentBas(
      raw({
        G1: '1100.0000',
        '1A': '100.0000',
        G10: '-2200.0000',
        G11: '-330.0000',
        '1B': '-230.0000',
      }),
    );
    expect(p.labels).toEqual(presented({ G1: '1100.0000', G7: '2530.0000', '1A': '330.0000' }));
    expect(p.moves).toEqual([
      { from: 'G10', to: 'G7', amount: '2200.0000' },
      { from: 'G11', to: 'G7', amount: '330.0000' },
      { from: '1B', to: '1A', amount: '230.0000' },
    ]);
  });

  it('SS-PLAT-230 both sides negative: each moves from the raw figures, no cascade [T-0218]', () => {
    const p = presentBas(
      raw({ G1: '-1100.0000', '1A': '-100.0000', G11: '-550.0000', '1B': '-50.0000' }),
    );
    expect(p.labels).toEqual(
      presented({ G7: '550.0000', G18: '1100.0000', '1A': '50.0000', '1B': '100.0000' }),
    );
  });

  it.each(['G2', 'G3', 'G4', 'G13', 'G14', 'W1', 'W2'] as const)(
    'SS-PLAT-230 a negative %s has no adjustment line: refused NEGATIVE_LABEL_UNPRESENTABLE naming it [T-0218]',
    (label) => {
      const e = refusal(() => presentBas(raw({ [label]: '-10.0000', G1: '100.0000' })));
      expect(e.code).toBe('NEGATIVE_LABEL_UNPRESENTABLE');
      expect(e.message).toContain(label);
    },
  );

  it('SS-PLAT-230 a label that is not whole cents or not a number is refused INVALID_BAS_LABELS [T-0218]', () => {
    expect(refusal(() => presentBas(raw({ G1: '1.001' }))).code).toBe('INVALID_BAS_LABELS');
    expect(refusal(() => presentBas(raw({ G1: 'abc' }))).code).toBe('INVALID_BAS_LABELS');
  });
});

const num = (v: Decimal) => Money.of(v, 'AUD').toNumericString();
const d = (v: string | undefined) => new Decimal(v ?? '0');

/** Cents in [-max, max] as NUMERIC(19,4) text. */
const cents = (max: number) =>
  fc.integer({ min: -max, max }).map((c) => num(new Decimal(c).div(100)));
const nonNeg = (max: number) =>
  fc.integer({ min: 0, max }).map((c) => num(new Decimal(c).div(100)));

/** Raw labels as the query can produce them: G1..1B any sign, the rest non-negative. */
const rawLabels = fc
  .record({
    taxable: cents(10_000_000),
    G2: nonNeg(1_000_000),
    G3: nonNeg(1_000_000),
    G4: nonNeg(1_000_000),
    G10: cents(1_000_000),
    G11: cents(1_000_000),
    G13: nonNeg(1_000_000),
    G14: nonNeg(1_000_000),
    '1A': cents(1_000_000),
    '1B': cents(1_000_000),
    W1: nonNeg(1_000_000),
    W2: nonNeg(1_000_000),
  })
  .map(({ taxable, ...r }) => ({
    ...r,
    G1: num(new Decimal(taxable).plus(r.G2).plus(r.G3).plus(r.G4)),
  })) as fc.Arbitrary<Record<BasLabel, string>>;

describe('SS-PLAT-230: presentation invariants (fast-check, default runs)', () => {
  it('SS-PLAT-230 every presented label is ≥ 0; 1A − 1B is unchanged; G1 − G18 and G10 + G11 − G7 equal the raw figures; GST-free labels unchanged [T-0218]', () => {
    fc.assert(
      fc.property(rawLabels, (r) => {
        const p = presentBas(r).labels;
        for (const l of PRESENTED_BAS_LABELS) expect(d(p[l]).gte(0), l).toBe(true);
        expect(
          d(p['1A'])
            .minus(d(p['1B']))
            .eq(d(r['1A']).minus(d(r['1B']))),
        ).toBe(true);
        expect(d(p.G1).minus(d(p.G18)).eq(d(r.G1))).toBe(true);
        expect(
          d(p.G10)
            .plus(d(p.G11))
            .minus(d(p.G7))
            .eq(d(r.G10).plus(d(r.G11))),
        ).toBe(true);
        for (const l of ['G2', 'G3', 'G4', 'G13', 'G14', 'W1', 'W2'] as const) {
          expect(p[l]).toBe(r[l]);
        }
      }),
    );
  });

  it('SS-PLAT-230 labels already non-negative are presented unchanged with no moves [T-0218]', () => {
    fc.assert(
      fc.property(rawLabels, (r0) => {
        const r = Object.fromEntries(
          Object.entries(r0).map(([k, v]) => [k, num(new Decimal(v).abs())]),
        ) as Record<BasLabel, string>;
        // Keep G1 ≥ G2 + G3 + G4 so the taxable part is not negative.
        r.G1 = num(d(r.G1).plus(d(r.G2)).plus(d(r.G3)).plus(d(r.G4)));
        const p = presentBas(r);
        expect(p.moves).toEqual([]);
        expect(p.labels).toEqual(presented(r));
      }),
    );
  });
});
