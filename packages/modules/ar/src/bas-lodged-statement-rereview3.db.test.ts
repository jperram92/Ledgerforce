/**
 * T-0464 accounting re-review 3 (`.agent/evidence/T-0464/accounting-review-3.md`; ADR-0140 A13,
 * DL-1836). Against a real PostgreSQL as lf_app; histories play on their true days.
 *
 * - SS-PLAT-561 (S1): one count per decrease over every effective lodged BAS: claims less paybacks.
 *   Exactly once is right; a payback that leaves it below once warns with the count, the BASs by
 *   lodgement day, the GST and its direction and what to do, and following that ends it. A label
 *   correction of a BAS with no entered 1A and 1B warns.
 * - SS-PLAT-562 (S2): REVISIONS_OUT_OF_ORDER ends only when its question is answered; a correction
 *   carries the revision day and the answer along.
 * - SS-PLAT-560 (S3, m3): an empty 1A or 1B is not known: the check says it cannot compare and which
 *   figure is missing; a typed 0 is compared. Negative amounts read "-$20.00".
 * - m2: the waiting list names the first lodged claimer, as the warnings do.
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
  restateAt,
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
const start = () => startHistory(b, `01900000-0000-7000-8000-0000000473${String(k++)}`);
const M = (m: string, e: string): Period => [`2026-${m}-01`, `2026-${m}-${e}`];
const JUL = M('07', '31');
const AUG = M('08', '31');
const SEP = M('09', '30');
const OCT = M('10', '31');
const NOV = M('11', '30');
const ALL = [JUL, AUG, SEP, OCT, NOV];
const c = (d: string) => [{ sourceId: d }];
const dc = (l: string, d: string) => ({
  kind: 'double_claim' as const,
  sourceLodgementId: l,
  sourceId: d,
  amount: '75.01',
});
const lb = (l: string, amount: string) => ({
  kind: 'labels' as const,
  sourceLodgementId: l,
  amount,
});
const warningsOf = async (x: History, p: Period, code: string) =>
  find((await prepare(x, p)).lodgedBasWarnings, code);
/** The periods on which `code` shows. */
const shownOn = async (x: History, code: string) => {
  const out: string[] = [];
  for (const p of ALL) if ((await warningsOf(x, p, code)).length > 0) out.push(p[0].slice(5, 7));
  return out;
};

/**
 * A decrease of 20 Jul (GST 75.01, note 25 Jul) claimed by July; July to October lodged on the 21st
 * of the next month; with `twice`, August's record also claims it (a double claim).
 */
const base = async (twice: boolean) => {
  const x = await start();
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  await issueAt(x, d, '2026-07-25', at('2026-07-25'));
  const id = async (p: Period, on: string) =>
    (await lodgeAt(x, p, on, at(on))).lodgement.lodgementId;
  const j = await id(JUL, '2026-08-21');
  const a = await id(AUG, '2026-09-21');
  if (twice) {
    await restate(x, a, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'Claimed too' });
  }
  const s = await id(SEP, '2026-10-21');
  const o = await id(OCT, '2026-11-21');
  return { x, d, j, a, s, o };
};

const COUNT = 'DECREASE_CLAIM_COUNT';

