/**
 * SS-PLAT-483, SS-PLAT-485 — the T-0457 accounting re-review 4 fixes. ADR-0140 amendment A8,
 * DL-1678, DL-1679. Against a real PostgreSQL as lf_app. Histories play on their true days: notes,
 * postings and lodgement records are moved to the moment they happened (test database only).
 *
 * - SS-PLAT-483 (T1): a lodgement recorded after its lodgement day stores what LedgerForce prepared
 *   when it was recorded. A claim that rests on a record made after the lodgement day (July
 *   recorded in the same batch as August) warns on that BAS, on the next BAS not yet lodged, and on
 *   a BAS that carries the decrease; the reverse (left out, but claimed on the lodgement day)
 *   warns too. Recording on time stays quiet.
 * - SS-PLAT-485 (t1, t2): the S1 warning on a lodged BAS gives no before-lodging advice; days of a
 *   quarter not yet ended are said to matter only for a BAS lodged for them on their own.
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b, GP-060 measure).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  at,
  closeHistories,
  decreaseAt,
  find,
  ids,
  issueAt,
  lodge,
  lodgeAt,
  newHistoryBase,
  prepare,
  startHistory,
  todayOf,
  type History,
  type Period,
} from './testing/bas-history.ts';

const JUL: Period = ['2026-07-01', '2026-07-31'];
const AUG: Period = ['2026-08-01', '2026-08-31'];
const SEP: Period = ['2026-09-01', '2026-09-30'];
const OCT: Period = ['2026-10-01', '2026-10-31'];
const p = ([from, to]: Period) => ({ from, to });
const tenant = (n: number) => `01900000-0000-7000-8000-0000000457${String(n)}`;
const STALE = 'STORED_CLAIM_AFTER_LODGEMENT_DAY';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 2026-12-24 → 24 Dec 2026 (independent of the code's formatter). */
const written = (d: string) =>
  `${String(Number.parseInt(d.slice(8, 10), 10))} ${MONTHS[Number.parseInt(d.slice(5, 7), 10) - 1] ?? ''} ${d.slice(0, 4)}`;

const b = newHistoryBase();
let today = '';
let n = 50;
const fresh = async (freqs?: Parameters<typeof startHistory>[2]): Promise<History> =>
  startHistory(b, tenant(++n), freqs);

beforeAll(async () => {
  today = await todayOf(await startHistory(b, tenant(50)));
}, 300_000);

afterAll(async () => {
  await closeHistories(b);
});

/** The reviewer's T1 history up to the batch: July and August lodged with the ATO, not recorded. */
async function t1History(x: History) {
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  // July is prepared and lodged on 21 August at 0.00 (no note yet), not recorded.
  expect(
    (await prepare(x, JUL, '2026-08-21')).missingAdjustmentNotes.map((m) => m.sourceId),
  ).toEqual([d]);
  await issueAt(x, d, '2026-08-25', at('2026-08-25'));
  // August is prepared and lodged on 21 September: July has no record, so nothing is carried.
  const aug = await prepare(x, AUG, '2026-09-21');
  expect(aug.carriedIn).toEqual([]);
  expect(ids(find(aug.lodgedBasWarnings, 'EARLIER_PERIOD_NOT_LODGED')[0])).toEqual([d]);
  return d;
}

