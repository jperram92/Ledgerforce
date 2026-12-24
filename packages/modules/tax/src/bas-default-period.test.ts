/**
 * T-0481 (T-0457 accounting re-review 2 and 3, release condition; DL-1744, DL-1745): the BAS
 * screen's default period is the last full BAS period of the frequency in force, worked out from
 * "today" in the tenant's report time zone (`basDefaultPeriod`, db test) and the company's
 * effective-dated settings (`lastFullBasPeriod`, here).
 *
 * SS-PLAT-535 (unit part).
 */
import { describe, expect, it } from 'vitest';
import { lastFullBasPeriod, type FrequencySetting } from './bas-default-period.ts';

const s = (effectiveFrom: string, basFrequency: FrequencySetting['basFrequency']) => ({
  effectiveFrom,
  basFrequency,
});

describe('SS-PLAT-535 lastFullBasPeriod [T-0481]', () => {
  it('monthly, quarterly and annual: the last period that has ended before today', () => {
    expect(lastFullBasPeriod('2026-11-15', [s('2024-07-01', 'monthly')])).toEqual({
      from: '2026-10-01',
      to: '2026-10-31',
      frequency: 'monthly',
    });
    expect(lastFullBasPeriod('2026-11-15', [s('2024-07-01', 'quarterly')])).toEqual({
      from: '2026-07-01',
      to: '2026-09-30',
      frequency: 'quarterly',
    });
    expect(lastFullBasPeriod('2026-11-15', [s('2024-07-01', 'annual')])).toEqual({
      from: '2025-07-01',
      to: '2026-06-30',
      frequency: 'annual',
    });
    // January to March is a quarter; a financial year runs 1 July to 30 June.
    expect(lastFullBasPeriod('2027-05-20', [s('2024-07-01', 'quarterly')])?.from).toBe(
      '2027-01-01',
    );
    expect(lastFullBasPeriod('2027-05-20', [s('2024-07-01', 'annual')])).toMatchObject({
      from: '2025-07-01',
      to: '2026-06-30',
    });
  });

  it('the first days of a new period: the period that just ended, from its first day after', () => {
    const q = [s('2024-07-01', 'quarterly')];
    expect(lastFullBasPeriod('2026-10-01', q)).toMatchObject({
      from: '2026-07-01',
      to: '2026-09-30',
    });
    expect(lastFullBasPeriod('2026-09-30', q)).toMatchObject({
      from: '2026-04-01',
      to: '2026-06-30',
    });
    expect(lastFullBasPeriod('2027-01-01', q)).toMatchObject({
      from: '2026-10-01',
      to: '2026-12-31',
    });
    const a = [s('2024-07-01', 'annual')];
    expect(lastFullBasPeriod('2026-07-01', a)).toMatchObject({
      from: '2025-07-01',
      to: '2026-06-30',
    });
    expect(lastFullBasPeriod('2026-06-30', a)).toMatchObject({
      from: '2024-07-01',
      to: '2025-06-30',
    });
  });

  it('a frequency that changed recently: the last full period under the setting in force then', () => {
    // Monthly until September, quarterly from 1 October: the October quarter has not ended.
    const changed = [s('2024-07-01', 'monthly'), s('2026-10-01', 'quarterly')];
    expect(lastFullBasPeriod('2026-11-05', changed)).toEqual({
      from: '2026-09-01',
      to: '2026-09-30',
      frequency: 'monthly',
    });
    expect(lastFullBasPeriod('2027-01-02', changed)).toEqual({
      from: '2026-10-01',
      to: '2026-12-31',
      frequency: 'quarterly',
    });
    // Quarterly to monthly from 1 November: the quarter is cut short at the change, so October
    // (under quarterly) is a full period once November has begun.
    const toMonthly = [s('2024-07-01', 'quarterly'), s('2026-11-01', 'monthly')];
    expect(lastFullBasPeriod('2026-10-20', toMonthly)).toMatchObject({
      from: '2026-07-01',
      to: '2026-09-30',
      frequency: 'quarterly',
    });
    expect(lastFullBasPeriod('2026-11-20', toMonthly)).toEqual({
      from: '2026-10-01',
      to: '2026-10-31',
      frequency: 'quarterly',
    });
    expect(lastFullBasPeriod('2026-12-01', toMonthly)).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
      frequency: 'monthly',
    });
    // A change inside a quarter (monthly to quarterly from 1 November): October is still a full
    // month under monthly; the quarter runs from the change to its end.
    const midQuarter = [s('2024-07-01', 'monthly'), s('2026-11-01', 'quarterly')];
    expect(lastFullBasPeriod('2026-12-15', midQuarter)).toEqual({
      from: '2026-10-01',
      to: '2026-10-31',
      frequency: 'monthly',
    });
    expect(lastFullBasPeriod('2027-01-03', midQuarter)).toEqual({
      from: '2026-11-01',
      to: '2026-12-31',
      frequency: 'quarterly',
    });
  });

  it('no frequency set, or none in force yet: null', () => {
    expect(lastFullBasPeriod('2026-11-15', [])).toBeNull();
    expect(lastFullBasPeriod('2026-12-15', [s('2026-12-01', 'quarterly')])).toBeNull();
  });
});
