/**
 * SS-PLAT-503, SS-PLAT-504 — T-0488 (accounting re-review 5 of T-0457, U1, U3, U4; ADR-0140 A9,
 * DL-1704). Against a real PostgreSQL as lf_app; histories play on their true days.
 *
 * - SS-PLAT-503 (U1): July (decrease, no note) and September are lodged, then recorded in one batch,
 *   so September is stored as claiming the decrease. August, prepared late, is a BAS between the
 *   decrease's own period and the claiming BAS: it shows the stored-claim warning, which says the
 *   decrease is not claimed in August either way. October, the next BAS, says to add it to 1B
 *   (review V1: only if no BAS lodged since has claimed it, and once only).
 * - SS-PLAT-504 (U3, U4): the warning starts with the consequence and the amount, says what to do,
 *   names this BAS as "this BAS" on its own page, and uses written dates.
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
const tenant = (n: number) => `01900000-0000-7000-8000-0000000488${String(n)}`;
const STALE = 'STORED_CLAIM_AFTER_LODGEMENT_DAY';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 2026-12-24 → 24 Dec 2026 (independent of the code's formatter). */
const written = (d: string) =>
  `${String(Number.parseInt(d.slice(8, 10), 10))} ${MONTHS[Number.parseInt(d.slice(5, 7), 10) - 1] ?? ''} ${d.slice(0, 4)}`;

const b = newHistoryBase();
let today = '';
let n = 10;
const fresh = async (): Promise<History> => startHistory(b, tenant(++n));

beforeAll(async () => {
  today = await todayOf(await startHistory(b, tenant(10)));
}, 300_000);

afterAll(async () => {
  await closeHistories(b);
});

/** U1: July and September lodged, recorded later in one batch; September stores the claim. */
async function u1History(x: History) {
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  await prepare(x, JUL, '2026-08-21');
  await issueAt(x, d, '2026-08-25', at('2026-08-25'));
  // September lodged on 21 October: July has no record, so nothing is carried.
  expect((await prepare(x, SEP, '2026-10-21')).carriedIn).toEqual([]);
  await lodge(x, JUL, '2026-08-21');
  const rec = await lodge(x, SEP, '2026-10-21');
  expect(
    (rec.snapshot?.decreases ?? [])
      .filter((m) => m.treatment === 'carried_in')
      .map((m) => m.sourceId),
  ).toEqual([d]);
  return d;
}

describe('SS-PLAT-503: a BAS between the decrease and the BAS stored as claiming it warns (U1) [T-0457, T-0488]', () => {
  it('August prepared late, after July and September were recorded in one batch, names September and says it is not claimed here either way', async () => {
    const x = await fresh();
    const d = await u1History(x);
    const aug = await prepare(x, AUG);
    expect(aug.carriedIn).toEqual([]);
    const w = find(aug.lodgedBasWarnings, STALE);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject(p(SEP));
    expect(ids(w[0])).toEqual([d]);
    expect(w[0]?.message).toMatch(
      /^GST of \$75\.01 may never have been claimed \(GST overpaid, a credit error\)\. /,
    );
    expect(w[0]?.message).toContain('Check the BAS for September 2026 as lodged.');
    // Re-review 2 (DL-1747): the reasons name the lodgement and recording days and the one record
    // that matters.
    expect(w[0]?.message).toContain(
      `Why: the BAS for September 2026 was lodged on 21 Oct 2026 and recorded on ${written(today)}. It is stored as claiming this decrease`,
    );
    expect(w[0]?.message).toContain(
      `the BAS for July 2026 was not recorded until ${written(today)}`,
    );
    expect(w[0]?.message).toMatch(/not claimed in this BAS either way/);
    expect(w[0]?.message).not.toMatch(/to 1B on this BAS/);
    // October, the next BAS after September, says what to do.
    const oct = find((await prepare(x, OCT)).lodgedBasWarnings, STALE);
    expect(oct[0]).toMatchObject(p(SEP));
    expect(oct[0]?.message).toMatch(
      /If neither that BAS nor any other has claimed this decrease, add \$75\.01 to 1B on this BAS and keep a note\. Claim it once only\./,
    );
  });

  it("control: July's own page, and August when July and September were recorded on time, do not warn", async () => {
    const x = await fresh();
    await u1History(x);
    expect(find((await prepare(x, JUL)).lodgedBasWarnings, STALE)).toEqual([]);
    const y = await fresh();
    const d = await decreaseAt(y, '2026-07-20', at('2026-07-20'));
    await lodgeAt(y, JUL, '2026-08-21', at('2026-08-21'));
    await issueAt(y, d, '2026-08-25', at('2026-08-25'));
    await lodgeAt(y, SEP, '2026-10-21', at('2026-10-21'));
    expect(find((await prepare(y, AUG)).lodgedBasWarnings, STALE)).toEqual([]);
  });
});

describe('SS-PLAT-504: the stored-claim warning says the consequence, the amount and what to do (U3, U4) [T-0457, T-0488]', () => {
  it("on the claiming BAS's own page it says this BAS and to claim it in the next BAS", async () => {
    const x = await fresh();
    const d = await u1History(x);
    const own = find((await prepare(x, SEP)).lodgedBasWarnings, STALE);
    expect(ids(own[0])).toEqual([d]);
    expect(own[0]?.message).toMatch(
      /^GST of \$75\.01 may never have been claimed \(GST overpaid, a credit error\)\. It is for the RH-1 decrease of 20 Jul 2026\. Check this BAS as lodged\. If neither this BAS nor any other has claimed this decrease, add \$75\.01 to 1B on your next BAS and keep a note\. Claim it once only\. Why: this BAS was lodged on 21 Oct 2026 and recorded on /,
    );
    expect(own[0]?.message).not.toMatch(/that BAS|\d{4}-\d{2}-\d{2}|later\)/);
    // Review V1-V3 (DL-1709), re-review 1 W2 (DL-1742), re-review 2 X6 (DL-1747): the action comes
    // first; the ceiling for one decrease (130, DL-1755) is in bas-stored-claim-rereview2-t0488.db.test.ts.
    expect(own[0]?.message.split(/\s+/).length).toBeLessThanOrEqual(130);
  });
});
