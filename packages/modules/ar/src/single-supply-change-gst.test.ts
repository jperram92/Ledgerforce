/**
 * SS-PLAT-301 / T-0292 — the GST of a single-supply change is the corrected GST minus the GST
 * already attributed (DL-1361, GP-060, RQ-0222 Q2; ADR-0089 R11). Pure: no database. Amounts are
 * integer cents handled as Decimal; nothing uses floating point.
 */
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { changeGst } from './single-supply-change-gst.ts';

const d = (s: string) => new Decimal(s);
const gst = (variedNet: string, attributedTax: string, delta: string, rounding = 'total_invoice') =>
  changeGst({
    rounding: rounding as 'total_invoice' | 'per_line_2dp',
    rate: '0.1',
    variedNet: d(variedNet),
    attributedTax: d(attributedTax),
    delta: d(delta),
  }).tax;
const residue = (variedNet: string, attributedTax: string, delta: string) =>
  changeGst({
    rounding: 'total_invoice',
    rate: '0.1',
    variedNet: d(variedNet),
    attributedTax: d(attributedTax),
    delta: d(delta),
  }).residue;
const text = (x: Decimal) => Money.of(x, 'XXX').toNumericString();

describe('SS-PLAT-301: change GST = round(rate × varied net) − attributed GST', () => {
  it('SS-PLAT-301 two +0.05 variations on 10,000.00 give 0.01 then 0.00 (GP-060 60a/60b), final GST 1,000.01 [T-0292]', () => {
    expect(text(gst('10000.05', '1000.00', '0.05'))).toBe('0.0100');
    expect(text(gst('10000.10', '1000.01', '0.05'))).toBe('0.0000');
  });

  it('SS-PLAT-301 a ±0.04 change on 10,000.00 has GST 0.00; GP-057 and GP-045b/c figures are unchanged [T-0292]', () => {
    expect(text(gst('10000.04', '1000.00', '0.04'))).toBe('0.0000');
    expect(text(gst('9999.96', '1000.00', '-0.04'))).toBe('0.0000');
    expect(text(gst('10500.00', '1000.00', '500.00'))).toBe('50.0000');
    expect(text(gst('9500.00', '1000.00', '-500.00'))).toBe('-50.0000');
    expect(text(gst('10200.00', '1100.00', '-800.00'))).toBe('-80.0000');
    expect(text(gst('10500.00', '1000.00', '500.00', 'per_line_2dp'))).toBe('50.0000');
  });

  it('SS-PLAT-301 a drifted attributed GST never yields GST against the direction of the change (DL-1361); the uncorrected residue is returned, not hidden (DL-1414) [T-0292]', () => {
    // 10,000.10 with 1,000.02 attributed under the old per-change rule; +0.01 → round(1,000.011)
    // = 1,000.01 would be −0.01 for an increase: the change posts 0.00 instead.
    expect(text(gst('10000.11', '1000.02', '0.01'))).toBe('0.0000');
    expect(text(gst('10000.00', '999.99', '-0.10'))).toBe('0.0000');
    expect(text(residue('10000.11', '1000.02', '0.01'))).toBe('-0.0100');
    expect(text(residue('10000.00', '999.99', '-0.10'))).toBe('0.0100');
    expect(text(residue('10000.10', '1000.02', '0'))).toBe('-0.0100');
    expect(text(residue('10000.09', '1000.02', '-0.01'))).toBe('0.0000');
    expect(text(residue('10500.00', '1000.00', '500.00'))).toBe('0.0000');
  });

  it('SS-PLAT-301 property: after any sequence of changes the attributed GST equals round(10% × final net) and each change GST has the sign of its change [T-0292]', () => {
    const tenth = (cents: Decimal) => cents.plus(5).divToInt(10); // 10 % half-up, cents ≥ 0
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 11n }),
        fc.array(fc.bigInt({ min: -(10n ** 9n), max: 10n ** 9n }), { maxLength: 8 }),
        fc.constantFrom('total_invoice', 'per_line_2dp'),
        (start, changes, rounding) => {
          let net = new Decimal(start.toString());
          let attributed = tenth(net);
          for (const c of changes) {
            const delta = new Decimal(c.toString());
            const varied = net.plus(delta);
            if (delta.isZero() || varied.lte(0)) continue;
            const g = gst(
              varied.div(100).toString(),
              attributed.div(100).toString(),
              delta.div(100).toString(),
              rounding,
            ).times(100);
            expect(g.isZero() || g.isNegative() === delta.isNegative()).toBe(true);
            expect(
              residue(
                varied.div(100).toString(),
                attributed.div(100).toString(),
                delta.div(100).toString(),
              ).isZero(),
            ).toBe(true);
            attributed = attributed.plus(g);
            net = varied;
            expect(attributed.eq(tenth(net))).toBe(true);
          }
        },
      ),
    );
  });
});
