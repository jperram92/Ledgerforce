/**
 * SS-PLAT-550 — the oldest BAS period not recorded as lodged in LedgerForce (T-0503, T-0481
 * accounting review 1 check 2; DL-1767). The same periods as the default period
 * (`defaultBasPeriod`: the frequency in force, joined settings, cut at a real change), every one
 * that has ended, starting no earlier than the first settings row; the oldest with no recorded
 * lodgement on any of its days. "Not recorded" is not "not lodged": a BAS lodged before the company
 * used LedgerForce is simply not here, which is why nothing earlier than the first settings row is
 * offered.
 *
 * Accounting review 1 (DL-1826, replaces DL-1767's overlap rule): the answer is the oldest DAYS no
 * recorded lodgement covers (DL-1672's day rule), inside the ended period that holds them; a period
 * only partly recorded is not finished. The answer says which part of that period is recorded,
 * whether the period is cut at a settings change (the default period's note, DL-1759), and whether
 * anything earlier is recorded.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  lastFullBasPeriod,
  oldestUnrecordedBasPeriod,
  type FrequencySetting,
} from './bas-default-period.ts';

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
const annual = (effectiveFrom: string) => ({
  effectiveFrom,
  basFrequency: 'annual' as const,
  gstBasis: 'accrual' as const,
});
type Freq = 'monthly' | 'quarterly' | 'annual';
/** The full answer: the days named, the period holding them, and what the page says about it. */
const days = (
  from: string,
  to: string,
  frequency: Freq,
  o: {
    period?: { from: string; to: string };
    recordedInPeriod?: { from: string; to: string }[];
    partOfPeriod?: boolean;
    settingsChangeOn?: string | null;
    settingsStartOn?: string | null;
    recordedBefore?: boolean;
  } = {},
) => ({
  from,
  to,
  frequency,
  period: o.period ?? { from, to },
  recordedInPeriod: o.recordedInPeriod ?? [],
  partOfPeriod: o.partOfPeriod ?? false,
  settingsChangeOn: o.settingsChangeOn ?? null,
  settingsStartOn: o.settingsStartOn ?? null,
  recordedBefore: o.recordedBefore ?? false,
});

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
    ).toEqual(days('2026-01-01', '2026-03-31', 'quarterly', { recordedBefore: true }));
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
    ).toEqual(days('2026-07-01', '2026-09-30', 'quarterly', { recordedBefore: true }));
  });

  it('SS-PLAT-550 nothing recorded: the first period, never earlier than the first settings row (cut there)', () => {
    expect(oldestUnrecordedBasPeriod('2026-11-15', [quarterly('2025-07-01')], [])).toEqual(
      days('2025-07-01', '2025-09-30', 'quarterly'),
    );
    // Review m1: cut at the first settings row, so the page gives the default period's note.
    expect(oldestUnrecordedBasPeriod('2026-11-15', [quarterly('2025-08-01')], [])).toEqual(
      days('2025-08-01', '2025-09-30', 'quarterly', {
        partOfPeriod: true,
        settingsStartOn: '2025-08-01',
      }),
    );
  });

  it('SS-PLAT-550 joined settings: a row saved again cuts nothing; a real change cuts the period there', () => {
    const lodgedQ3 = [lodged('2025-07-01', '2025-09-30')];
    expect(
      oldestUnrecordedBasPeriod(
        '2026-11-15',
        [quarterly('2025-07-01'), quarterly('2025-08-01')],
        lodgedQ3,
      ),
    ).toEqual(days('2025-10-01', '2025-12-31', 'quarterly', { recordedBefore: true }));
    // Monthly from 1 Nov 2025: October is a part-quarter, then calendar months. Review m1: the
    // part-quarter carries the default period's note (cut by the change on 1 Nov).
    const s = [quarterly('2025-07-01'), monthly('2025-11-01')];
    expect(oldestUnrecordedBasPeriod('2026-11-15', s, lodgedQ3)).toEqual(
      days('2025-10-01', '2025-10-31', 'quarterly', {
        partOfPeriod: true,
        settingsChangeOn: '2025-11-01',
        recordedBefore: true,
      }),
    );
    expect(
      oldestUnrecordedBasPeriod('2026-11-15', s, [...lodgedQ3, lodged('2025-10-01', '2025-10-31')]),
    ).toEqual(days('2025-11-01', '2025-11-30', 'monthly', { recordedBefore: true }));
  });

  // Accounting review 1 M1 (DL-1826 replaces DL-1767's overlap rule): this test used to expect the
  // partly recorded quarter to be skipped (1 Oct to 31 Dec). That asserted a wrong rule: the days
  // of September are recorded by no BAS. They are named, with the part already recorded.
  it('SS-PLAT-550 a partly recorded period is not finished: its oldest uncovered days are named, with the part recorded', () => {
    expect(
      oldestUnrecordedBasPeriod(
        '2026-11-15',
        [quarterly('2025-07-01')],
        [lodged('2025-07-01', '2025-08-31')],
      ),
    ).toEqual(
      days('2025-09-01', '2025-09-30', 'quarterly', {
        period: { from: '2025-07-01', to: '2025-09-30' },
        recordedInPeriod: [lodged('2025-07-01', '2025-08-31')],
        recordedBefore: true,
      }),
    );
  });

  it('SS-PLAT-550 review M1 cases: quarterly with only July recorded; annual with only one month of the year before recorded', () => {
    expect(
      oldestUnrecordedBasPeriod(
        '2026-12-27',
        [quarterly('2026-07-01')],
        [lodged('2026-07-01', '2026-07-31')],
      ),
    ).toEqual(
      days('2026-08-01', '2026-09-30', 'quarterly', {
        period: { from: '2026-07-01', to: '2026-09-30' },
        recordedInPeriod: [lodged('2026-07-01', '2026-07-31')],
        recordedBefore: true,
      }),
    );
    // Annual from 1 Jul 2024, only September 2024 recorded: July and August 2024 come first.
    expect(
      oldestUnrecordedBasPeriod(
        '2026-12-27',
        [annual('2024-07-01')],
        [lodged('2024-09-01', '2024-09-30')],
      ),
    ).toEqual(
      days('2024-07-01', '2024-08-31', 'annual', {
        period: { from: '2024-07-01', to: '2025-06-30' },
        recordedInPeriod: [lodged('2024-09-01', '2024-09-30')],
      }),
    );
    // Once July and August are recorded too, October 2024 to June 2025 is named.
    expect(
      oldestUnrecordedBasPeriod(
        '2026-12-27',
        [annual('2024-07-01')],
        [lodged('2024-07-01', '2024-08-31'), lodged('2024-09-01', '2024-09-30')],
      ),
    ).toEqual(
      days('2024-10-01', '2025-06-30', 'annual', {
        period: { from: '2024-07-01', to: '2025-06-30' },
        recordedInPeriod: [lodged('2024-07-01', '2024-09-30')],
        recordedBefore: true,
      }),
    );
  });

  it('SS-PLAT-550 a lodgement reaching across periods covers its days in each', () => {
    // Recorded 1 Aug to 31 Oct (a BAS that did not line up with the quarters): July, then November.
    const s = [quarterly('2025-07-01')];
    expect(
      oldestUnrecordedBasPeriod('2026-02-01', s, [lodged('2025-08-01', '2025-10-31')]),
    ).toEqual(
      days('2025-07-01', '2025-07-31', 'quarterly', {
        period: { from: '2025-07-01', to: '2025-09-30' },
        recordedInPeriod: [lodged('2025-08-01', '2025-09-30')],
      }),
    );
    expect(
      oldestUnrecordedBasPeriod('2026-02-01', s, [
        lodged('2025-07-01', '2025-07-31'),
        lodged('2025-08-01', '2025-10-31'),
      ]),
    ).toEqual(
      days('2025-11-01', '2025-12-31', 'quarterly', {
        period: { from: '2025-10-01', to: '2025-12-31' },
        recordedInPeriod: [lodged('2025-10-01', '2025-10-31')],
        recordedBefore: true,
      }),
    );
  });

  it('SS-PLAT-550 no settings, or none in force before today: none', () => {
    expect(oldestUnrecordedBasPeriod('2026-11-15', [], [])).toBeNull();
    expect(oldestUnrecordedBasPeriod('2026-11-15', [quarterly('2026-12-01')], [])).toBeNull();
  });

  it('SS-PLAT-550 a long history (monthly for twenty years) is walked to its start', () => {
    expect(oldestUnrecordedBasPeriod('2026-11-15', [monthly('2006-07-01')], [])).toEqual(
      days('2006-07-01', '2006-07-31', 'monthly'),
    );
  });
});

