/**
 * The BAS screen's default period (T-0481, T-0457 accounting re-review 2 and 3, release
 * condition; DL-1744, DL-1745): the last full BAS period of the frequency in force.
 *
 * - "Today" is the date in the tenant's report time zone (`app.sod_report_timezone()`, default
 *   Australia/Sydney; the same day rule as lodgement recording, `bas-lodgement.ts`), never the
 *   browser's or the server's UTC date.
 * - The frequency comes from `app.tax_settings` (effective-dated from the 1st of a month,
 *   ADR-0071): monthly (calendar month), quarterly (calendar quarter), annual (1 July to 30 June).
 * - Walking back from yesterday, the first period that has ended is chosen, under the setting in
 *   force on its last day. A setting change cuts the periods at the change: the period runs from
 *   the later of its natural start and the setting's start, to the earlier of its natural end and
 *   the day before the next setting (a transitional period, accepted by `basisForPeriod`, which
 *   refuses only a change of basis inside a period).
 * - No setting in force: null (the caller opens the last calendar month, and the preparation then
 *   answers NO_TAX_SETTINGS as before).
 *
 * Reads only.
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import { BasPreparationError } from './bas-presentation.ts';
import type { BasFrequency } from './tax-settings.ts';

export interface FrequencySetting {
  /** YYYY-MM-01. */
  readonly effectiveFrom: string;
  readonly basFrequency: BasFrequency;
}

export interface BasPeriod {
  readonly from: string;
  readonly to: string;
}

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const time = (d: string) => Date.parse(`${d}T00:00:00Z`);
const addDays = (d: string, n: number) => iso(time(d) + n * DAY);
const ymd = (y: number, m: number, d: number) => iso(Date.UTC(y, m - 1, d));

/** The natural period of `frequency` that contains day `d`. */
export function basPeriodContaining(frequency: BasFrequency, d: string): BasPeriod {
  const day = new Date(time(d));
  const y = day.getUTCFullYear();
  const m = day.getUTCMonth() + 1;
  if (frequency === 'monthly') return { from: ymd(y, m, 1), to: ymd(y, m + 1, 0) };
  if (frequency === 'quarterly') {
    const q = Math.floor((m - 1) / 3) * 3 + 1;
    return { from: ymd(y, q, 1), to: ymd(y, q + 3, 0) };
  }
  const start = m >= 7 ? y : y - 1;
  return { from: ymd(start, 7, 1), to: ymd(start + 1, 6, 30) };
}

/** The last full BAS period before `today` under `settings`, or null when none is in force. */
export function lastFullBasPeriod(
  today: string,
  settings: readonly FrequencySetting[],
): (BasPeriod & { frequency: BasFrequency }) | null {
  const sorted = [...settings].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  let x = addDays(today, -1);
  // Each step moves back at least one day to an earlier period; 120 periods is ten years monthly.
  for (let i = 0; i < 120; i++) {
    const k = sorted.findLastIndex((s) => s.effectiveFrom <= x);
    const s = sorted[k];
    if (!s) return null;
    const next = sorted[k + 1];
    const natural = basPeriodContaining(s.basFrequency, x);
    const from = natural.from < s.effectiveFrom ? s.effectiveFrom : natural.from;
    const cut = next ? addDays(next.effectiveFrom, -1) : null;
    const to = cut !== null && cut < natural.to ? cut : natural.to;
    if (to === x) return { from, to, frequency: s.basFrequency };
    x = addDays(from, -1);
  }
  return null;
}

export interface BasDefaultPeriod extends BasPeriod {
  /** The frequency of that period, or null when no setting is in force (calendar month). */
  readonly frequency: BasFrequency | null;
  /** Today in the report time zone. */
  readonly today: string;
  readonly timeZone: string;
}

/**
 * The default period for a company, as of `now` (default: the current time). The company must be
 * checked by the caller (RLS hides another tenant's settings, which then reads as none).
 */
export async function basDefaultPeriod(
  trx: Transaction<Database>,
  q: { readonly companyId: string; readonly now?: Date },
): Promise<BasDefaultPeriod> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q.companyId)) {
    throw new BasPreparationError('INVALID_PERIOD', 'companyId must be a UUID');
  }
  const at = (q.now ?? new Date()).toISOString();
  const local = (
    await sql<{ today: string; time_zone: string }>`
      SELECT to_char(${at}::timestamptz AT TIME ZONE app.sod_report_timezone(), 'YYYY-MM-DD')
               AS today,
             app.sod_report_timezone() AS time_zone`.execute(trx)
  ).rows[0];
  if (!local) throw new Error('report time zone not readable');
  const settings = (
    await sql<{ effective_from: string; bas_frequency: BasFrequency }>`
      SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, bas_frequency
        FROM app.tax_settings
       WHERE company_id = ${q.companyId}::uuid AND effective_from <= ${local.today}::date
       ORDER BY effective_from`.execute(trx)
  ).rows.map((r) => ({ effectiveFrom: r.effective_from, basFrequency: r.bas_frequency }));
  const found = lastFullBasPeriod(local.today, settings);
  const period =
    found ?? basPeriodContaining('monthly', addDays(`${local.today.slice(0, 7)}-01`, -1));
  return {
    from: period.from,
    to: period.to,
    frequency: found?.frequency ?? null,
    today: local.today,
    timeZone: local.time_zone,
  };
}