describe('SS-PLAT-561: one count per decrease: claimed exactly once over all lodged BASs [T-0464 re-review 3 S1]', () => {
  it(
    'S1a: a payback of a decrease claimed once warns with the count, the BASs, the GST over-paid; correcting the payback ends it',
    async () => {
      const { x, d, j, a } = await base(false);
      await restate(x, a, {
        kind: 'entered',
        claimed: [],
        corrections: [dc(j, d)],
        reason: 'Paid back',
      });
      expect(await shownOn(x, COUNT)).toEqual(['07', '08', '11']);
      const m = (await warningsOf(x, AUG, COUNT))[0]?.message ?? '';
      // Re-review 4 u5 (DL-1840): the count in words.
      expect(m).toMatch(/claimed once and paid back as often: in effect not claimed/);
      expect(m).toMatch(/claimed by the BAS for July 2026 \(lodged 21 Aug 2026\)/);
      expect(m).toMatch(/paid back by the BAS for August 2026 \(lodged 21 Sep 2026\)/);
      expect(m).toMatch(/GST is over-paid by \$75\.01/);
      expect(m).toMatch(
        /If a payback was not on the BAS as lodged, take it out of that BAS's record/,
      );
      // Re-review 4 (DL-1840): only the next step.
      expect(m).toMatch(/Next step: claim \$75\.01 on the next BAS you lodge/);
      // Its first remedy: August's record corrected to take the payback out.
      await restate(x, a, {
        kind: 'correction',
        claimed: [],
        corrections: [],
        reason: 'No payback',
      });
      expect(await shownOn(x, COUNT)).toEqual([]);
    },
    T,
  );

  it(
    'S1a: its other remedy, claiming it on a later BAS, also ends it',
    async () => {
      const { x, d, j, a, s } = await base(false);
      await restate(x, a, {
        kind: 'entered',
        claimed: [],
        corrections: [dc(j, d)],
        reason: 'Paid back',
      });
      await restate(x, s, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        reason: 'Claimed again',
      });
      expect(await shownOn(x, COUNT)).toEqual([]);
    },
    T,
  );

  it(
    'S1b, S1c: paid back on two later BASs, or twice in one record: 0 times, over-paid, every BAS named by lodgement day',
    async () => {
      const { x, d, j, a, s, o } = await base(true);
      await restate(x, s, {
        kind: 'entered',
        claimed: [],
        corrections: [dc(a, d)],
        reason: 'Paid back',
      });
      expect(await shownOn(x, COUNT)).toEqual([]);
      expect(await shownOn(x, 'DECREASE_CLAIMED_TWICE')).toEqual([]);
      await restate(x, o, {
        kind: 'entered',
        claimed: [],
        corrections: [dc(j, d)],
        reason: 'Again',
      });
      expect(await shownOn(x, COUNT)).toEqual(['07', '08', '09', '10', '11']);
      const m = (await warningsOf(x, OCT, COUNT))[0]?.message ?? '';
      expect(m).toMatch(/claimed twice and paid back as often: in effect not claimed/);
      expect(m.indexOf('July 2026')).toBeLessThan(m.indexOf('August 2026'));
      expect(m.indexOf('September 2026')).toBeLessThan(m.indexOf('October 2026'));
      expect(m).toMatch(/over-paid by \$75\.01/);

      const y = await base(true);
      await restate(y.x, y.s, {
        kind: 'entered',
        claimed: [],
        corrections: [dc(y.a, y.d), dc(y.j, y.d)],
        reason: 'Both paid back',
      });
      expect(await shownOn(y.x, COUNT)).toEqual(['07', '08', '09', '11']);
    },
    T,
  );

  it(
    'S1d: paid back, then the second claimer revised out too: 0 times, over-paid',
    async () => {
      const { x, d, a, s } = await base(true);
      await restate(x, s, {
        kind: 'entered',
        claimed: [],
        corrections: [dc(a, d)],
        reason: 'Paid back',
      });
      await restate(x, a, {
        kind: 'revision',
        revisedOn: '2026-10-25',
        claimed: [],
        checked: c(d),
        reason: 'Claim taken out',
      });
      expect(await shownOn(x, COUNT)).toEqual(['07', '09', '11']);
      expect((await warningsOf(x, SEP, COUNT))[0]?.message).toMatch(/over-paid by \$75\.01/);
    },
    T,
  );

  it(
    'S1e: a label correction of a BAS with no entered 1A and 1B warns, naming the BAS and the missing figures',
    async () => {
      const { x, j, a } = await base(false);
      await restate(x, a, {
        kind: 'entered',
        claimed: [],
        corrections: [lb(j, '-500.00')],
        reason: 'Corrected July',
      });
      const w = await warningsOf(x, AUG, 'LABEL_CORRECTION_UNCHECKED');
      expect(w).toHaveLength(1);
      expect(w[0]?.message).toMatch(/corrects the GST of the BAS for July 2026 by -\$500\.00/);
      expect(w[0]?.message).toMatch(/no 1A and no 1B are entered for that BAS/);
      // Entering July's labels lets the 1A less 1B check judge the correction.
      await restate(x, j, {
        kind: 'entered',
        claimed:
          (await prepare(x, JUL)).snapshot?.decreases
            .filter((m) => m.treatment !== 'excluded')
            .map((m) => ({ sourceId: m.sourceId })) ?? [],
        labels: { '1A': '0.00', '1B': '0.00' },
        reason: 'As lodged',
      });
      expect(await warningsOf(x, AUG, 'LABEL_CORRECTION_UNCHECKED')).toEqual([]);
    },
    T,
  );
});

