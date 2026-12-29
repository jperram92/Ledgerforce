/**
 * SS-PLAT-560..SS-PLAT-562 — T-0464 accounting review 1 (ADR-0140 A11, DL-1783..DL-1785). Against
 * a real PostgreSQL as lf_app; histories play on their true days. The rule behind every case: the
 * record says what was really lodged, even when that was wrong, and LedgerForce warns until the
 * error is dealt with. It never refuses the truth and never advises a false entry.
 *
 * - SS-PLAT-560 (B1, M5, minor 3): statements hold the labels as presented on the BAS (G7 and G18
 *   included, never negative, cents at most), only the labels given; every version keeps its
 *   labels; 1A and 1B that disagree with the record's claims warn and are not refused.
 * - SS-PLAT-561 (B2, M4): a later BAS that claimed a decrease of an unrecorded earlier period is
 *   believed: the earlier period leaves it out and names the BAS that claimed it, and recording
 *   that period works. A decrease claimed on two BASs is recorded as such and warns on both until
 *   one is revised.
 * - SS-PLAT-562 (M1, M2, M3, M6, minors 1 and 2): a warning is settled only by an explicit answer
 *   for the decrease (checked), by the BAS concerned; the order check uses the first claim; a
 *   revision needs a confirmation that it was lodged with the ATO; a correction keeps the revision
 *   day; revisions recorded out of order warn.
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b).
 */
import { Money } from '@ledgerforce/shared/money';
import { afterAll, describe, expect, it } from 'vitest';
import { LodgedBasError } from './bas-lodged-snapshot.ts';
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
const T = 400_000;
const start = () => startHistory(b, `01900000-0000-7000-8000-0000000469${String(k++)}`);
const M = (m: string, e: string): Period => [`2026-${m}-01`, `2026-${m}-${e}`];
const JUL = M('07', '31');
const AUG = M('08', '31');
const SEP = M('09', '30');
const c = (d: string) => [{ sourceId: d }];
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'OK';
  } catch (e) {
    if (e instanceof LodgedBasError) return e.code;
    throw e;
  }
};
const messages = async (x: History, p: Period) =>
  (await prepare(x, p)).lodgedBasWarnings.map((w) => w.message).join('\n');

/** July claims a decrease of 20 Jul (note 25 Jul), recorded on its lodgement day. */
const claimedJul = async () => {
  const x = await start();
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  await issueAt(x, d, '2026-07-25', at('2026-07-25'));
  const j = await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
  return { x, d, j: j.lodgement.lodgementId };
};

describe('SS-PLAT-560: statements hold the labels as presented on the BAS [T-0464 B1, M5]', () => {
  it(
    'the form label set (G7, G18) is stored as presented; only the labels given; no 0.00 fill',
    async () => {
      const { x, d, j } = await claimedJul();
      const form = {
        G1: '9900.00',
        G2: '0.00',
        G3: '0.00',
        G4: '0.00',
        G7: '0.00',
        G10: '0.00',
        G11: '0.00',
        G13: '0.00',
        G14: '0.00',
        G18: '0.00',
        '1A': '0.00',
        '1B': '75.01',
        W1: '0.00',
        W2: '0.00',
      };
      const r = await restate(x, j, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        reason: 'as lodged',
        labels: form,
      });
      expect(r.labelForm).toBe('presented');
      expect(r.labels).toMatchObject({ G7: '0.0000', G18: '0.0000', '1B': '75.0100' });
      const only = await restate(x, j, {
        kind: 'correction',
        claimed: c(d),
        reason: '1A only',
        labels: { '1A': '12.00' },
      });
      expect(only.labels).toEqual({ '1A': '12.0000' });
      expect(only.history.map((v) => v.labels?.['1B'] ?? null)).toEqual([
        expect.anything(),
        '75.0100',
        null,
      ]);
    },
    T,
  );

  it(
    'negative figures, more than cents and labels not on the BAS are refused',
    async () => {
      const { x, d, j } = await claimedJul();
      const entered = (labels: Record<string, string>) =>
        codeOf(restate(x, j, { kind: 'entered', claimed: c(d), reason: 'as lodged', labels }));
      expect(await entered({ '1A': '-12.00' })).toBe('INVALID_STATEMENT');
      expect(await entered({ '1A': '12.3456' })).toBe('INVALID_STATEMENT');
      expect(await entered({ X9: '1.00' })).toBe('INVALID_STATEMENT');
      expect(await entered({ '1A': '' })).toBe('INVALID_STATEMENT');
      expect(await entered({ '1A': '12', G1: '9900.5' })).toBe('OK');
    },
    T,
  );

  it(
    '1B that the record claims nothing for warns (STATEMENT_LABELS_DIFFER), it is not refused',
    async () => {
      const { x, d } = await claimedJul();
      const a = await lodgeAt(x, AUG, '2026-09-21', at('2026-09-21'));
      await restate(x, a.lodgement.lodgementId, {
        kind: 'entered',
        claimed: [],
        checked: c(d),
        reason: 'as lodged',
        // Re-review 3 S3 (A13 R23b, DL-1836): an empty 1A is not known, so the nil 1A is typed.
        labels: { '1A': '0', '1B': '75.01' },
      });
      const w = find((await prepare(x, AUG)).lodgedBasWarnings, 'STATEMENT_LABELS_DIFFER');
      expect(w).toHaveLength(1);
      expect(w[0]?.message).toMatch(/1B/);
    },
    T,
  );
});

