/**
 * T-0457 accounting re-review R1 (ADR-0140 A6, DL-1672, SS-PLAT-476): gaps between BASs are the
 * days no recorded lodgement covers, whatever the BAS frequency in force. Checked against an
 * independent day-by-day oracle that knows nothing about frequencies or merging.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  carryGapPeriods,
  nominalPeriodOf,
  uncoveredPieceOf,
  type DayRange,
  type FrequencyFrom,
} from './bas-coverage.ts';

const BASE = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
const dayAt = (i: number) => new Date(BASE + i * DAY).toISOString().slice(0, 10);

/** Every day of start..end (inclusive), one by one. */
function days(start: string, end: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += DAY) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** The oracle: the days of start..end that no lodgement covers. */
const uncoveredDays = (start: string, end: string, ls: readonly DayRange[]) =>
  days(start, end).filter((d) => !ls.some((l) => l.from <= d && d <= l.to));

const MONTHLY: FrequencyFrom[] = [{ from: '2026-07-01', frequency: 'monthly' }];
const QUARTERLY: FrequencyFrom[] = [{ from: '2026-07-01', frequency: 'quarterly' }];

describe('carry gaps by day coverage (re-review R1)', () => {
  it('F5: quarterly setting, July recorded, August not, September prepared: August is a gap', () => {
    expect(
      carryGapPeriods(QUARTERLY, '2026-07-31', '2026-09-01', [
        { from: '2026-07-01', to: '2026-07-31' },
      ]),
    ).toEqual([{ from: '2026-08-01', to: '2026-08-31' }]);
  });

  it('F7: quarter with only October recorded: November and December are the gap', () => {
    expect(
      carryGapPeriods(QUARTERLY, '2026-09-30', '2027-01-01', [
        { from: '2026-07-01', to: '2026-09-30' },
        { from: '2026-10-01', to: '2026-10-31' },
      ]),
    ).toEqual([{ from: '2026-11-01', to: '2026-12-31' }]);
  });

  it('F3: quarterly then monthly from 1 November: October is a gap, never November', () => {
    const s: FrequencyFrom[] = [...QUARTERLY, { from: '2026-11-01', frequency: 'monthly' }];
    expect(
      carryGapPeriods(s, '2026-09-30', '2026-11-01', [{ from: '2026-07-01', to: '2026-09-30' }]),
    ).toEqual([{ from: '2026-10-01', to: '2026-10-31' }]);
    // The October decrease of F3 is described by its uncovered days, clipped before November.
    expect(
      uncoveredPieceOf(s, '2026-10-10', '2026-11-01', [{ from: '2026-07-01', to: '2026-09-30' }]),
    ).toEqual({ from: '2026-10-01', to: '2026-10-31' });
  });

  it('F6: monthly, annual from 1 August, monthly from 1 October: August to September', () => {
    const s: FrequencyFrom[] = [
      ...MONTHLY,
      { from: '2026-08-01', frequency: 'annual' },
      { from: '2026-10-01', frequency: 'monthly' },
    ];
    expect(
      carryGapPeriods(s, '2026-07-31', '2026-10-01', [{ from: '2026-07-01', to: '2026-07-31' }]),
    ).toEqual([{ from: '2026-08-01', to: '2026-09-30' }]);
  });

  it('a period partly covered leaves only its uncovered days', () => {
    expect(
      carryGapPeriods(QUARTERLY, '2026-07-31', '2026-10-01', [
        { from: '2026-07-01', to: '2026-07-31' },
        { from: '2026-08-10', to: '2026-09-30' },
      ]),
    ).toEqual([{ from: '2026-08-01', to: '2026-08-09' }]);
  });

  it('no gap when every day is covered, or when the BAS follows the own period directly', () => {
    expect(
      carryGapPeriods(QUARTERLY, '2026-07-31', '2026-10-01', [
        { from: '2026-08-01', to: '2026-08-31' },
        { from: '2026-09-01', to: '2026-09-30' },
      ]),
    ).toEqual([]);
    expect(carryGapPeriods(QUARTERLY, '2026-09-30', '2026-10-01', [])).toEqual([]);
  });

  it('nominal periods follow the setting in force on the month', () => {
    expect(nominalPeriodOf(QUARTERLY, '2026-08-20')).toEqual({
      from: '2026-07-01',
      to: '2026-09-30',
    });
    expect(nominalPeriodOf([{ from: '2026-07-01', frequency: 'annual' }], '2027-02-03')).toEqual({
      from: '2026-07-01',
      to: '2027-06-30',
    });
    expect(nominalPeriodOf([], '2026-02-10')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
  });

  const range = fc
    .tuple(fc.integer({ min: 0, max: 1000 }), fc.integer({ min: 0, max: 200 }))
    .map(([a, n]): DayRange => ({ from: dayAt(a), to: dayAt(a + n) }));
  const setting = fc
    .tuple(
      fc.integer({ min: 0, max: 36 }),
      fc.constantFrom<FrequencyFrom['frequency']>('monthly', 'quarterly', 'annual'),
    )
    .map(([m, frequency]): FrequencyFrom => ({
      from: new Date(Date.UTC(2026, m, 1)).toISOString().slice(0, 10),
      frequency,
    }));
  const settings = fc
    .array(setting, { maxLength: 4 })
    .map((ss) =>
      [...new Map(ss.map((s) => [s.from, s])).values()].sort((a, b) => (a.from < b.from ? -1 : 1)),
    );

  it('property: warns exactly when a day between is uncovered, naming exactly those days', () => {
    fc.assert(
      fc.property(
        settings,
        fc.array(range, { maxLength: 8 }),
        fc.integer({ min: 0, max: 1100 }),
        fc.integer({ min: 0, max: 200 }),
        (ss, ls, ownEnd, gap) => {
          const ownTo = dayAt(ownEnd);
          const from = dayAt(ownEnd + 1 + gap);
          const got = carryGapPeriods(ss, ownTo, from, ls);
          const oracle = uncoveredDays(dayAt(ownEnd + 1), dayAt(ownEnd + gap), ls);
          // Warns iff some day in between is not covered; never when every day is covered.
          expect(got.length > 0).toBe(oracle.length > 0);
          // The named ranges are exactly the uncovered days, in order, without overlap.
          expect(got.flatMap((r) => days(r.from, r.to))).toEqual(oracle);
          // Each named range lies within one nominal period of the setting in force.
          for (const r of got) {
            const p = nominalPeriodOf(ss, r.from);
            expect(r.from >= p.from && r.to <= p.to).toBe(true);
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  it('property: the piece around an uncovered day holds it and only uncovered days', () => {
    fc.assert(
      fc.property(
        settings,
        fc.array(range, { maxLength: 8 }),
        fc.integer({ min: 0, max: 1100 }),
        fc.integer({ min: 1, max: 200 }),
        (ss, ls, at, ahead) => {
          const day = dayAt(at);
          const before = dayAt(at + ahead);
          const piece = uncoveredPieceOf(ss, day, before, ls);
          const covered = ls.some((l) => l.from <= day && day <= l.to);
          expect(piece === null).toBe(covered);
          if (piece) {
            expect(piece.from <= day && day <= piece.to && piece.to < before).toBe(true);
            expect(uncoveredDays(piece.from, piece.to, ls)).toEqual(days(piece.from, piece.to));
          }
        },
      ),
      { numRuns: 400 },
    );
  });
});
