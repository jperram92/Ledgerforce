/**
 * SS-PLAT-503, SS-PLAT-504 — T-0488 accounting review 1 (V1, V2, V3; ADR-0140 A9 corrected,
 * DL-1709). Against a real PostgreSQL as lf_app; histories play on their true days.
 *
 * - V1: July, August and September are lodged on time and recorded late in one batch, so August is
 *   stored as claiming a July decrease it would not have claimed on its lodgement day. Every text
 *   that tells the preparer to claim the decrease carries the condition that no BAS lodged since
 *   has claimed it, and says to claim it once only: on October, on November after October is
 *   lodged and recorded, on November while October is lodged but not recorded, and on August's own
 *   page.
 * - V2: when a BAS is stored as leaving the decrease out and it may have claimed it, the text says
 *   that if another BAS claimed it too, one of them is corrected with the ATO.
 * - V3: the texts name the BAS and the decrease instead of "it".
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b, GP-060 measure).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  at,
  closeHistories,
  decreaseAt,
  find,
  issueAt,
  lodge,
  lodgeAt,
  newHistoryBase,
  prepare,
  startHistory,
  type History,
  type Period,
} from './testing/bas-history.ts';

const JUL: Period = ['2026-07-01', '2026-07-31'];
const AUG: Period = ['2026-08-01', '2026-08-31'];
const SEP: Period = ['2026-09-01', '2026-09-30'];
const OCT: Period = ['2026-10-01', '2026-10-31'];
const NOV: Period = ['2026-11-01', '2026-11-30'];
const tenant = (n: number) => `01900000-0000-7000-8000-0000004889${String(n)}`;
const STALE = 'STORED_CLAIM_AFTER_LODGEMENT_DAY';
// Re-review 1 W4 (DL-1742) and re-review 2 X1 (DL-1747) reworded the condition; its meaning is
// unchanged: no BAS, the one named or another, has claimed the decrease.
const CONDITION = 'BAS nor any other has claimed this decrease';
const ONCE = /Claim it once only\./;

const b = newHistoryBase();
let n = 10;
const fresh = async (): Promise<History> => startHistory(b, tenant(++n));

beforeAll(async () => {
  await startHistory(b, tenant(10));
}, 300_000);

afterAll(async () => {
  await closeHistories(b);
});

/** The reviewer's history: July to September lodged on time, recorded late in one batch. */
async function batch(x: History) {
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  await issueAt(x, d, '2026-08-25', at('2026-08-25'));
  await lodge(x, JUL, '2026-08-21');
  const aug = await lodge(x, AUG, '2026-09-21');
  expect(
    (aug.snapshot?.decreases ?? [])
      .filter((m) => m.treatment === 'carried_in')
      .map((m) => m.sourceId),
  ).toEqual([d]);
  await lodge(x, SEP, '2026-10-21');
  return d;
}

/** Every stored-claim text that tells the preparer to claim carries the V1 condition. */
function claimTexts(ws: readonly { code: string; message: string }[]) {
  const texts = find(ws as never, STALE).map((w) => w.message);
  for (const t of texts) {
    if (/may never have been claimed/.test(t)) {
      expect(t).toContain(CONDITION);
      expect(t).toMatch(ONCE);
      // V3: no bare "it" for the BAS or the decrease in the instruction.
      expect(t).not.toMatch(/did not claim it\b|claim it in|add it to/);
    }
  }
  return texts;
}

describe('SS-PLAT-503: every claim instruction says to claim once only, if no BAS lodged since has claimed it (review V1, V3) [T-0488]', () => {
  it('October, then November after October is lodged and recorded, and August itself', async () => {
    const x = await fresh();
    await batch(x);
    const oct = claimTexts((await prepare(x, OCT)).lodgedBasWarnings);
    expect(oct).toHaveLength(1);
    expect(oct[0]).toContain(
      'Check the BAS for August 2026 as lodged. If neither that BAS nor any other has claimed this decrease',
    );
    expect(oct[0]).toMatch(
      /add \$75\.01 to 1B on this BAS and keep a note\. Claim it once only\. Why: /,
    );
    await lodge(x, OCT, '2026-11-21');
    // November repeats the warning: LedgerForce cannot see what October claimed by hand.
    const nov = claimTexts((await prepare(x, NOV)).lodgedBasWarnings);
    expect(nov).toHaveLength(1);
    for (const t of nov) expect(t).toContain(CONDITION);
    const own = claimTexts((await prepare(x, AUG)).lodgedBasWarnings);
    expect(own).toHaveLength(1);
    expect(own[0]).toContain(
      'Check this BAS as lodged. If neither this BAS nor any other has claimed this decrease',
    );
    expect(own[0]).toMatch(ONCE);
  });

  it('November while October is lodged but not yet recorded', async () => {
    const x = await fresh();
    await batch(x);
    const texts = [
      ...claimTexts((await prepare(x, OCT)).lodgedBasWarnings),
      ...claimTexts((await prepare(x, NOV)).lodgedBasWarnings),
    ];
    // October and November both warn while October is not recorded.
    expect(texts).toHaveLength(2);
  });
});

describe('SS-PLAT-504: a BAS stored as leaving a decrease out says to correct one BAS with the ATO if both claimed it (review V2) [T-0488]', () => {
  it('August claims the decrease, September claims it again; both recorded late', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    // August is lodged on 21 Sep and recorded only on 23 Oct, after September was lodged.
    await prepare(x, SEP, '2026-10-21');
    await lodgeAt(x, AUG, '2026-09-21', at('2026-10-23'));
    await lodgeAt(x, SEP, '2026-10-21', at('2026-10-23', 1));
    const all = [
      ...find((await prepare(x, SEP)).lodgedBasWarnings, STALE),
      ...find((await prepare(x, OCT)).lodgedBasWarnings, STALE),
    ].map((w) => w.message);
    const twice = all.filter((t) => /may be claimed twice/.test(t));
    expect(twice.length).toBeGreaterThan(0);
    for (const t of twice) {
      // Re-review 1 W1 (DL-1742): the other BAS is named and the one lodged later is corrected.
      expect(t).toMatch(
        /correct the BAS for \w+ 2026(?: \(this BAS\))? with the ATO: it was lodged later/,
      );
      expect(t).toMatch(/do not claim it again/);
    }
  });
});
