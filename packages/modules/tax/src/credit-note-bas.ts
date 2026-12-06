/**
 * `credit_note_bas` coding rule (T-0283, ADR-0124 R2–R4, RQ-0212, golden GP-058, DL-1200…DL-1204).
 *
 * The company setting (`app.tax_settings.credit_note_bas`, effective-dated with the GST basis and
 * BAS frequency, ADR-0071) chooses how a sales adjustment is reported:
 * - `net` (default, GP-029): the adjustment keeps its taxable code and nets into G1/1A;
 * - `ato_adjustment`: when the adjusted GST was attributed in an earlier BAS period, the coded
 *   base line and the GST collected line both carry GST-ADJ, so the code-driven BAS query reports
 *   the GST line at 1B (decrease) or 1A (increase) and leaves G1 unchanged (GP-058).
 *
 * `adjustmentCoding` returns the GST-ADJ tax code id when all hold on the event date: the setting
 * in force is `ato_adjustment`, the basis in force is `accrual`, and `attributedOn` is before the
 * first day of the BAS period containing the event (frequency in force that day). Otherwise null:
 * the caller codes the Approved taxable lines unchanged. No settings in force → the default `net`.
 * Reads only; posts nothing.
 */
import type { Database } from '@ledgerforce/db';
import type { Transaction } from 'kysely';
import { taxCodeIdOn } from './tax-codes.ts';
import { TaxSettingsError, taxSettingsOf, type BasFrequency } from './tax-settings.ts';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const isDate = (d: string) =>
  DATE.test(d) &&
  !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) &&
  new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);

const ymd = (y: number, m: number, d: number) =>
  `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** Last day of month `m` (1–12) of year `y`. */
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/**
 * The BAS period containing `date`: calendar month; ATO quarters (Jul–Sep, Oct–Dec, Jan–Mar,
 * Apr–Jun); annual = financial year 1 July – 30 June.
 */
export function basPeriodOf(date: string, frequency: BasFrequency): { from: string; to: string } {
  if (!isDate(date)) throw new RangeError(`not a date (YYYY-MM-DD): ${date}`);
  const y = Number.parseInt(date.slice(0, 4), 10);
  const m = Number.parseInt(date.slice(5, 7), 10);
  if (frequency === 'monthly') return { from: ymd(y, m, 1), to: ymd(y, m, lastDay(y, m)) };
  if (frequency === 'quarterly') {
    const start = m - ((m - 1) % 3);
    return { from: ymd(y, start, 1), to: ymd(y, start + 2, lastDay(y, start + 2)) };
  }
  if (frequency === 'annual') {
    const fy = m >= 7 ? y : y - 1;
    return { from: ymd(fy, 7, 1), to: ymd(fy + 1, 6, 30) };
  }
  throw new RangeError(`unknown BAS frequency ${String(frequency)}`);
}

export interface AdjustmentCodingQuery {
  readonly companyId: string;
  /** Date of the adjustment event (credit note, cancellation, refund, final invoice, variation). */
  readonly eventDate: string;
  /**
   * Date the adjusted GST was attributed: the credited invoice's entry date (the earlier of it and
   * the contract's attribution for the final invoice of a single supply, GP-059); single-supply
   * documents: the contract's attribution.
   */
  readonly attributedOn: string;
}

/** The GST-ADJ tax code id for this adjustment, or null for the Approved taxable coding. */
export async function adjustmentCoding(
  trx: Transaction<Database>,
  q: AdjustmentCodingQuery,
): Promise<string | null> {
  if (!isDate(q.eventDate) || !isDate(q.attributedOn)) {
    throw new TaxSettingsError('INVALID_TAX_SETTINGS', 'eventDate and attributedOn are YYYY-MM-DD');
  }
  if (q.attributedOn > q.eventDate) {
    throw new TaxSettingsError(
      'INVALID_TAX_SETTINGS',
      `the adjusted GST is attributed (${q.attributedOn}) after the adjustment (${q.eventDate})`,
    );
  }
  const s = await taxSettingsOf(trx, q.companyId, q.eventDate);
  if (!s || s.creditNoteBas !== 'ato_adjustment' || s.gstBasis !== 'accrual') return null;
  if (q.attributedOn >= basPeriodOf(q.eventDate, s.basFrequency).from) return null;
  const id = await taxCodeIdOn(trx, q.companyId, 'GST-ADJ', q.eventDate);
  if (!id) {
    throw new TaxSettingsError(
      'ADJUSTMENT_CODE_NOT_IN_FORCE',
      `credit_note_bas = ato_adjustment needs tax code GST-ADJ in force on ${q.eventDate}; add the standard tax codes`,
    );
  }
  return id;
}