describe('SS-PLAT-561: a claim in another BAS is believed; a double claim is recorded and warns [T-0464 B2, M4]', () => {
  it(
    'B2: September claimed an August decrease; August leaves it out, names September, and records',
    async () => {
      const x = await start();
      const d = await decreaseAt(x, '2026-08-20', at('2026-08-20'));
      await issueAt(x, d, '2026-08-25', at('2026-08-25'));
      await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
      const s = await lodgeAt(x, SEP, '2026-10-21', at('2026-10-21'));
      const before = await prepare(x, AUG);
      await restate(x, s.lodgement.lodgementId, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        reason: 'as lodged',
      });
      const aug = await prepare(x, AUG);
      // August no longer claims it: 1A rises by its GST.
      expect(aug.reportedRaw['1A']).toBe(
        Money.of(before.reportedRaw['1A'], 'AUD').add(Money.of('75.01', 'AUD')).toNumericString(),
      );
      const w = find(aug.lodgedBasWarnings, 'CLAIMED_IN_ANOTHER_BAS');
      expect(ids(w[0])).toEqual([d]);
      expect(w[0]).toMatchObject({ from: SEP[0], to: SEP[1] });
      const r = await lodge(x, AUG, '2026-11-21');
      expect(r.snapshot?.decreases.map((m) => `${m.sourceId}:${m.treatment}`)).toEqual([
        `${d}:excluded`,
      ]);
      await prepare(x, AUG);
      await prepare(x, SEP);
    },
    T,
  );

  it(
    'M4: a decrease claimed on two BASs is recorded and warns on both until one is revised',
    async () => {
      const { x, d, j } = await claimedJul();
      const a = await lodgeAt(x, AUG, '2026-09-21', at('2026-09-21'));
      const r = await restate(x, a.lodgement.lodgementId, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        reason: 'as lodged',
      });
      expect(r.decreases.map((m) => m.treatment)).toEqual(['carried_in']);
      for (const p of [JUL, AUG]) {
        const w = find((await prepare(x, p)).lodgedBasWarnings, 'DECREASE_CLAIMED_TWICE');
        expect(ids(w[0])).toEqual([d]);
        expect(w[0]?.message).toMatch(/claimed twice/);
        expect(w[0]?.message).toMatch(/under-?paid/);
      }
      await restate(x, j, {
        kind: 'revision',
        revisedOn: '2026-10-01',
        claimed: [],
        checked: c(d),
        reason: 'revised with the ATO',
      });
      for (const p of [JUL, AUG])
        expect(find((await prepare(x, p)).lodgedBasWarnings, 'DECREASE_CLAIMED_TWICE')).toEqual([]);
    },
    T,
  );
});

