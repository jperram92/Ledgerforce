/**
 * SS-PLAT-480, SS-PLAT-481 — the T-0457 accounting re-review 3 fixes (S1, S2, s1, s2, s4). ADR-0140
 * amendment A7, DL-1675. Against a real PostgreSQL as lf_app.
 *
 * - SS-PLAT-480 (S1): a decrease carried into a BAS warns when days after that BAS have no
 *   lodgement record and their period has ended (or a later lodgement is recorded): a later BAS
 *   lodged but not recorded may already have claimed it. Preparing on time stays quiet.
 * - SS-PLAT-481 (S2): preparing a period that overlaps a recorded lodgement warns.
 * - s1: a confirmation counts as reliable only when it lists the decrease; s2: a later lodgement
 *   recorded without a snapshot does not hide r3's warning; s4: the cautious text is short.
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b, GP-060 measure).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  closeHistories,
  confirm,
  decrease,
  find,
  ids,
  issue,
  lodge,
  lodgeWithoutSnapshot,
  newHistoryBase,
  prepare,
  startHistory,
  todayOf,
  type Period,
} from './testing/bas-history.ts';

const JUL: Period = ['2026-07-01', '2026-07-31'];
const AUG: Period = ['2026-08-01', '2026-08-31'];
const SEP: Period = ['2026-09-01', '2026-09-30'];
const OCT: Period = ['2026-10-01', '2026-10-31'];
const NOV: Period = ['2026-11-01', '2026-11-30'];
const Q3: Period = ['2026-07-01', '2026-09-30'];
const p = ([from, to]: Period) => ({ from, to });
const tenant = (n: number) => `01900000-0000-7000-8000-0000000457${String(n)}`;

const b = newHistoryBase();
let today = '';

beforeAll(async () => {
  today = await todayOf(await startHistory(b, tenant(40)));
}, 300_000);

afterAll(async () => {
  await closeHistories(b);
});

describe('SS-PLAT-480: a carried decrease warns about unrecorded days after the BAS (S1) [T-0457]', () => {
  it('September claimed the July decrease and was lodged but not recorded: August prepared late warns; on time it is quiet', async () => {
    const x = b.all[0];
    if (!x) throw new Error('no history');
    const d = await decrease(x, '2026-07-20');
    await lodge(x, JUL, '2026-08-21');
    await issue(x, d, '2026-08-25');
    // September is prepared (carrying it) and lodged with the ATO, but not recorded.
    expect((await prepare(x, SEP)).carriedIn.map((m) => m.sourceId)).toEqual([d]);

    const late = await prepare(x, AUG);
    expect(late.carriedIn.map((m) => m.sourceId)).toEqual([d]);
    const [w, ...more] = find(late.lodgedBasWarnings, 'LATER_PERIOD_NOT_RECORDED');
    expect(more).toEqual([]);
    expect(ids(w)).toEqual([d]);
    expect(w?.periods).toEqual([p(SEP), p(OCT), p(NOV)]);
    expect(w?.message).toMatch(/may already have claimed/);

    // On time (in September, before September ends): no warning about later days.
    const onTime = await prepare(x, AUG, '2026-09-10');
    expect(onTime.carriedIn.map((m) => m.sourceId)).toEqual([d]);
    expect(find(onTime.lodgedBasWarnings, 'LATER_PERIOD_NOT_RECORDED')).toEqual([]);
  }, 300_000);
});

describe('SS-PLAT-481: a BAS overlapping a recorded lodgement warns (S2) [T-0457]', () => {
  it('July recorded, then July to September prepared: the overlap is named', async () => {
    const x = await startHistory(b, tenant(41), [['2026-07-01', 'quarterly']]);
    await lodge(x, JUL, '2026-08-21');
    const q3 = await prepare(x, Q3);
    const [w, ...more] = find(q3.lodgedBasWarnings, 'PERIOD_OVERLAPS_LODGEMENT');
    expect(more).toEqual([]);
    expect({ from: w?.from, to: w?.to }).toEqual(p(JUL));
    expect(w?.periods).toEqual([p(JUL)]);
    expect(w?.message).toMatch(/twice/);
    // The lodged period itself and a period beside it do not warn.
    expect(find((await prepare(x, JUL)).lodgedBasWarnings, 'PERIOD_OVERLAPS_LODGEMENT')).toEqual(
      [],
    );
    expect(find((await prepare(x, AUG)).lodgedBasWarnings, 'PERIOD_OVERLAPS_LODGEMENT')).toEqual(
      [],
    );
  }, 300_000);
});

describe('re-review 3 minor findings s1, s2, s4 [T-0457]', () => {
  it('s1, s4: a confirmation that never listed the decrease is not reliable; the cautious text is short', async () => {
    const x = await startHistory(b, tenant(42));
    const d = await decrease(x, '2026-07-20');
    await lodge(x, JUL, '2026-08-21');
    await issue(x, d, '2026-08-25');
    await lodge(x, SEP, today);
    const aug = await lodgeWithoutSnapshot(x, AUG, today);
    const confirmed = await confirm(x, aug.lodgementId, []);
    expect(confirmed.decreases).toEqual([]);

    for (const page of [await prepare(x, AUG), await prepare(x, SEP)]) {
      const [w] = find(page.lodgedBasWarnings, 'LODGED_ATTRIBUTION_DIFFERS');
      expect(ids(w)).toEqual([d]);
      expect(w?.message).not.toMatch(/Nothing to correct/);
      expect(w?.message).toMatch(/no record of a claim/);
      expect(w?.message).not.toMatch(/4-year period of review/);
    }
  }, 300_000);

  it('s2: a next lodgement recorded without a snapshot does not hide the r3 warning', async () => {
    const x = await startHistory(b, tenant(43));
    const d = await decrease(x, '2026-07-20');
    await issue(x, d, '2026-07-25');
    await lodgeWithoutSnapshot(x, JUL, today);
    await lodgeWithoutSnapshot(x, AUG, today);
    const sep = await prepare(x, SEP);
    const [w] = find(sep.lodgedBasWarnings, 'CARRY_ASSUMED_BY_UNCONFIRMED');
    expect(ids(w)).toEqual([d]);
    expect({ from: w?.from, to: w?.to }).toEqual(p(JUL));
  }, 300_000);
});
