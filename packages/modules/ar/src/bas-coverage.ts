/**
 * Days not covered by a recorded BAS lodgement (T-0457 accounting re-review R1, ADR-0140
 * amendment A6, DL-1672). Pure functions, no database.
 *
 * A gap between two BASs is any day no recorded lodgement covers, whatever the BAS frequency in
 * force: periods need not line up with the setting (a quarterly company can prepare and record a
 * month; a frequency can start on the first of any month). The frequency is used only to describe
 * an uncovered range, by cutting it at the boundaries of the nominal periods (calendar month,
 * calendar quarter, 1 July financial year; calendar month when no setting is in force).
 */

export type BasFrequencySetting = 'monthly' | 'quarterly' | 'annual';

/** A date range, both ends included (YYYY-MM-DD). */
export interface DayRange {
  readonly from: string;
  readonly to: string;
}

export interface FrequencyFrom {
  /** First day the frequency is in force (a month start). */
  readonly from: string;
  readonly frequency: BasFrequencySetting;
}

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) =>
  `${String(d.getUTCFullYear())}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/** `day` moved by `n` days. */
export const addDays = (day: string, n: number): string => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
};

/** The last day of month `m` (1–12) of year `y`. */
const monthEnd = (y: number, m: number) => ymd(new Date(Date.UTC(y, m, 0)));

/** The nominal BAS period containing `day` by the frequency in force on its month. */
export function nominalPeriodOf(settings: readonly FrequencyFrom[], day: string): DayRange {
  const y = parseInt(day.slice(0, 4), 10);
  const m = parseInt(day.slice(5, 7), 10);
  const first = `${day.slice(0, 7)}-01`;
  const f = settings.filter((s) => s.from <= first).at(-1)?.frequency ?? 'monthly';
  if (f === 'quarterly') {
    const q = Math.floor((m - 1) / 3) * 3 + 1;
    return { from: `${String(y)}-${pad(q)}-01`, to: monthEnd(y, q + 2) };
  }
  if (f === 'annual') {
    const s = m >= 7 ? y : y - 1;
    return { from: `${String(s)}-07-01`, to: `${String(s + 1)}-06-30` };
  }
  return { from: first, to: monthEnd(y, m) };
}

/** The ranges of days in start..end that no lodgement covers, merged and in order. */
export function uncoveredRanges(
  start: string,
  end: string,
  lodgements: readonly DayRange[],
): DayRange[] {
  if (start > end) return [];
  const covering = lodgements
    .filter((l) => l.from <= end && l.to >= start)
    .slice()
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  const out: DayRange[] = [];
  let cursor = start;
  for (const l of covering) {
    if (cursor > end) break;
    if (l.from > cursor) out.push({ from: cursor, to: l.from <= end ? addDays(l.from, -1) : end });
    if (l.to >= cursor) cursor = addDays(l.to, 1);
  }
  if (cursor <= end) out.push({ from: cursor, to: end });
  return out;
}

/**
 * Uncovered ranges cut at nominal period boundaries: each piece lies within one nominal period
 * and within one uncovered range, so it never includes a covered day or a day outside the span.
 */
export function describeRanges(
  settings: readonly FrequencyFrom[],
  ranges: readonly DayRange[],
): DayRange[] {
  const out: DayRange[] = [];
  for (const r of ranges) {
    let day = r.from;
    while (day <= r.to) {
      const p = nominalPeriodOf(settings, day);
      const to = p.to < r.to ? p.to : r.to;
      out.push({ from: day, to });
      day = addDays(to, 1);
    }
  }
  return out;
}

/** The uncovered days of start..end, described by the frequency (empty when all are covered). */
export function uncoveredPeriods(
  settings: readonly FrequencyFrom[],
  start: string,
  end: string,
  lodgements: readonly DayRange[],
): DayRange[] {
  return describeRanges(settings, uncoveredRanges(start, end, lodgements));
}

/** The piece of uncovered days around `day` (null when a lodgement covers it). */
export function uncoveredPieceOf(
  settings: readonly FrequencyFrom[],
  day: string,
  before: string,
  lodgements: readonly DayRange[],
): DayRange | null {
  if (day >= before) return null;
  const p = nominalPeriodOf(settings, day);
  const end = p.to < before ? p.to : addDays(before, -1);
  return (
    describeRanges(settings, uncoveredRanges(p.from, end, lodgements)).find(
      (r) => r.from <= day && r.to >= day,
    ) ?? null
  );
}

/**
 * The uncovered days between a decrease's own lodged period (ending `ownTo`) and the BAS that
 * starts on `from`, described by the frequency. Non-empty means a BAS may have been lodged in
 * between without a record, so a carried decrease may already have been claimed (re-review R1).
 */
export function carryGapPeriods(
  settings: readonly FrequencyFrom[],
  ownTo: string,
  from: string,
  lodgements: readonly DayRange[],
): DayRange[] {
  return uncoveredPeriods(settings, addDays(ownTo, 1), addDays(from, -1), lodgements);
}

/**
 * The uncovered days after a BAS ending `to` that a later BAS may already have claimed a carried
 * decrease in (re-review 3 S1, ADR-0140 A7): days no recorded lodgement covers whose calendar
 * month ended before `asAt` (a month is the shortest BAS period, and BAS ranges need not follow
 * the frequency setting), or that fall before the start of a later recorded lodgement. A month
 * still open on `asAt` with nothing recorded after it is never named, so preparing the most recent
 * ended period on time is quiet. Described by the frequency, like every uncovered range.
 */
export function laterGapPeriods(
  settings: readonly FrequencyFrom[],
  to: string,
  asAt: string,
  lodgements: readonly DayRange[],
): DayRange[] {
  const laterFrom = lodgements
    .map((l) => l.from)
    .filter((f) => f > to)
    .sort()
    .at(-1);
  const lastEnded = addDays(`${asAt.slice(0, 7)}-01`, -1);
  const beforeLater = laterFrom === undefined ? null : addDays(laterFrom, -1);
  const horizon = beforeLater !== null && beforeLater > lastEnded ? beforeLater : lastEnded;
  return uncoveredPeriods(settings, addDays(to, 1), horizon, lodgements);
}
