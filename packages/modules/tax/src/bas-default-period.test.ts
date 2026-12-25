/**
 * T-0481 (T-0457 accounting re-review 2 and 3, release condition; DL-1744, DL-1745): the BAS
 * screen's default period is the last full BAS period of the frequency in force, worked out from
 * "today" in the tenant's report time zone (`basDefaultPeriod`, db test) and the company's
 * effective-dated settings (`lastFullBasPeriod`, here).
 *
 * SS-PLAT-535 (unit part).
 */
import { describe, expect, it } from 'vitest';
import {
  defaultBasPeriod,
  lastFullBasPeriod,
  type FrequencySetting,
} from './bas-default-period.ts';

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

/** T-0481 accounting review 1 (DL-1759): P1 and P2, and the part-period flag. */
const g = (
  effectiveFrom: string,
  basFrequency: FrequencySetting['basFrequency'],
  gstBasis: 'cash' | 'accrual' = 'accrual',
) => ({ effectiveFrom, basFrequency, gstBasis });

describe('SS-PLAT-535 defaultBasPeriod after accounting review 1 [T-0481]', () => {
  it('P1: a setting in force but no period ended yet: the period in progress, marked not ended', () => {
    expect(defaultBasPeriod('2026-11-15', [g('2026-10-01', 'quarterly')])).toEqual({
      from: '2026-10-01',
      to: '2026-12-31',
      frequency: 'quarterly',
      ended: false,
      partOfPeriod: false,
      settingsChangeOn: null,
      settingsStartOn: null,
    });
    expect(defaultBasPeriod('2026-11-15', [g('2026-07-01', 'annual')])).toMatchObject({
      from: '2026-07-01',
      to: '2027-06-30',
      frequency: 'annual',
      ended: false,
    });
    // First setting from 1 November, inside a quarter: the first period starts with it.
    expect(defaultBasPeriod('2026-11-15', [g('2026-11-01', 'quarterly')])).toEqual({
      from: '2026-11-01',
      to: '2026-12-31',
      frequency: 'quarterly',
      ended: false,
      partOfPeriod: true,
      settingsChangeOn: null,
      settingsStartOn: '2026-11-01',
    });
    // Once a period has ended, it is the default, as before.
    expect(defaultBasPeriod('2027-01-01', [g('2026-10-01', 'quarterly')])).toMatchObject({
      from: '2026-10-01',
      to: '2026-12-31',
      ended: true,
      partOfPeriod: false,
    });
  });

  it('P1: no setting in force today: null (the caller opens the last month)', () => {
    expect(defaultBasPeriod('2026-11-15', [])).toBeNull();
    expect(defaultBasPeriod('2026-11-15', [g('2026-12-01', 'quarterly')])).toBeNull();
  });

  it('P2: a row with the same frequency and basis does not cut the period', () => {
    const again = [g('2024-07-01', 'quarterly'), g('2026-11-01', 'quarterly')];
    expect(defaultBasPeriod('2026-11-15', again)).toMatchObject({
      from: '2026-07-01',
      to: '2026-09-30',
      partOfPeriod: false,
    });
    expect(defaultBasPeriod('2027-01-05', again)).toMatchObject({
      from: '2026-10-01',
      to: '2026-12-31',
      partOfPeriod: false,
      settingsChangeOn: null,
    });
    const annual = [g('2025-07-01', 'annual'), g('2027-01-01', 'annual')];
    expect(defaultBasPeriod('2027-07-02', annual)).toMatchObject({
      from: '2026-07-01',
      to: '2027-06-30',
      partOfPeriod: false,
    });
    expect(lastFullBasPeriod('2027-01-05', again)).toMatchObject({ from: '2026-10-01' });
  });

  it('P2: a change of GST basis (same frequency) still cuts, and says it is part of a quarter', () => {
    const basis = [g('2024-07-01', 'quarterly', 'accrual'), g('2026-11-01', 'quarterly', 'cash')];
    expect(defaultBasPeriod('2026-11-15', basis)).toEqual({
      from: '2026-10-01',
      to: '2026-10-31',
      frequency: 'quarterly',
      ended: true,
      partOfPeriod: true,
      settingsChangeOn: '2026-11-01',
      settingsStartOn: null,
    });
    expect(defaultBasPeriod('2027-01-05', basis)).toMatchObject({
      from: '2026-11-01',
      to: '2026-12-31',
      partOfPeriod: true,
      settingsChangeOn: '2026-11-01',
    });
  });

  it('a real transitional period (monthly to quarterly from 1 November) is flagged with its change day', () => {
    const t = [g('2024-07-01', 'monthly'), g('2026-11-01', 'quarterly')];
    expect(defaultBasPeriod('2027-01-03', t)).toEqual({
      from: '2026-11-01',
      to: '2026-12-31',
      frequency: 'quarterly',
      ended: true,
      partOfPeriod: true,
      settingsChangeOn: '2026-11-01',
      settingsStartOn: null,
    });
    // October under monthly is a whole month: not part of a period.
    expect(defaultBasPeriod('2026-12-15', t)).toMatchObject({
      from: '2026-10-01',
      to: '2026-10-31',
      frequency: 'monthly',
      partOfPeriod: false,
    });
  });
});
