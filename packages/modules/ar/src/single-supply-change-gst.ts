/**
 * GST of a change in the consideration of a single-supply contract whose GST is attributed
 * (T-0292; DL-1361; golden GP-060; RQ-0222 Q2; ADR-0125 amendment A1; ADR-0089 R11).
 *
 * The adjustment is the corrected GST minus the GST already attributed (GST Act s 19-50/19-55,
 * previous vs corrected GST amount): δ = round(rate × varied net) − attributed GST, by the company
 * rounding rule on one line. After any sequence of changes the GST reported on the contract is
 * therefore round(rate × final net), never the drifted sum of separately rounded changes.
 *
 * δ never runs against the direction of the change: a contract whose attributed GST drifted under
 * the earlier per-change rule could otherwise give an increase a negative GST (and break the
 * variation row's sign CHECK). δ is then 0.00 and the part left uncorrected is returned as
 * `residue` (corrected GST − attributed GST − δ), never hidden: callers refuse GST_DRIFT while it
 * is not zero and BAS preparation lists drifted contracts (T-0292 review m1, DL-1414). For a
 * contract built under this rule the residue is always 0.00 (rounding is monotone and a contract's
 * tax-code row, so its rate, never changes).
 */
import { computeTax, type TaxRounding } from '@ledgerforce/tax';
import { Decimal } from 'decimal.js';

export function changeGst(c: {
  readonly rounding: TaxRounding;
  /** Tax rate as a fraction, e.g. "0.1". */
  readonly rate: string;
  /** The varied (or final) GST-exclusive total, > 0, ≤ 2 decimals. */
  readonly variedNet: Decimal;
  /** The GST attributed on the contract so far (attribution plus posted variations). */
  readonly attributedTax: Decimal;
  /** The signed change in the net: variedNet − the previous net. */
  readonly delta: Decimal;
}): { readonly tax: Decimal; readonly residue: Decimal } {
  const corrected = new Decimal(
    computeTax({
      pricing: 'exclusive',
      rounding: c.rounding,
      lines: [{ amount: c.variedNet.toString(), rate: c.rate }],
    }).tax,
  );
  const full = corrected.minus(c.attributedTax);
  const against = c.delta.isNegative() ? full.gt(0) : full.lt(0);
  const tax = against || c.delta.isZero() ? new Decimal(0) : full;
  return { tax, residue: full.minus(tax) };
}
