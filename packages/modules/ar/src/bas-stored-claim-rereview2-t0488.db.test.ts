/**
 * SS-PLAT-503, SS-PLAT-504 — T-0488 accounting re-review 2 (X1 to X8; ADR-0140 A9, DL-1747).
 * Against a real PostgreSQL as lf_app; histories play on their true days.
 *
 * - X1: a contract reference names the contract, not the decrease. Two decreases on one contract,
 *   10 Jul (claimed in July) and 20 Jul (never claimed): the text identifies the decrease by
 *   reference and date, then says "this decrease". Two decreases of one contract on one day are
 *   told apart by their GST.
 * - X2: the amount to add is given. X3: the BAS to correct is named; on a same-day tie, the BAS for
 *   the later period. X4: "a BAS for a later period than". X5, X6: only the relevant record is the
 *   cause, and the ceiling holds with several late records. "If only one claimed it, nothing needs
 *   correcting."
 *
 * LF_BAS_TEXTS_OUT, when set, receives every text (evidence); quiet otherwise.
 */
import { appendFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  at,
  closeHistories,
  contractDecreasesAt,
  decreaseAt,
  find,
  ids,
  issueAt,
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
const tenant = (n: number) => `01900000-0000-7000-8000-0000004886${String(n)}`;
const STALE = 'STORED_CLAIM_AFTER_LODGEMENT_DAY';
/**
 * Set from the real longest form (re-review 2 X6): "claimed twice" with both BASs lodged on one
 * day, 125 words; a BAS in between, 122; several late records with ranges that are not whole
 * months, 116 (was 128 before X5).
 */
const CEILING = 125;
const words = (t: string) => t.split(/\s+/).length;

const b = newHistoryBase();
let n = 10;
const fresh = async (fr?: Parameters<typeof startHistory>[2]): Promise<History> =>
  startHistory(b, tenant(++n), fr);
const report = (tag: string, t: string) => {
  const out = process.env['LF_BAS_TEXTS_OUT'];
  if (out) appendFileSync(out, `[${tag}] (${String(words(t))} words)\n${t}\n\n`);
};
async function textOf(x: History, p: Period, tag: string, asAt?: string) {
  const w = find((await prepare(x, p, asAt)).lodgedBasWarnings, STALE);
  expect(w).toHaveLength(1);
  const t = w[0]?.message ?? '';
  report(tag, t);
  expect(words(t)).toBeLessThanOrEqual(CEILING);
  return { t, w: w[0] };
}

beforeAll(async () => {
  await startHistory(b, tenant(10));
}, 300_000);

afterAll(async () => {
  await closeHistories(b);
});

describe('SS-PLAT-503: the decrease is identified by reference and date, and the amount to add is given (re-review 2 X1, X2, X4, X5) [T-0488]', () => {
  it('one contract, two decreases: 10 Jul claimed in July, 20 Jul never claimed; September names the 20 Jul decrease', async () => {
    const x = await fresh();
    const {
      reference,
      ids: [first = '', second = ''],
    } = await contractDecreasesAt(x, [
      ['2026-07-10', '9249.90', at('2026-07-10')],
      ['2026-07-20', '8499.80', at('2026-07-20')],
    ]);
    await issueAt(x, first, '2026-07-12', at('2026-07-12'));
    await issueAt(x, second, '2026-08-25', at('2026-08-25'));
    await prepare(x, JUL, '2026-08-21');
    await lodgeAt(x, JUL, '2026-08-21', at('2026-11-02', 1));
    await lodgeAt(x, AUG, '2026-09-21', at('2026-11-02', 2));
    const { t, w } = await textOf(
      x,
      SEP,
      'credit, one contract with two decreases (September)',
      '2026-11-10',
    );
    expect(ids(w)).toEqual([second]);
    expect(t).toBe(
      'GST of $75.01 may never have been claimed (GST overpaid, a credit error). ' +
        `It is for the ${reference} decrease of 20 Jul 2026. ` +
        'Check the BAS for August 2026 as lodged. If neither that BAS nor any other has claimed ' +
        'this decrease, add $75.01 to 1B on this BAS and keep a note. Claim it once only. ' +
        'Why: the BAS for August 2026 was lodged on 21 Sep 2026 and recorded on 2 Nov 2026. It is ' +
        'stored as claiming this decrease, but LedgerForce would not have claimed it on the ' +
        'lodgement day, because the BAS for July 2026 was not recorded until 2 Nov 2026.',
    );
  });

  it('two decreases of one contract on one day are told apart by their GST', async () => {
    const x = await fresh();
    const {
      reference,
      ids: [first = '', second = ''],
    } = await contractDecreasesAt(x, [
      ['2026-07-20', '9249.90', at('2026-07-20')],
      ['2026-07-20', '8399.80', at('2026-07-20', 1)],
    ]);
    await issueAt(x, first, '2026-07-21', at('2026-07-21'));
    await issueAt(x, second, '2026-08-25', at('2026-08-25'));
    await prepare(x, JUL, '2026-08-21');
    await lodgeAt(x, JUL, '2026-08-21', at('2026-11-02', 1));
    await lodgeAt(x, AUG, '2026-09-21', at('2026-11-02', 2));
    const { t, w } = await textOf(
      x,
      SEP,
      'credit, two decreases of one contract on one day (September)',
      '2026-11-10',
    );
    expect(ids(w)).toEqual([second]);
    expect(t).toContain(`It is for the ${reference} decrease of 20 Jul 2026 with GST of $85.01. `);
    expect(t).toContain('add $85.01 to 1B on this BAS');
  });

  it('a BAS in between says "a BAS for a later period than" the claiming BAS; the own page says "your next BAS"', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-11-02', 1));
    await lodgeAt(x, SEP, '2026-10-21', at('2026-11-02', 2));
    const between = await textOf(x, AUG, 'credit, BAS in between (August)', '2026-11-10');
    expect(between.t).toContain(
      'It is not claimed in this BAS either way. Check the BAS for September 2026 as lodged. ' +
        'If neither that BAS nor any other has claimed this decrease, add $75.01 to 1B on a BAS ' +
        'for a later period than September 2026 and keep a note.',
    );
    const own = await textOf(x, SEP, 'credit, own page (September)');
    expect(own.t).toContain(
      'Check this BAS as lodged. If neither this BAS nor any other has claimed this decrease, add ' +
        '$75.01 to 1B on your next BAS and keep a note. Claim it once only. Why: this BAS was ' +
        'lodged on 21 Oct 2026',
    );
  });

  it('several late records: only the one that matters is the cause, within the ceiling (X5, X6)', async () => {
    const x = await fresh([['2026-07-01', 'quarterly']]);
    const d = await decreaseAt(x, '2026-09-20', at('2026-09-20'));
    await lodgeAt(x, ['2026-07-01', '2026-07-10'], '2026-07-11', at('2026-11-25', 1));
    await lodgeAt(x, ['2026-07-11', '2026-08-31'], '2026-09-01', at('2026-11-25', 2));
    await lodgeAt(x, SEP, '2026-10-01', at('2026-11-25', 3));
    await issueAt(x, d, '2026-10-05', at('2026-10-05'));
    await lodgeAt(x, ['2026-10-01', '2026-11-15'], '2026-11-20', at('2026-11-25', 4));
    const { t } = await textOf(
      x,
      ['2026-11-16', '2026-12-31'],
      'credit, several late records',
      '2027-01-10',
    );
    expect(t).toContain('because the BAS for September 2026 was not recorded until 25 Nov 2026.');
    expect(t).not.toContain('1 Jul 2026 to 10 Jul 2026');
    expect(t).not.toContain('11 Jul 2026 to 31 Aug 2026');
  });
});

