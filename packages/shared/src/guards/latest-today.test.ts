/**
 * T-0538 / T-0537 (DL-1856, DL-1864): "after today" is judged against the latest calendar day
 * anywhere (UTC+14), because no company time zone is stored; so a real Australian today (UTC+8 to
 * UTC+11) is never refused.
 */
import { describe, expect, it } from 'vitest';
import { isAfterLatestToday, latestToday } from './latest-today.ts';

describe('latestToday (UTC+14)', () => {
  it('is the UTC day until 10:00 UTC and the next day from then', () => {
    expect(latestToday(new Date('2026-12-29T09:59:59Z'))).toBe('2026-12-29');
    expect(latestToday(new Date('2026-12-29T10:00:00Z'))).toBe('2026-12-30');
  });

  it('never refuses the date on a Sydney, Perth or Lord Howe calendar', () => {
    // 2026-12-29 13:30 UTC is 00:30 on the 30th in Sydney (UTC+11) and 00:00 on Lord Howe.
    const now = new Date('2026-12-29T13:30:00Z');
    expect(isAfterLatestToday('2026-12-30', now)).toBe(false);
    // Perth (UTC+8) at 23:59 on the 31st.
    expect(isAfterLatestToday('2026-12-31', new Date('2026-12-31T15:59:00Z'))).toBe(false);
  });

  it('refuses the day after the latest today', () => {
    const now = new Date('2026-12-29T13:30:00Z');
    expect(isAfterLatestToday('2026-12-31', now)).toBe(true);
  });
});
