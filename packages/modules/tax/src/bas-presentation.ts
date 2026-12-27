/**
 * BAS presentation (T-0218, T-0204 AC-7, ADR-0089 addendum A R10, Approved GP-029/GP-044,
 * RQ-0206 Q1, DL-1140): the raw labels of the code-driven query (`bas.ts`) may net below zero
 * (a credit note or cancellation in a later period under the default `net` setting). The BAS has
 * no negative path: on the GST calculation worksheet a decrease of sales GST is a decreasing
 * adjustment at G18 (→ G19 → G20 = 1B) and a decrease of purchases an increasing adjustment at G7
 * (→ G8 → G9 = 1A). From the raw figures of one period at once (no cascade):
 *
 * - taxable sales T = G1 − G2 − G3 − G4 < 0 → G18 += −T, G1 := G2 + G3 + G4;
 * - 1A < 0 → 1B += −1A, 1A := 0;
 * - G10 < 0, G11 < 0 → G7 += −x, x := 0;
 * - 1B < 0 → 1A += −1B, 1B := 0.
 *
 * 1A − 1B is unchanged. A label without an adjustment line that is still negative (G2, G3, G4,
 * G13, G14, W1, W2) is refused NEGATIVE_LABEL_UNPRESENTABLE. Pure; no floating point.
 */
import { DomainError } from '@ledgerforce/shared';
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import { BAS_LABELS, type BasLabel } from './bas.ts';

export const PRESENTED_BAS_LABELS = [...BAS_LABELS, 'G7', 'G18'] as const;
export type PresentedBasLabel = (typeof PRESENTED_BAS_LABELS)[number];

export type BasPreparationErrorCode =
  | 'INVALID_BAS_LABELS'
  | 'NEGATIVE_LABEL_UNPRESENTABLE'
  | 'INVALID_PERIOD'
  | 'NO_TAX_SETTINGS'
  | 'BASIS_CHANGED_IN_PERIOD'
  // T-0499 (DL-1809, DL-1837): the settings change the basis on or before the period's end (only a
  // direct write can; a defence).
  | 'BASIS_CHANGED'
  | 'BASIS_MISMATCH';

/** BAS preparation refused; nothing is presented. */
export class BasPreparationError extends DomainError {
  declare readonly code: BasPreparationErrorCode;
}

/** One amount moved from a netted negative label to its adjustment label. */
export interface PresentationMove {
  readonly from: BasLabel;
  readonly to: 'G7' | 'G18' | '1A' | '1B';
  /** Positive, NUMERIC(19,4) text. */
  readonly amount: string;
}

export interface BasPresentation {
  readonly labels: Record<PresentedBasLabel, string>;
  readonly moves: readonly PresentationMove[];
}

const CENTS = /^-?\d+(\.\d{1,4})?$/;
const UNADJUSTABLE: readonly BasLabel[] = ['G2', 'G3', 'G4', 'G13', 'G14', 'W1', 'W2'];

const text = (v: Decimal) => Money.of(v, 'AUD').toNumericString();

/** Present raw BAS labels with no negative figure (see the module comment). */
export function presentBas(raw: Readonly<Record<BasLabel, string>>): BasPresentation {
  const r = new Map<BasLabel, Decimal>();
  for (const l of BAS_LABELS) {
    const v = raw[l];
    if (typeof v !== 'string' || !CENTS.test(v)) {
      throw new BasPreparationError('INVALID_BAS_LABELS', `${l} is not an amount: ${String(v)}`);
    }
    const d = new Decimal(v);
    if (!d.eq(d.toDecimalPlaces(2))) {
      throw new BasPreparationError('INVALID_BAS_LABELS', `${l} is not whole cents: ${v}`);
    }
    r.set(l, d);
  }
  const get = (l: BasLabel) => r.get(l) ?? new Decimal(0);

  const unpresentable = UNADJUSTABLE.filter((l) => get(l).isNegative());
  if (unpresentable.length) {
    throw new BasPreparationError(
      'NEGATIVE_LABEL_UNPRESENTABLE',
      `BAS labels ${unpresentable.map((l) => `${l} ${text(get(l))}`).join(', ')} are negative and have no adjustment line; review the period's postings`,
    );
  }

  // Each label starts from its raw figure, a negative one from nil (G1 from its GST-free part);
  // the moves then add the raw negatives to their adjustment labels (no cascade).
  const zero = new Decimal(0);
  const out = new Map<PresentedBasLabel, Decimal>(
    PRESENTED_BAS_LABELS.map((l) => [l, l === 'G7' || l === 'G18' ? zero : Decimal.max(get(l), 0)]),
  );
  const moves: PresentationMove[] = [];
  const move = (from: BasLabel, to: PresentationMove['to'], amount: Decimal) => {
    out.set(to, (out.get(to) ?? zero).plus(amount));
    moves.push({ from, to, amount: text(amount) });
  };

  const gstFree = get('G2').plus(get('G3')).plus(get('G4'));
  const taxable = get('G1').minus(gstFree);
  if (taxable.isNegative()) {
    out.set('G1', gstFree);
    move('G1', 'G18', taxable.negated());
  }
  if (get('1A').isNegative()) move('1A', '1B', get('1A').negated());
  for (const l of ['G10', 'G11'] as const) {
    if (get(l).isNegative()) move(l, 'G7', get(l).negated());
  }
  if (get('1B').isNegative()) move('1B', '1A', get('1B').negated());

  return {
    labels: Object.fromEntries(
      PRESENTED_BAS_LABELS.map((l) => [l, text(out.get(l) ?? zero)]),
    ) as Record<PresentedBasLabel, string>,
    moves,
  };
}
