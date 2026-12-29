/**
 * The latest calendar day anywhere: today at UTC+14 (T-0537, T-0538; DL-1856, DL-1864).
 *
 * LedgerForce stores no company time zone, so a date "after today" is refused only when it is
 * after today everywhere. An Australian business (UTC+8 to UTC+11) is never refused its own today;
 * the cost is that a date up to a day ahead can be accepted in the hours around midnight.
 */
const AHEAD_MS = 14 * 3_600_000;

/** Today at UTC+14 as YYYY-MM-DD. */
export function latestToday(now: Date): string {
  return new Date(now.getTime() + AHEAD_MS).toISOString().slice(0, 10);
}

/** True when the YYYY-MM-DD `date` is after today everywhere. */
export function isAfterLatestToday(date: string, now: Date): boolean {
  return date > latestToday(now);
}
