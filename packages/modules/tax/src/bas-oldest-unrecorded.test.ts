/**
 * SS-PLAT-550 — the oldest BAS period not recorded as lodged in LedgerForce (T-0503, T-0481
 * accounting review 1 check 2; DL-1767). The same periods as the default period
 * (`defaultBasPeriod`: the frequency in force, joined settings, cut at a real change), every one
 * that has ended, starting no earlier than the first settings row; the oldest with no recorded
 * lodgement on any of its days. "Not recorded" is not "not lodged": a BAS lodged before the company
 * used LedgerForce is simply not here, which is why nothing earlier than the first settings row is
 * offered.
 */
import { describe, expect, it } from 'vitest';
import { oldestUnrecordedBasPeriod } from './bas-default-period.ts';

const quarterly = (effectiveFrom: string, gstBasis: 'cash' | 'accrual' = 'accrual') => ({
  effectiveFrom,
  basFrequency: 'quarterly' as const,
  gstBasis,
});
const monthly = (effectiveFrom: string, gstBasis: 'cash' | 'accrual' = 'accrual') => ({
  effectiveFrom,
  basFrequency: 'monthly' as const,
  gstBasis,
});
const lodged = (from: string, to: string) => ({ from, to });

describe('SS-PLAT-550 the oldest ended BAS period with no recorded lodgement [T-0503]', () => {
  it('SS-PLAT-550 skips the recorded periods and finds the first gap', () => {
    expect(
      oldestUnrecordedBasPeriod(
        '2026-11-15',
        [quarterly('2025-07-01')],
        [
          lodged('2025-07-01', '2025-09-30'),
          lodged('2025-10-01', '2025-12-31'),
          lodged('2026-04-01', '2026-06-30'),
        ],
      ),
    ).toEqual({ from: '2026-01-01', to: '2026-03-31', frequency: 'quarterly' });
  });

  it('SS-PLAT-550 none when every ended period is recorded; the period in progress does not count', () => {
    const all = [
      lodged('2025-07-01', '2025-09-30'),
      lodged('2025-10-01', '2025-12-31'),
      lodged('2026-01-01', '2026-03-31'),
      lodged('2026-04-01', '2026-06-30'),
      lodged('2026-07-01', '2026-09-30'),
    ];
    expect(oldestUnrecordedBasPeriod('2026-11-15', [quarterly('2025-07-01')], all)).toBeNull();
    // 30 Sep is not over until 1 Oct: July to September has not ended on 30 Sep.
    expect(
      oldestUnrecordedBasPeriod('2026-09-30', [quarterly('2025-07-01')], all.slice(0, 4)),
    ).toBeNull();
    expect(
      oldestUnrecordedBasPeriod('2026-10-01', [quarterly('2025-07-01')], all.slice(0, 4)),
    ).toEqual({ from: '2026-07-01', to: '2026-09-30', frequency: 'quarterly' });
  });

  it('SS-PLAT-550 nothing recorded: the first period, never earlier than the first settings row (cut there)', () => {
    expect(oldestUnrecordedBasPeriod('2026-11-15', [quarterly('2025-07-01')], [])).toEqual({
      from: '2025-07-01',
      to: '2025-09-30',
      frequency: 'quarterly',
    });
    expect(oldestUnrecordedBasPeriod('2026-11-15', [quarterly('2025-08-01')], [])).toEqual({
      from: '2025-08-01',
      to: '2025-09-30',
      frequency: 'quarterly',
    });
  });

  it('SS-PLAT-550 joined settings: a row saved again cuts nothing; a real change cuts the period there', () => {
    const lodgedQ3 = [lodged('2025-07-01', '2025-09-30')];
    expect(
      oldestUnrecordedBasPeriod(
        '2026-11-15',
        [quarterly('2025-07-01'), quarterly('2025-08-01')],
        lodgedQ3,
      ),
    ).toEqual({ from: '2025-10-01', to: '2025-12-31', frequency: 'quarterly' });
    // Monthly from 1 Nov 2025: October is a part-quarter, then calendar months.
    const s = [quarterly('2025-07-01'), monthly('2025-11-01')];
    expect(oldestUnrecordedBasPeriod('2026-11-15', s, lodgedQ3)).toEqual({
      from: '2025-10-01',
      to: '2025-10-31',
      frequency: 'quarterly',
    });
    expect(
      oldestUnrecordedBasPeriod('2026-11-15', s, [...lodgedQ3, lodged('2025-10-01', '2025-10-31')]),
    ).toEqual({ from: '2025-11-01', to: '2025-11-30', frequency: 'monthly' });
  });

  it('SS-PLAT-550 a period that a recorded lodgement overlaps counts as recorded (it cannot be recorded again)', () => {
    expect(
      oldestUnrecordedBasPeriod(
        '2026-11-15',
        [quarterly('2025-07-01')],
        [lodged('2025-07-01', '2025-08-31')],
      ),
    ).toEqual({ from: '2025-10-01', to: '2025-12-31', frequency: 'quarterly' });
  });

  it('SS-PLAT-550 no settings, or none in force before today: none', () => {
    expect(oldestUnrecordedBasPeriod('2026-11-15', [], [])).toBeNull();
    expect(oldestUnrecordedBasPeriod('2026-11-15', [quarterly('2026-12-01')], [])).toBeNull();
  });

  it('SS-PLAT-550 a long history (monthly for twenty years) is walked to its start', () => {
    expect(oldestUnrecordedBasPeriod('2026-11-15', [monthly('2006-07-01')], [])).toEqual({
      from: '2006-07-01',
      to: '2006-07-31',
      frequency: 'monthly',
    });
  });
});