describe('SS-PLAT-504: the BAS to correct is named, on a tie the later period; one claim needs nothing (re-review 2 X3) [T-0488]', () => {
  it('August lodged first and stored as claiming: correct September', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await lodgeAt(x, AUG, '2026-09-21', at('2026-11-02', 1));
    await lodgeAt(x, SEP, '2026-10-21', at('2026-11-02', 2));
    const { t } = await textOf(
      x,
      OCT,
      'debit, next BAS (October; August lodged first, stored as claiming)',
      '2026-11-21',
    );
    expect(t).toBe(
      'GST of $75.01 may be claimed twice (GST underpaid, a debit error). It is for the RH-1 ' +
        'decrease of 20 Jul 2026. Check the BAS for September 2026 as lodged. The BAS for August ' +
        '2026 is stored as claiming this decrease. If both BASs claimed it, correct the BAS for ' +
        'September 2026 with the ATO: it was lodged later. If only one claimed it, nothing needs ' +
        'correcting. If either claimed it, do not claim it again. Why: LedgerForce would have ' +
        'claimed this decrease in the BAS for September 2026 on its lodgement day, 21 Oct 2026. It ' +
        'was left out when that BAS was recorded on 2 Nov 2026, because the BAS for August 2026 ' +
        'was already recorded as claiming it.',
    );
  });

  it('September lodged before August, August stored as claiming: correct August, lodged later', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await lodgeAt(x, AUG, '2026-10-30', at('2026-11-02', 1));
    await lodgeAt(x, SEP, '2026-10-21', at('2026-11-02', 2));
    const { t } = await textOf(
      x,
      SEP,
      'debit, own page (September; August lodged later, stored as claiming)',
    );
    expect(t).toContain('The BAS for August 2026 is stored as claiming this decrease.');
    expect(t).toContain('correct the BAS for August 2026 with the ATO: it was lodged later.');
  });

  it('both lodged on one day: correct the BAS for the later period', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await prepare(x, AUG, '2026-10-21');
    await prepare(x, SEP, '2026-10-21');
    await lodgeAt(x, AUG, '2026-10-21', at('2026-11-02', 1));
    await lodgeAt(x, SEP, '2026-10-21', at('2026-11-02', 2));
    const { t } = await textOf(x, SEP, 'debit, own page (both lodged on one day)');
    expect(t).toContain(
      'correct the BAS for September 2026 (this BAS) with the ATO: both were lodged that day, and it is for ' +
        'the later period.',
    );
  });
});