describe('SS-PLAT-483: a stored claim resting on records made after the lodgement day warns (T1) [T-0457]', () => {
  it('July and August recorded in one batch: August stored as claiming it; August, September and October warn', async () => {
    const x = await fresh();
    const d = await t1History(x);
    // On 23 December the preparer records July (lodged 21 Aug), then August (lodged 21 Sep).
    await lodge(x, JUL, '2026-08-21');
    const recAug = await lodge(x, AUG, '2026-09-21');
    expect(
      (recAug.snapshot?.decreases ?? [])
        .filter((m) => m.treatment === 'carried_in')
        .map((m) => m.sourceId),
    ).toEqual([d]);

    const own = find((await prepare(x, AUG)).lodgedBasWarnings, STALE);
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject(p(AUG));
    expect(ids(own[0])).toEqual([d]);
    // Text as amended by T-0488 (re-review 5 U3, U4; DL-1705; re-review 1 W2, DL-1742).
    expect(own[0]?.message).toMatch(
      /^GST of \$75\.01 may never have been claimed \(GST overpaid, a credit error\)\. It is for the \S+ decrease of 20 Jul 2026\. Check this BAS as lodged\. /,
    );
    // Re-review 2 (DL-1747).
    expect(own[0]?.message).toContain('Why: this BAS was lodged on 21 Sep 2026 and recorded on ');
    expect(own[0]?.message).toContain(
      `the BAS for July 2026 was not recorded until ${written(today)}`,
    );

    const sep = await prepare(x, SEP);
    expect(sep.carriedIn).toEqual([]);
    const next = find(sep.lodgedBasWarnings, STALE);
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject(p(AUG));
    expect(ids(next[0])).toEqual([d]);
    expect(next[0]?.message).toContain('Check the BAS for August 2026 as lodged.');
    expect(next[0]?.message).toContain('Why: the BAS for August 2026 was lodged on 21 Sep 2026');
    expect(next[0]?.message).toMatch(
      /If neither that BAS nor any other has claimed this decrease, add \$75\.01 to 1B on this BAS and keep a note\. Claim it once only\./,
    );
    expect(next[0]?.message).not.toMatch(/Nothing to correct/);
    // October: no lodgement with a snapshot after August yet, so still the next BAS.
    expect(ids(find((await prepare(x, OCT)).lodgedBasWarnings, STALE)[0])).toEqual([d]);
  });

  it('control: July recorded on its lodgement day, before August was lodged: no warning', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    expect((await prepare(x, AUG, '2026-09-21')).carriedIn.map((m) => m.sourceId)).toEqual([d]);
    await lodgeAt(x, AUG, '2026-09-21', at('2026-09-21'));
    expect(find((await prepare(x, AUG)).lodgedBasWarnings, STALE)).toEqual([]);
    expect(find((await prepare(x, SEP)).lodgedBasWarnings, STALE)).toEqual([]);
  });

  it('control: August recorded late, but July was recorded before August was lodged: no warning', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    await lodge(x, AUG, '2026-09-21');
    expect(find((await prepare(x, AUG)).lodgedBasWarnings, STALE)).toEqual([]);
    expect(find((await prepare(x, SEP)).lodgedBasWarnings, STALE)).toEqual([]);
  });

  it('reverse: September claimed it on its lodgement day (August had no record) but is stored as leaving it out; October carries nothing and warns', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    // August claims it on 21 Sep, not recorded; September (21 Oct) claims it again (C1 warns).
    expect((await prepare(x, AUG, '2026-09-21')).carriedIn.map((m) => m.sourceId)).toEqual([d]);
    const sepThen = await prepare(x, SEP, '2026-10-21');
    expect(sepThen.carriedIn.map((m) => m.sourceId)).toEqual([d]);
    expect(ids(find(sepThen.lodgedBasWarnings, 'CARRIED_PAST_UNRECORDED_PERIOD')[0])).toEqual([d]);
    // Both recorded on 23 December: August stores the claim; September is stored without it.
    await lodge(x, AUG, '2026-09-21');
    const recSep = await lodge(x, SEP, '2026-10-21');
    expect((recSep.snapshot?.decreases ?? []).map((m) => m.sourceId)).toEqual([]);
    const own = find((await prepare(x, SEP)).lodgedBasWarnings, STALE);
    expect(own).toHaveLength(1);
    expect(ids(own[0])).toEqual([d]);
    expect(own[0]?.message).toMatch(/^GST of \$75\.01 may be claimed twice/);
    expect(own[0]?.message).toMatch(
      /Why: LedgerForce would have claimed this decrease in this BAS on its lodgement day, 21 Oct 2026\. It was left out when this BAS was recorded on /,
    );
    expect(own[0]?.message).toContain(
      'because the BAS for August 2026 was already recorded as claiming it.',
    );
    const oct = find((await prepare(x, OCT)).lodgedBasWarnings, STALE);
    expect(oct[0]).toMatchObject(p(SEP));
    expect(ids(oct[0])).toEqual([d]);
    expect(oct[0]?.message).toMatch(/a debit error/);
  });
});

describe('SS-PLAT-485: S1 text on lodged BASs and for periods not yet due (t1, t2) [T-0457]', () => {
  it('a lodged August that carried the decrease gets no before-lodging advice', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    await lodgeAt(x, AUG, '2026-09-21', at('2026-09-21'));
    const w = find((await prepare(x, AUG)).lodgedBasWarnings, 'LATER_PERIOD_NOT_RECORDED')[0];
    expect(ids(w)).toEqual([d]);
    expect(w?.message).toMatch(
      /this lodged BAS claimed it as well: record that lodgement and check both BASs as lodged/,
    );
    expect(w?.message).not.toMatch(/before you lodge this BAS|leave it out here/);
  });

  it('quarterly: the days of a quarter not yet ended are said to matter only for a BAS lodged on its own', async () => {
    const x = await fresh([['2026-07-01', 'quarterly']]);
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    // August to September prepared on 15 November: October has ended; the quarter has not.
    const w = find(
      (await prepare(x, ['2026-08-01', '2026-09-30'], '2026-11-15')).lodgedBasWarnings,
      'LATER_PERIOD_NOT_RECORDED',
    )[0];
    expect(w?.periods).toEqual([{ from: '2026-10-01', to: '2026-10-31' }]);
    expect(w?.message).toMatch(
      /The days 2026-10-01\.\.2026-10-31 are in a quarterly BAS period that has not ended: they matter only if a BAS was lodged for some of those days on their own/,
    );
    expect(w?.message).toMatch(/before you lodge this BAS/);
    // Monthly: no such sentence.
    const y = await fresh();
    const e = await decreaseAt(y, '2026-07-20', at('2026-07-20'));
    await lodgeAt(y, JUL, '2026-08-21', at('2026-08-21'));
    await issueAt(y, e, '2026-08-25', at('2026-08-25'));
    const m = find(
      (await prepare(y, AUG, '2026-11-15')).lodgedBasWarnings,
      'LATER_PERIOD_NOT_RECORDED',
    )[0];
    expect(ids(m)).toEqual([e]);
    expect(m?.message).not.toMatch(/has not ended/);
  });
});
