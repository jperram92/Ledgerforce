/**
 * SS-PLAT-503, SS-PLAT-504 — T-0488 accounting re-review 1 (W1 to W4; ADR-0140 A9, DL-1742).
 * Against a real PostgreSQL as lf_app; histories play on their true days.
 *
 * - W1: a decrease stored as left out by one BAS and as claimed by another names the BAS stored as
 *   claiming it and says to correct the BAS lodged later, in both lodgement orders: August lodged
 *   first and stored as claiming (September is corrected), and September lodged later and stored
 *   as claiming (September is corrected; August, lodged first, keeps the claim, R10).
 * - W2: the action follows the first sentence on the BAS's own page, the next BAS and a BAS in
 *   between; the reasons come last; each text has a word ceiling.
 * - W3: two decreases, the text works for each one.
 * - W4: the claim condition is "no other BAS has claimed it", which holds whatever the order.
 *
 * LF_BAS_TEXTS_OUT, when set, receives every text for the review (evidence); quiet otherwise.
 */
import { appendFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  at,
  closeHistories,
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
const tenant = (n: number) => `01900000-0000-7000-8000-0000004887${String(n)}`;
const STALE = 'STORED_CLAIM_AFTER_LODGEMENT_DAY';
const FIRST =
  /^GST of \$[\d.,]+(?: in total \(\d decreases\))? may (?:never have been claimed \(GST overpaid, a credit error\)|be claimed twice \(GST underpaid, a debit error\))\. /;
/** Every form of the warning stays within this many words (re-review 1 W2). */
// Re-review 3 (DL-1755, superseding the 125 of DL-1747): 130 words for one decrease, no ceiling for
// a list of decreases.
const CEILING = 130;
const words = (t: string) => t.split(/\s+/).length;

const b = newHistoryBase();
let n = 10;
const fresh = async (): Promise<History> => startHistory(b, tenant(++n));
const report = (tag: string, t: string) => {
  const out = process.env['LF_BAS_TEXTS_OUT'];
  if (out) appendFileSync(out, `[${tag}] (${String(words(t))} words)\n${t}\n\n`);
};
/** The text of the only stored-claim warning of a preparation, checked for shape (W2). */
async function textOf(x: History, p: Period, tag: string, asAt?: string) {
  const w = find((await prepare(x, p, asAt)).lodgedBasWarnings, STALE);
  expect(w).toHaveLength(1);
  const t = w[0]?.message ?? '';
  report(tag, t);
  expect(t).toMatch(FIRST);
  // The action ("Check ...") comes straight after the first sentence (or the "either way" note).
  // Re-review 2 X1: the decrease is identified first ("It is for ..."), then the action.
  expect(t.replace(FIRST, '')).toMatch(
    /^It is for .+?\. (?:(?:It is|They are) not claimed in this BAS either way\. )?Check /,
  );
  expect(t).toMatch(/ Why: /);
  expect(t.indexOf(' Why: ')).toBeGreaterThan(t.indexOf('Check '));
  if ((w[0]?.decreases.length ?? 0) === 1) expect(words(t)).toBeLessThanOrEqual(CEILING);
  return { t, w: w[0] };
}

beforeAll(async () => {
  await startHistory(b, tenant(10));
}, 300_000);

afterAll(async () => {
  await closeHistories(b);
});

const base = async (x: History) => {
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  await issueAt(x, d, '2026-08-25', at('2026-08-25'));
  return d;
};

describe('SS-PLAT-503: the claim instruction comes first and holds whoever claimed it (re-review 1 W2, W4) [T-0488]', () => {
  it('July to September recorded in one batch: October, August itself and a BAS in between', async () => {
    const x = await fresh();
    const d = await base(x);
    await lodgeAt(x, JUL, '2026-08-21', at('2026-11-21', 1));
    await lodgeAt(x, AUG, '2026-09-21', at('2026-11-21', 2));
    await lodgeAt(x, SEP, '2026-10-21', at('2026-11-21', 3));
    const next = await textOf(x, OCT, 'credit, next BAS (October)', '2026-11-21');
    expect(ids(next.w)).toEqual([d]);
    // Missed by both: add it once. Claimed by August only, or by a later BAS only: the condition
    // is false, so nothing is added.
    expect(next.t).toContain(
      'Check the BAS for August 2026 as lodged. If neither that BAS nor any other has claimed ' +
        'this decrease, add $75.01 to 1B on this BAS and keep a note. Claim it once only. Why: ',
    );
    const own = await textOf(x, AUG, 'credit, own page (August)');
    expect(own.t).toContain(
      'Check this BAS as lodged. If neither this BAS nor any other has claimed this decrease, ' +
        'add $75.01 to 1B on your next BAS and keep a note. Claim it once only. Why: this BAS was ' +
        'lodged on',
    );
  });

  it('a BAS in between: July and September recorded in one batch, August prepared', async () => {
    const x = await fresh();
    await base(x);
    await lodgeAt(x, JUL, '2026-08-21', at('2026-11-02', 1));
    await lodgeAt(x, SEP, '2026-10-21', at('2026-11-02', 2));
    const between = await textOf(x, AUG, 'credit, BAS in between (August)', '2026-11-10');
    expect(between.t).toContain(
      'It is not claimed in this BAS either way. Check the BAS for September 2026 as lodged. If ' +
        'neither that BAS nor any other has claimed this decrease, add $75.01 to 1B on a BAS for a ' +
        'later period than September 2026 and keep a note.',
    );
  });

  it('two decreases: the text works for each one (W3)', async () => {
    const x = await fresh();
    await base(x);
    const e = await decreaseAt(x, '2026-07-22', at('2026-07-22'));
    await issueAt(x, e, '2026-08-25', at('2026-08-25'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-11-21', 1));
    await lodgeAt(x, AUG, '2026-09-21', at('2026-11-21', 2));
    const two = await textOf(x, SEP, 'credit, two decreases (September)', '2026-11-21');
    expect(two.t).toContain(
      'For each decrease that neither that BAS nor any other has claimed, add its GST to 1B on ' +
        'this BAS and keep a note. Claim each once only.',
    );
  });
});

describe('SS-PLAT-504: a claim stored on another BAS is named, and the BAS lodged later is corrected, in either order (re-review 1 W1) [T-0488]', () => {
  it('August lodged first and stored as claiming; September stored as leaving it out', async () => {
    const x = await fresh();
    await base(x);
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await prepare(x, SEP, '2026-10-21');
    await lodgeAt(x, AUG, '2026-09-21', at('2026-11-02', 1));
    await lodgeAt(x, SEP, '2026-10-21', at('2026-11-02', 2));
    for (const [p, tag] of [
      [SEP, 'debit, own page (September; the claim stored on August, lodged first)'],
      [OCT, 'debit, next BAS (October; the claim stored on August, lodged first)'],
    ] as const) {
      const { t } = await textOf(x, p, tag, p === OCT ? '2026-11-21' : undefined);
      // The other claim is August's, lodged on 21 Sep, before September (21 Oct): the text names
      // August and says to correct the BAS lodged later, which is September.
      expect(t).toContain('The BAS for August 2026 is stored as claiming this decrease.');
      expect(t).toContain(
        'If both BASs claimed it, correct the BAS for September 2026' +
          (p === SEP ? ' (this BAS)' : '') +
          ' with the ATO: it was lodged later.',
      );
      expect(t).not.toMatch(/lodged since also claimed/);
    }
  });

  it('September lodged later and stored as claiming; August, lodged first, stored as leaving it out', async () => {
    const x = await fresh();
    await base(x);
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await prepare(x, AUG, '2026-09-21');
    await lodgeAt(x, SEP, '2026-10-21', at('2026-10-21'));
    await lodgeAt(x, AUG, '2026-09-21', at('2026-11-02'));
    const { t } = await textOf(
      x,
      AUG,
      'debit, own page (August; the claim stored on September, lodged later)',
    );
    // September (21 Oct) was lodged after August (21 Sep): it is named and is the one corrected.
    expect(t).toContain(
      'Check this BAS as lodged. The BAS for September 2026 is stored as claiming this decrease.',
    );
    expect(t).toContain('correct the BAS for September 2026 with the ATO: it was lodged later.');
  });
});
