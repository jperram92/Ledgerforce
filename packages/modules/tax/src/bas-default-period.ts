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
 * - Consecutive rows with the same frequency and GST basis are joined first, so only a real change
 *   cuts a period (accounting review 1 P2, DL-1759).
 * - A setting in force today with no period ended yet: the period in progress, flagged not ended
 *   (P1, DL-1759); it cannot be recorded before it ends.
 * - No setting in force today: the last calendar month, frequency null (the preparation then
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
  /** When given, a row with another basis cuts the period even with the same frequency. */
  readonly gstBasis?: 'cash' | 'accrual';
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

/**
 * Sorted, with consecutive rows of the same frequency and GST basis joined into the first (a row
 * saved again with the same values, or a change corrected back, cuts nothing; T-0481 accounting
 * review 1 P2, DL-1759).
 */
export function joinedSettings(settings: readonly FrequencySetting[]): FrequencySetting[] {
  const sorted = [...settings].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  return sorted.filter((s, i) => {
    const prev = sorted[i - 1];
    return !(prev && prev.basFrequency === s.basFrequency && prev.gstBasis === s.gstBasis);
  });
}

/** The period of the (joined) setting `k` that holds day `x`, cut at the setting's bounds. */
function periodAt(joined: readonly FrequencySetting[], k: number, x: string) {
  const s = joined[k];
  if (!s) return null;
  const next = joined[k + 1];
  const natural = basPeriodContaining(s.basFrequency, x);
  const from = natural.from < s.effectiveFrom ? s.effectiveFrom : natural.from;
  const cut = next ? addDays(next.effectiveFrom, -1) : null;
  const to = cut !== null && cut < natural.to ? cut : natural.to;
  return { from, to, frequency: s.basFrequency, natural, k };
}

/** The last full BAS period before `today` under `settings`, or null when none has ended. */
export function lastFullBasPeriod(
  today: string,
  settings: readonly FrequencySetting[],
): (BasPeriod & { frequency: BasFrequency }) | null {
  const found = lastFull(today, joinedSettings(settings));
  return found ? { from: found.from, to: found.to, frequency: found.frequency } : null;
}

function lastFull(today: string, joined: readonly FrequencySetting[]) {
  let x = addDays(today, -1);
  // Each step moves back at least one day to an earlier period; 120 periods is ten years monthly.
  for (let i = 0; i < 120; i++) {
    const p = periodAt(
      joined,
      joined.findLastIndex((s) => s.effectiveFrom <= x),
      x,
    );
    if (!p) return null;
    if (p.to === x) return p;
    x = addDays(p.from, -1);
  }
  return null;
}

/**
 * T-0503 (T-0481 accounting review 1 check 2, DL-1767): the oldest BAS period that has ended
 * and has no recorded lodgement on any of its days, or null. The periods are those of
 * `defaultBasPeriod` (joined settings, cut at a real change), walked back from the last full one to
 * the first settings row, so nothing before the company's first setting is offered: a BAS lodged
 * before LedgerForce is not recorded here, and "not recorded" does not mean "not lodged". A period
 * a recorded lodgement overlaps counts as recorded: recording it again is refused
 * (PERIOD_OVERLAPS_LODGEMENT), so a link to it would lead nowhere.
 */
export function oldestUnrecordedBasPeriod(
  today: string,
  settings: readonly FrequencySetting[],
  lodgements: readonly BasPeriod[],
): (BasPeriod & { frequency: BasFrequency }) | null {
  const joined = joinedSettings(settings);
  const recorded = (p: BasPeriod) => lodgements.some((l) => l.from <= p.to && l.to >= p.from);
  let oldest: (BasPeriod & { frequency: BasFrequency }) | null = null;
  let p = lastFull(today, joined);
  // Each step moves to the period before; 1,200 periods is a century monthly.
  for (let i = 0; p && i < 1200; i++) {
    if (!recorded(p)) oldest = { from: p.from, to: p.to, frequency: p.frequency };
    const x = addDays(p.from, -1);
    p = periodAt(
      joined,
      joined.findLastIndex((s) => s.effectiveFrom <= x),
      x,
    );
  }
  return oldest;
}

export interface DefaultBasPeriod extends BasPeriod {
  readonly frequency: BasFrequency;
  /** False for the period in progress (no period has ended yet under the settings). */
  readonly ended: boolean;
  /** True when the period is not a whole month, quarter or financial year (cut at settings). */
  readonly partOfPeriod: boolean;
  /** The day a settings change cuts the period (its first day, or the day after its last). */
  readonly settingsChangeOn: string | null;
  /** The day the first settings start, when the period is cut there. */
  readonly settingsStartOn: string | null;
}

/**
 * The screen's default (T-0481, DL-1744 corrected by DL-1759): the last full BAS period; when a
 * setting is in force today but none of its periods has ended, the period in progress (it cannot
 * be recorded until it ends: the lodgement day must be after it and not after today). Null only
 * when no setting is in force today.
 */
export function defaultBasPeriod(
  today: string,
  settings: readonly FrequencySetting[],
): DefaultBasPeriod | null {
  const joined = joinedSettings(settings);
  const k = joined.findLastIndex((s) => s.effectiveFrom <= today);
  if (k < 0) return null;
  const ended = lastFull(today, joined);
  const p = ended ?? periodAt(joined, k, today);
  if (!p) return null;
  const startCut = p.from !== p.natural.from;
  const endCut = p.to !== p.natural.to;
  const change = startCut && p.k > 0 ? p.from : endCut ? addDays(p.to, 1) : null;
  return {
    from: p.from,
    to: p.to,
    frequency: p.frequency,
    ended: ended !== null,
    partOfPeriod: startCut || endCut,
    settingsChangeOn: change,
    settingsStartOn: startCut && p.k === 0 ? p.from : null,
  };
}

export interface BasDefaultPeriod extends BasPeriod {
  /** The frequency of that period, or null when no setting is in force today (calendar month). */
  readonly frequency: BasFrequency | null;
  readonly ended: boolean;
  readonly partOfPeriod: boolean;
  readonly settingsChangeOn: string | null;
  readonly settingsStartOn: string | null;
  /** Today in the report time zone. */
  readonly today: string;
  readonly timeZone: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Today in the report time zone, and every settings row of the company (later ones included). */
async function basContext(trx: Transaction<Database>, companyId: string, now: Date | undefined) {
  if (!UUID_RE.test(companyId)) {
    throw new BasPreparationError('INVALID_PERIOD', 'companyId must be a UUID');
  }
  const at = (now ?? new Date()).toISOString();
  const local = (
    await sql<{ today: string; time_zone: string }>`
      SELECT to_char(${at}::timestamptz AT TIME ZONE app.sod_report_timezone(), 'YYYY-MM-DD')
               AS today,
             app.sod_report_timezone() AS time_zone`.execute(trx)
  ).rows[0];
  if (!local) throw new Error('report time zone not readable');
  // Every row, later ones included: a change already saved for a later month ends the period in
  // progress early.
  const settings = (
    await sql<{
      effective_from: string;
      bas_frequency: BasFrequency;
      gst_basis: 'cash' | 'accrual';
    }>`
      SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, bas_frequency, gst_basis
        FROM app.tax_settings
       WHERE company_id = ${companyId}::uuid
       ORDER BY effective_from`.execute(trx)
  ).rows.map((r) => ({
    effectiveFrom: r.effective_from,
    basFrequency: r.bas_frequency,
    gstBasis: r.gst_basis,
  }));
  return { local, settings };
}

/**
 * The default period for a company, as of `now` (default: the current time). The company must be
 * checked by the caller (RLS hides another tenant's settings, which then reads as none).
 */
export async function basDefaultPeriod(
  trx: Transaction<Database>,
  q: { readonly companyId: string; readonly now?: Date },
): Promise<BasDefaultPeriod> {
  const { local, settings } = await basContext(trx, q.companyId, q.now);
  const found = defaultBasPeriod(local.today, settings);
  if (found) return { ...found, today: local.today, timeZone: local.time_zone };
  const month = basPeriodContaining('monthly', addDays(`${local.today.slice(0, 7)}-01`, -1));
  return {
    ...month,
    frequency: null,
    ended: true,
    partOfPeriod: false,
    settingsChangeOn: null,
    settingsStartOn: null,
    today: local.today,
    timeZone: local.time_zone,
  };
}

/**
 * T-0503 (DL-1767): the oldest BAS period of the company not recorded as lodged in LedgerForce,
 * as of `now`, with today in the report time zone (see `oldestUnrecordedBasPeriod`). Reads only;
 * the caller checks the company (another tenant's reads as none).
 */
export async function basOldestUnrecordedPeriod(
  trx: Transaction<Database>,
  q: { readonly companyId: string; readonly now?: Date },
): Promise<{
  readonly period: (BasPeriod & { frequency: BasFrequency }) | null;
  readonly today: string;
  readonly timeZone: string;
}> {
  const { local, settings } = await basContext(trx, q.companyId, q.now);
  const lodgements = (
    await sql<{ period_from: string; period_to: string }>`
      SELECT to_char(period_from, 'YYYY-MM-DD') AS period_from,
             to_char(period_to, 'YYYY-MM-DD') AS period_to
        FROM app.bas_lodgement
       WHERE company_id = ${q.companyId}::uuid`.execute(trx)
  ).rows.map((r) => ({ from: r.period_from, to: r.period_to }));
  return {
    period: oldestUnrecordedBasPeriod(local.today, settings, lodgements),
    today: local.today,
    timeZone: local.time_zone,
  };
}
