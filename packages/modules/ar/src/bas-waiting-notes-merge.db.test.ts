/**
 * The eight checks for whoever merges second (T-0460 card, "Checks for whoever merges second";
 * T-0460 accounting review 1). T-0464 merged second: the waiting list of T-0460 must read the
 * effective lodgement records that T-0464 adds (entered statements, revisions, corrections,
 * corrections of earlier BASs). One test per check, against a real PostgreSQL as lf_app; histories
 * play on their true days (monthly accruals, a variation decrease with GST 75.01, which needs an
 * adjustment note).
 */
import { afterAll, describe, expect, it } from 'vitest';
import {
  at,
  closeHistories,
  decreaseAt,
  find,
  issueAt,
  lodgeAt,
  newHistoryBase,
  prepare,
  restate,
  startHistory,
  type History,
  type Period,
} from './testing/bas-history.ts';

const b = newHistoryBase();
afterAll(async () => {
  await closeHistories(b);
});
let k = 10;
const T = 300_000;
const start = () => startHistory(b, `01900000-0000-7000-8000-0000000475${String(k++)}`);
const M = (m: string, e: string): Period => [`2026-${m}-01`, `2026-${m}-${e}`];
const JUL = M('07', '31');
const AUG = M('08', '31');
const SEP = M('09', '30');
const OCT = M('10', '31');
const NOV = M('11', '30');
const c = (d: string) => [{ sourceId: d }];
const waiting = async (x: History, p: Period) =>
  (await prepare(x, p)).waitingForNotes.filter((w) => w.sourceId !== '');
const rowsOf = async (x: History, p: Period, d: string) =>
  (await waiting(x, p)).filter((w) => w.sourceId === d);

/** A July decrease without a note; July lodged on 2 August without it (left out). */
const unheldJuly = async () => {
  const x = await start();
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  const j = (await lodgeAt(x, JUL, '2026-08-02', at('2026-08-02'))).lodgement.lodgementId;
  return { x, d, j };
};