describe('SS-PLAT-562: REVISIONS_OUT_OF_ORDER ends only when answered [T-0464 re-review 3 S2]', () => {
  it(
    'revision, revision, correction: the warning stays; confirmed, it stays away through a correction',
    async () => {
      const { x, d, j } = await base(false);
      await restate(x, j, { kind: 'revision', revisedOn: '2026-12-01', claimed: [], reason: 'a' });
      await restate(x, j, {
        kind: 'revision',
        revisedOn: '2026-09-10',
        claimed: c(d),
        reason: 'b',
      });
      expect(await warningsOf(x, JUL, 'REVISIONS_OUT_OF_ORDER')).toHaveLength(1);
      await restate(x, j, { kind: 'correction', claimed: c(d), reason: 'typo' });
      expect(await warningsOf(x, JUL, 'REVISIONS_OUT_OF_ORDER')).toHaveLength(1);
      await restate(x, j, {
        kind: 'revision',
        revisedOn: '2026-09-10',
        claimed: c(d),
        latestConfirmed: true,
        reason: 'The revision of 10 Sept is the latest the ATO holds',
      });
      expect(await warningsOf(x, JUL, 'REVISIONS_OUT_OF_ORDER')).toEqual([]);
      await restate(x, j, { kind: 'correction', claimed: c(d), reason: 'typo again' });
      expect(await warningsOf(x, JUL, 'REVISIONS_OUT_OF_ORDER')).toEqual([]);
    },
    T,
  );
});

describe('SS-PLAT-560: an empty 1A or 1B is not known [T-0464 re-review 3 S3, m3]', () => {
  it(
    'only 1A, or only 1B: cannot compare, names the missing figure, states no payment; a typed 0 compares',
    async () => {
      const { x, d, j } = await base(false);
      await restate(x, j, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        labels: { '1A': '1000.00' },
        reason: 'r',
      });
      expect(await warningsOf(x, JUL, 'STATEMENT_LABELS_DIFFER')).toEqual([]);
      const w = await warningsOf(x, JUL, 'STATEMENT_LABELS_INCOMPLETE');
      expect(w).toHaveLength(1);
      expect(w[0]?.message).toMatch(/1B is not entered/);
      expect(w[0]?.message).toMatch(/cannot compare/);
      expect(w[0]?.message).not.toMatch(/over-paid|under-paid/);
      await restate(x, j, {
        kind: 'correction',
        claimed: c(d),
        labels: { '1B': '75.01' },
        reason: 'r',
      });
      expect((await warningsOf(x, JUL, 'STATEMENT_LABELS_INCOMPLETE'))[0]?.message).toMatch(
        /1A is not entered/,
      );
      await restate(x, j, {
        kind: 'correction',
        claimed: c(d),
        labels: { '1A': '0', '1B': '75.01' },
        reason: 'A nil 1A',
      });
      expect(await warningsOf(x, JUL, 'STATEMENT_LABELS_INCOMPLETE')).toEqual([]);
      const diff = await warningsOf(x, JUL, 'STATEMENT_LABELS_DIFFER');
      // m3: a negative GST reads -$75.01, never $-75.01.
      expect(diff[0]?.message ?? '').not.toMatch(/\$-/);
    },
    T,
  );
});

describe('m2: the waiting list names the first lodged claimer [T-0464 re-review 3 m2]', () => {
  it(
    'claimed by September (lodged first, recorded later) and October: August names September',
    async () => {
      const x = await start();
      const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
      await lodgeAt(x, JUL, '2026-08-02', at('2026-08-02'));
      await lodgeAt(x, AUG, '2026-09-02', at('2026-09-02'));
      const o = (await lodgeAt(x, OCT, '2026-11-02', at('2026-11-02'))).lodgement.lodgementId;
      await restateAt(
        x,
        o,
        { kind: 'entered', claimed: c(d), checked: c(d), reason: 'r' },
        at('2026-11-03'),
      );
      const s = (await lodgeAt(x, SEP, '2026-10-02', at('2026-11-05'))).lodgement.lodgementId;
      await restateAt(
        x,
        s,
        { kind: 'entered', claimed: c(d), checked: c(d), reason: 'r' },
        at('2026-11-06'),
      );
      const row = (await prepare(x, AUG)).waitingForNotes.find((w) => w.sourceId === d);
      expect(row?.claimedNowIn).toEqual({ from: SEP[0], to: SEP[1] });
    },
    T,
  );
});