describe('SS-PLAT-562: only an explicit answer settles a warning; revisions need the ATO [T-0464 M1-M3, M6]', () => {
  /** July lodged before the note; September recorded first and claims; August recorded late. */
  const lateAugust = async () => {
    const x = await start();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await lodgeAt(x, JUL, '2026-08-02', at('2026-08-02'));
    await issueAt(x, d, '2026-08-10', at('2026-08-10'));
    const s = await lodgeAt(x, SEP, '2026-10-21', at('2026-10-21'));
    const a = await lodgeAt(x, AUG, '2026-09-21', at('2026-10-25'));
    return { x, d, s: s.lodgement.lodgementId, a: a.lodgement.lodgementId };
  };

  it(
    'M1: an unrelated correction on September leaves "cannot rely" on August',
    async () => {
      const { x, d, s } = await lateAugust();
      expect(await messages(x, AUG)).toMatch(/cannot rely/);
      await restate(x, s, { kind: 'correction', claimed: c(d), reason: 'G1 typo' });
      for (const p of [AUG, SEP]) {
        const m = await messages(x, p);
        expect(m).toMatch(/cannot rely/);
        expect(m).not.toMatch(/Nothing to correct/);
      }
    },
    T,
  );

  it(
    'M2: August entered as checked and not claimed settles it, as a preparer confirmation does',
    async () => {
      const { x, d, a } = await lateAugust();
      await restate(x, a, { kind: 'entered', claimed: [], checked: c(d), reason: 'checked' });
      for (const p of [AUG, SEP]) expect(await messages(x, p)).not.toMatch(/cannot rely/);
    },
    T,
  );

  it(
    'M3: a typo correction with unchanged ticks keeps the missed-claim warning; an answer settles it',
    async () => {
      const x = await start();
      const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
      await issueAt(x, d, '2026-08-25', at('2026-08-25'));
      await lodgeAt(x, JUL, '2026-08-21', at('2026-10-05'));
      const a = (await lodgeAt(x, AUG, '2026-09-21', at('2026-10-05', 1))).lodgement.lodgementId;
      const warned = async () =>
        find((await prepare(x, SEP)).lodgedBasWarnings, 'STORED_CLAIM_AFTER_LODGEMENT_DAY');
      expect(await warned()).toHaveLength(1);
      await restate(x, a, { kind: 'correction', claimed: c(d), reason: 'G1 typo' });
      expect(await warned()).toHaveLength(1);
      await restate(x, a, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'checked' });
      expect(await warned()).toHaveLength(0);
    },
    T,
  );

  it(
    'M6: a revision needs a confirmation that it was lodged with the ATO; the reference is kept',
    async () => {
      const { x, j } = await claimedJul();
      expect(
        await codeOf(
          restate(x, j, {
            kind: 'revision',
            revisedOn: '2026-09-10',
            claimed: [],
            reason: 'r',
            lodgedWithAto: false,
          }),
        ),
      ).toBe('INVALID_STATEMENT');
      const r = await restate(x, j, {
        kind: 'revision',
        revisedOn: '2026-09-10',
        claimed: [],
        reason: 'r',
        atoReference: 'ATO-12345',
      });
      expect(r.history.at(-1)).toMatchObject({ atoReference: 'ATO-12345' });
    },
    T,
  );

  it(
    'minor 1: a correction after a revision keeps the revision day; lodging after it is refused',
    async () => {
      const { x, j } = await claimedJul();
      await restate(x, j, { kind: 'revision', revisedOn: '2026-09-10', claimed: [], reason: 'r' });
      expect(
        await codeOf(
          restate(x, j, { kind: 'correction', lodgedOn: '2026-09-20', claimed: [], reason: 'day' }),
        ),
      ).toBe('INVALID_STATEMENT');
      const r = await restate(x, j, {
        kind: 'correction',
        lodgedOn: '2026-08-20',
        claimed: [],
        reason: 'day',
      });
      expect(r).toMatchObject({ lodgedOn: '2026-08-20', revisedOn: '2026-09-10' });
    },
    T,
  );

  it(
    'minor 2: a revision recorded after another but revised earlier warns',
    async () => {
      const { x, d, j } = await claimedJul();
      await restate(x, j, { kind: 'revision', revisedOn: '2026-12-01', claimed: [], reason: 'a' });
      await restate(x, j, {
        kind: 'revision',
        revisedOn: '2026-09-10',
        claimed: c(d),
        reason: 'b',
      });
      expect(
        find((await prepare(x, JUL)).lodgedBasWarnings, 'REVISIONS_OUT_OF_ORDER'),
      ).toHaveLength(1);
    },
    T,
  );
});