/** Day-by-day oracle helpers (no shared code with the module). */
const DAY = 86_400_000;
const next = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
const covered = (d: string, ls: readonly { from: string; to: string }[]) =>
  ls.some((l) => l.from <= d && d <= l.to);

const monthStart = fc
  .record({ y: fc.integer({ min: 2019, max: 2026 }), m: fc.integer({ min: 1, max: 12 }) })
  .map(({ y, m }) => `${String(y)}-${String(m).padStart(2, '0')}-01`);
const dayIn = fc
  .integer({
    min: Date.parse('2019-01-01T00:00:00Z') / DAY,
    max: Date.parse('2027-06-30T00:00:00Z') / DAY,
  })
  .map((n) => new Date(n * DAY).toISOString().slice(0, 10));
const setting: fc.Arbitrary<FrequencySetting> = fc.record({
  effectiveFrom: monthStart,
  basFrequency: fc.constantFrom('monthly', 'quarterly', 'annual'),
  gstBasis: fc.constantFrom('cash', 'accrual'),
});
const lodgement = fc.tuple(dayIn, fc.integer({ min: 0, max: 400 })).map(([from, len]) => ({
  from,
  to: new Date(Date.parse(`${from}T00:00:00Z`) + len * DAY).toISOString().slice(0, 10),
}));

