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
import { holdBasRecordingFence, type Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import { taxCodeIdOn } from './tax-codes.ts';
import {
  assertTaxSettingsShape,
  lockTaxSettings,
  TaxSettingsError,
  taxSettingsOf,
  type BasFrequency,
  type CreditNoteBas,
  type SetTaxSettings,
} from './tax-settings.ts';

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
  // T-0499 review 5 n1 (DL-1839): hold the BAS recording fence before reading the settings, as
  // contract creation does, so a first-date basis change in flight is waited for, never read stale
  // and then crossed by a GST-ADJ line (the posting holds the fence too; SHARE is re-entrant).
  await holdBasRecordingFence(trx, q.companyId);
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

/** The day after `date` (YYYY-MM-DD), by calendar arithmetic in UTC. */
const dayAfter = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/** The day before `date` (YYYY-MM-DD). */
const dayBefore = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

/** A change of credit_note_bas on `from` that does not start a BAS period of `frequency`. */
function midPeriod(
  from: string,
  frequency: BasFrequency,
  value: CreditNoteBas,
): TaxSettingsError | null {
  const period = basPeriodOf(from, frequency);
  if (period.from === from) return null;
  return new TaxSettingsError(
    'CREDIT_NOTE_BAS_NOT_PERIOD_START',
    `credit_note_bas would change to ${value} on ${from}, inside the ${frequency} BAS period ${period.from} to ${period.to}; a change must start a BAS period, so one BAS never mixes both presentations (the next period starts ${dayAfter(period.to)})`,
  );
}

/**
 * The interface rules of `credit_note_bas` (T-0298, DL-1226, RQ-0223, ADR-0131), checked by the
 * settings API before `setTaxSettings`. Throws, writes nothing:
 * - INVALID_TAX_SETTINGS for a malformed request (the same checks as setTaxSettings);
 * - CREDIT_NOTE_BAS_NEEDS_ACCRUALS when the value the row would hold (named, or kept from the one
 *   in force on effectiveFrom) is `ato_adjustment` on the cash basis, where adjustmentCoding
 *   ignores it;
 * - CREDIT_NOTE_BAS_NOT_PERIOD_START when the row changes the value in force the day before (`net`
 *   before any row) but does not start a BAS period of its own frequency, or when it would make
 *   the next later row such a change.
 * `setTaxSettings` itself keeps accepting these rows (the coding rule makes them harmless; the
 * Approved-golden tests store them on purpose).
 * It first takes the company's tax-settings lock (lockTaxSettings, T-0357), held to the end of the
 * transaction, so a concurrent save of the same company cannot slip in between this check and the
 * caller's setTaxSettings.
 */
export async function creditNoteBasRefusal(
  trx: Transaction<Database>,
  s: SetTaxSettings,
): Promise<void> {
  assertTaxSettingsShape(s);
  await lockTaxSettings(trx, s.companyId);
  const value: CreditNoteBas =
    s.creditNoteBas ??
    (await taxSettingsOf(trx, s.companyId, s.effectiveFrom))?.creditNoteBas ??
    'net';
  if (value === 'ato_adjustment' && s.gstBasis !== 'accrual')
    throw new TaxSettingsError(
      'CREDIT_NOTE_BAS_NEEDS_ACCRUALS',
      `credit_note_bas = ato_adjustment applies only on the accruals basis; on the cash basis choose net (from ${s.effectiveFrom})`,
    );
  const before =
    (await taxSettingsOf(trx, s.companyId, dayBefore(s.effectiveFrom)))?.creditNoteBas ?? 'net';
  if (value !== before) {
    const e = midPeriod(s.effectiveFrom, s.basFrequency, value);
    if (e) throw e;
  }
  const next = await trx
    .selectFrom('app.tax_settings')
    .select([
      sql<string>`to_char(effective_from, 'YYYY-MM-DD')`.as('effective_from'),
      'bas_frequency',
      'credit_note_bas',
    ])
    .where('company_id', '=', s.companyId)
    .where('effective_from', '>', sql<Date>`${s.effectiveFrom}::date`)
    .orderBy('effective_from')
    .limit(1)
    .executeTakeFirst();
  if (next && next.credit_note_bas !== value) {
    const e = midPeriod(next.effective_from, next.bas_frequency, next.credit_note_bas);
    if (e) throw e;
  }
}
