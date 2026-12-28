/**
 * T-0516 accounting review 1, M1 and M2 (DL-1844): the first BAS period is the period in progress
 * or the next one, chosen by the owner (no default); the company gets every financial year that
 * period touches, from the day before it starts (the opening balance date) to the later of its
 * last day and the end of the year containing today.
 */
import fc from 'fast-check';
import { fiscalYearPlan } from '@ledgerforce/ledger';
import { describe, expect, it } from 'vitest';
import { firstBasPeriodChoices, fiscalYearsToCreate } from './first-company.ts';

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const time = (d: string) => Date.parse(`${d}T00:00:00Z`);
const addDays = (d: string, n: number) => iso(time(d) + n * DAY);

describe('firstBasPeriodChoices: the period in progress and the next one [T-0516 M1]', () => {
  it('quarterly, monthly and annual on 27 December 2026', () => {
    expect(firstBasPeriodChoices('2026-12-27', 'quarterly')).toEqual([
      { from: '2026-10-01', to: '2026-12-31' },
      { from: '2027-01-01', to: '2027-03-31' },
    ]);
    expect(firstBasPeriodChoices('2026-12-27', 'monthly')).toEqual([
      { from: '2026-12-01', to: '2026-12-31' },
      { from: '2027-01-01', to: '2027-01-31' },
    ]);
    expect(firstBasPeriodChoices('2026-12-27', 'annual')).toEqual([
      { from: '2026-07-01', to: '2027-06-30' },
      { from: '2027-07-01', to: '2028-06-30' },
    ]);
  });
});

describe('fiscalYearsToCreate [T-0516 M2]', () => {
  it("the reviewer's cases: a February year with the January quarter, a January year with an annual BAS", () => {
    // Created 10 February 2027, year from 1 February, quarter January to March 2027.
    expect(fiscalYearsToCreate('2027-02-10', 2, { from: '2027-01-01', to: '2027-03-31' })).toEqual([
      2026, 2027,
    ]);
    // Created 10 March 2027, year from 1 January, annual July 2026 to June 2027.
    expect(fiscalYearsToCreate('2027-03-10', 1, { from: '2026-07-01', to: '2027-06-30' })).toEqual([
      2026, 2027,
    ]);
    // A July year and the quarter in progress: the year before only for the opening balance date.
    expect(fiscalYearsToCreate('2026-12-27', 7, { from: '2026-10-01', to: '2026-12-31' })).toEqual([
      2026,
    ]);
    expect(fiscalYearsToCreate('2026-08-10', 7, { from: '2026-07-01', to: '2026-09-30' })).toEqual([
      2025, 2026,
    ]);
  });

  it('property: every day from the day before the first period to the end of the current year and of the first period lies in exactly one created year', () => {
    const day = fc
      .integer({ min: time('2020-01-01') / DAY, max: time('2035-12-31') / DAY })
      .map((n) => iso(n * DAY));
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.constantFrom('monthly' as const, 'quarterly' as const, 'annual' as const),
        day,
        fc.boolean(),
        (startMonth, frequency, today, next) => {
          const choices = firstBasPeriodChoices(today, frequency);
          expect(choices).toHaveLength(2);
          const [current, following] = choices as [
            { from: string; to: string },
            { from: string; to: string },
          ];
          expect(current.from <= today && today <= current.to).toBe(true);
          expect(following.from).toBe(addDays(current.to, 1));
          const first = next ? following : current;
          const years = fiscalYearsToCreate(today, startMonth, first);
          const plans = years.map((y) => fiscalYearPlan({ startMonth }, y));
          for (let i = 1; i < plans.length; i++)
            expect(plans[i]?.start).toBe(addDays(plans[i - 1]?.end ?? '', 1));
          const thisYear = plans.find((p) => p.start <= today && today <= p.end);
          expect(thisYear).toBeDefined();
          const lastNeeded = [thisYear?.end ?? '', first.to].sort().at(-1) ?? '';
          expect((plans[0]?.start ?? '') <= addDays(first.from, -1)).toBe(true);
          expect((plans.at(-1)?.end ?? '') >= lastNeeded).toBe(true);
          // no year more than needed
          const firstNeeded = [addDays(first.from, -1), today].sort()[0] ?? '';
          expect((plans[0]?.end ?? '') >= firstNeeded).toBe(true);
          expect((plans.at(-1)?.start ?? '') <= lastNeeded).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });
});