describe('SS-PLAT-550 property: the days named against a day-by-day oracle [T-0503 review M1]', () => {
  it('SS-PLAT-550 the named days are never recorded, never in the future, never before the first settings row, and no older uncovered day exists', () => {
    fc.assert(
      fc.property(
        fc.array(setting, { minLength: 1, maxLength: 4 }),
        fc.array(lodgement, { maxLength: 6 }),
        dayIn,
        (settings, lodgements, today) => {
          const got = oldestUnrecordedBasPeriod(today, settings, lodgements);
          const first = [...settings].sort((a, b) =>
            a.effectiveFrom.localeCompare(b.effectiveFrom),
          )[0];
          const last = lastFullBasPeriod(today, settings);
          // The oracle: the first day from the first settings row to the end of the last ended
          // period that no lodgement covers.
          let oracle: string | null = null;
          if (first && last) {
            for (let d = first.effectiveFrom; d <= last.to; d = next(d)) {
              if (!covered(d, lodgements)) {
                oracle = d;
                break;
              }
            }
          }
          expect(got?.from ?? null).toBe(oracle);
          if (!got || !first) return;
          expect(got.to < today).toBe(true);
          expect(got.from >= first.effectiveFrom).toBe(true);
          expect(got.from <= got.to).toBe(true);
          for (let d = got.from; d <= got.to; d = next(d))
            expect(covered(d, lodgements)).toBe(false);
          // The days lie in their period, and stop at its end or at a recorded day.
          expect(got.period.from <= got.from && got.to <= got.period.to).toBe(true);
          expect(got.to === got.period.to || covered(next(got.to), lodgements)).toBe(true);
          // What it says is recorded in the period is recorded, day by day, and the rest is not.
          for (let d = got.period.from; d <= got.period.to; d = next(d)) {
            const inList = got.recordedInPeriod.some((r) => r.from <= d && d <= r.to);
            expect(inList).toBe(covered(d, lodgements));
          }
          expect(got.recordedBefore).toBe(lodgements.some((l) => l.from < got.from));
        },
      ),
      { numRuns: 400 },
    );
  });
});