describe('T-0460 merge checks: the waiting list reads the effective lodgement records [T-0464]', () => {
  it(
    'check 1: a lodged August shows the record that claims the decrease now, a September statement included',
    async () => {
      const { x, d } = await unheldJuly();
      await lodgeAt(x, AUG, '2026-09-02', at('2026-09-02'));
      expect((await rowsOf(x, AUG, d))[0]?.claimedNowIn).toBeNull();
      await issueAt(x, d, '2026-09-10', at('2026-09-10'));
      const s = (await lodgeAt(x, SEP, '2026-10-02', at('2026-10-02'))).lodgement.lodgementId;
      // September's stored record already carries it; an entered statement says so again.
      await restate(x, s, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'As lodged' });
      expect((await rowsOf(x, AUG, d))[0]?.claimedNowIn).toEqual({ from: SEP[0], to: SEP[1] });
      // The uncovered-days piece and the row's lodgement day come from the effective view.
      expect((await rowsOf(x, AUG, d))[0]).toMatchObject({
        periodFrom: JUL[0],
        lodgedOn: '2026-08-02',
      });
    },
    T,
  );

  it(
    'check 2: an entered BAS that claims an earlier decrease with no note does not also list it as waiting',
    async () => {
      const { x, d } = await unheldJuly();
      const a = (await lodgeAt(x, AUG, '2026-09-02', at('2026-09-02'))).lodgement.lodgementId;
      expect(await rowsOf(x, AUG, d)).toHaveLength(1);
      await restate(x, a, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        reason: 'August claimed it as lodged (no note was held)',
      });
      expect(await rowsOf(x, AUG, d)).toEqual([]);
      expect(await rowsOf(x, SEP, d)).toEqual([]);
    },
    T,
  );

  it(
    'check 3: an earlier BAS later entered as claiming the decrease: not listed on a BAS still to be lodged; shown as claimed now on a lodged one',
    async () => {
      const { x, d, j } = await unheldJuly();
      await lodgeAt(x, AUG, '2026-09-02', at('2026-09-02'));
      await restate(x, j, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'As lodged' });
      expect(await rowsOf(x, SEP, d)).toEqual([]);
      expect((await rowsOf(x, AUG, d))[0]?.claimedNowIn).toEqual({ from: JUL[0], to: JUL[1] });
    },
    T,
  );

  it(
    'check 4: an earlier BAS revised to leave a decrease out comes back to the list without a note; with a note held it is carried in, not listed',
    async () => {
      const { x, d, j } = await unheldJuly();
      await restate(x, j, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'As lodged' });
      expect(await rowsOf(x, AUG, d)).toEqual([]);
      await restate(x, j, {
        kind: 'revision',
        claimed: [],
        checked: c(d),
        revisedOn: '2026-08-20',
        reason: 'No note was held: claim taken out',
      });
      expect(await rowsOf(x, AUG, d)).toHaveLength(1);
      await issueAt(x, d, '2026-08-25', at('2026-08-25'));
      const aug = await prepare(x, AUG);
      expect(aug.waitingForNotes.filter((w) => w.sourceId === d)).toEqual([]);
      expect(aug.carriedIn.map((m) => m.sourceId)).toContain(d);
    },
    T,
  );

  it(
    'check 5: a decrease of an unrecorded period that another BAS claims is not listed, and CLAIMED_IN_ANOTHER_BAS shows once',
    async () => {
      const x = await start();
      // No note: without the claim it would wait on every later BAS.
      const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
      const s = (await lodgeAt(x, SEP, '2026-10-02', at('2026-10-02'))).lodgement.lodgementId;
      await restate(x, s, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'As lodged' });
      for (const p of [AUG, OCT]) expect(await rowsOf(x, p, d)).toEqual([]);
      const listing = async (p: Period) =>
        find((await prepare(x, p)).lodgedBasWarnings, 'CLAIMED_IN_ANOTHER_BAS').filter((w) =>
          w.decreases.some((m) => m.sourceId === d),
        );
      expect(await listing(JUL)).toHaveLength(1);
      for (const p of [AUG, OCT]) expect(await listing(p)).toEqual([]);
    },
    T,
  );

  it(
    'check 6: a decrease claimed twice, or paid back on a later BAS, is not listed',
    async () => {
      const { x, d, j } = await unheldJuly();
      await restate(x, j, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'As lodged' });
      const a = (await lodgeAt(x, AUG, '2026-09-02', at('2026-09-02'))).lodgement.lodgementId;
      await restate(x, a, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'As lodged' });
      for (const p of [AUG, SEP]) expect(await rowsOf(x, p, d)).toEqual([]);
      const s = (await lodgeAt(x, SEP, '2026-10-02', at('2026-10-02'))).lodgement.lodgementId;
      await restate(x, s, {
        kind: 'entered',
        claimed: [],
        corrections: [{ kind: 'double_claim', sourceLodgementId: a, sourceId: d, amount: '75.01' }],
        reason: 'Paid back the double claim',
      });
      for (const p of [OCT, NOV]) expect(await rowsOf(x, p, d)).toEqual([]);

      // Re-review 3 (check 6 mutation): with July not recorded, only the claims of the other BASs
      // keep it off the list. August and September claim it, October pays one claim back.
      const y = await start();
      const e = await decreaseAt(y, '2026-07-20', at('2026-07-20'));
      const ya = (await lodgeAt(y, AUG, '2026-09-02', at('2026-09-02'))).lodgement.lodgementId;
      await restate(y, ya, { kind: 'entered', claimed: c(e), checked: c(e), reason: 'As lodged' });
      const ys = (await lodgeAt(y, SEP, '2026-10-02', at('2026-10-02'))).lodgement.lodgementId;
      await restate(y, ys, { kind: 'entered', claimed: c(e), checked: c(e), reason: 'As lodged' });
      const yo = (await lodgeAt(y, OCT, '2026-11-02', at('2026-11-02'))).lodgement.lodgementId;
      await restate(y, yo, {
        kind: 'entered',
        claimed: [],
        corrections: [
          { kind: 'double_claim', sourceLodgementId: ys, sourceId: e, amount: '75.01' },
        ],
        reason: 'Paid back the double claim',
      });
      expect(await rowsOf(y, NOV, e)).toEqual([]);
    },
    T,
  );

  it(
    'check 7: a corrected lodgement day changes the lodged day on the row and whether the note was held',
    async () => {
      const x = await start();
      const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
      // The note is issued and recorded on 5 August; July lodged on 2 August, recorded on 10 August.
      await issueAt(x, d, '2026-08-05', at('2026-08-05'));
      const j = (await lodgeAt(x, JUL, '2026-08-02', at('2026-08-10'))).lodgement.lodgementId;
      const before = (await prepare(x, AUG)).waitingForNotes;
      expect(before.filter((w) => w.sourceId === d)).toEqual([]);
      // The note was held for August and July left it out (lodged before the note): carried in.
      expect((await prepare(x, AUG)).carriedIn.map((m) => m.sourceId)).toContain(d);
      // A correction: July was really lodged on 8 August, when the note was held. July's record
      // still leaves it out, answered: then it is a credit error July did not claim, carried in.
      await restate(x, j, {
        kind: 'correction',
        claimed: [],
        checked: c(d),
        lodgedOn: '2026-08-08',
        reason: 'Lodgement day mistyped',
      });
      const aug = await prepare(x, AUG);
      expect(aug.waitingForNotes.filter((w) => w.sourceId === d)).toEqual([]);
      // Without a note, the row shows the corrected day.
      const y = await start();
      const e = await decreaseAt(y, '2026-07-20', at('2026-07-20'));
      const jy = (await lodgeAt(y, JUL, '2026-08-02', at('2026-08-02'))).lodgement.lodgementId;
      expect((await rowsOf(y, AUG, e))[0]?.lodgedOn).toBe('2026-08-02');
      await restate(y, jy, {
        kind: 'correction',
        claimed: [],
        lodgedOn: '2026-08-04',
        reason: 'Lodgement day mistyped',
      });
      expect((await rowsOf(y, AUG, e))[0]?.lodgedOn).toBe('2026-08-04');
    },
    T,
  );

  it(
    'check 8: a decrease checked as not claimed on a later BAS is listed once, under its own period',
    async () => {
      const { x, d } = await unheldJuly();
      const a = (await lodgeAt(x, AUG, '2026-09-02', at('2026-09-02'))).lodgement.lodgementId;
      await restate(x, a, {
        kind: 'entered',
        claimed: [],
        checked: c(d),
        reason: 'August did not claim it (no note)',
      });
      const rows = await rowsOf(x, SEP, d);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ periodFrom: JUL[0], periodTo: JUL[1] });
    },
    T,
  );
});
