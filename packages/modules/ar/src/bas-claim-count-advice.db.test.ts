/**
 * T-0464 accounting re-review 4 (`.agent/evidence/T-0464/accounting-review-4.md`; ADR-0140 A13
 * R30d, DL-1840). Against a real PostgreSQL as lf_app; histories play on their true days, from
 * February 2026 so that later BASs can still be lodged.
 *
 * SS-PLAT-561: a decrease's claim count warning states the facts (the count, the BASs, the GST
 * over- or under-paid in all) and then only the NEXT step; after that step the count is taken
 * again. Below one: no note held, get the note first (and it is on the waiting list); note held,
 * claim its GST once on the next BAS you lodge, or, on a BAS that already carries it, lodge that
 * BAS; "then check here again" while more than one step remains. Above one: pay one claim back.
 * - T1: a count of -1 never says to claim twice its GST.
 * - T2: with no note held, no claim is advised and the decrease is on the waiting list.
 * - u1: three claims say three times and the full amount; u5: wording; u4: an entered statement
 *   does not end REVISIONS_OUT_OF_ORDER; u3: the form is offered every payback its record holds.
 */
import { Decimal } from 'decimal.js';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { lodgedBasCorrectionSources } from './bas-lodged-statement.ts';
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
const T = 400_000;
const start = () =>
  startHistory(b, `01900000-0000-7000-8000-0000000474${String(k++)}`, [['2026-01-01', 'monthly']]);
const M = (m: string, e: string): Period => [`2026-${m}-01`, `2026-${m}-${e}`];
const FEB = M('02', '28');
const MAR = M('03', '31');
const APR = M('04', '30');
const MAY = M('05', '31');
const JUN = M('06', '30');
const JUL = M('07', '31');
const AUG = M('08', '31');
const ALL = [FEB, MAR, APR, MAY, JUN, JUL, AUG];
const c = (d: string) => [{ sourceId: d }];
const dc = (l: string, d: string) => ({
  kind: 'double_claim' as const,
  sourceLodgementId: l,
  sourceId: d,
  amount: '75.01',
});
const lodgedOn = (p: Period) => {
  const [y = 0, m = 0] = p[1].split('-').map((v) => Number.parseInt(v, 10));
  return `${String(m === 12 ? y + 1 : y)}-${String((m % 12) + 1).padStart(2, '0')}-21`;
};
const lodge = async (x: History, p: Period) =>
  (await lodgeAt(x, p, lodgedOn(p), at(lodgedOn(p)))).lodgement.lodgementId;
const one = async (x: History, p: Period, code: string) => {
  const ws = find((await prepare(x, p)).lodgedBasWarnings, code);
  expect(ws, `${code} on ${p[0]}`).toHaveLength(1);
  return ws[0]?.message ?? '';
};
const none = async (x: History, ps: readonly Period[]) => {
  for (const p of ps) {
    const codes = (await prepare(x, p)).lodgedBasWarnings.map((w) => w.code);
    expect(codes, p[0]).not.toContain('DECREASE_CLAIM_COUNT');
    expect(codes, p[0]).not.toContain('DECREASE_CLAIMED_TWICE');
  }
};
/** The GST the effective lodged records claim for decrease `d`, less what they pay back. */
const lodgedTotal = (x: History, d: string) =>
  x.f.inTenant(async (trx) => {
    const r = (
      await sql<{ claimed: string; paid: string }>`
        SELECT (SELECT coalesce(sum(decrease_tax), 0)::text
                  FROM app.bas_lodgement_record_decrease_effective
                 WHERE company_id = ${x.f.companyId}::uuid AND source_id = ${d}::uuid
                   AND treatment <> 'excluded') AS claimed,
               (SELECT coalesce(sum(amount), 0)::text
                  FROM app.bas_lodgement_included_correction_effective
                 WHERE company_id = ${x.f.companyId}::uuid
                   AND item_key LIKE ${`decrease:%:${d}`}) AS paid`.execute(trx)
    ).rows[0];
    return new Decimal(r?.claimed ?? '0').minus(r?.paid ?? '0');
  });
/** A decrease of 20 February (GST 75.01), its note held before February was lodged when `note`. */
const history = async (note: boolean) => {
  const x = await start();
  const d = await decreaseAt(x, '2026-02-20', at('2026-02-20'), '2026-02-01');
  if (note) await issueAt(x, d, '2026-02-25', at('2026-02-25'));
  return { x, d };
};

describe('SS-PLAT-561: the claim count states the facts and only the next step [T-0464 re-review 4]', () => {
  it(
    'T1: count -1 with no claim left: the open BAS already claims it, lodge it, check again; then claim once',
    async () => {
      const { x, d } = await history(true);
      const feb = await lodge(x, FEB);
      const mar = await lodge(x, MAR);
      await lodge(x, APR);
      await lodge(x, MAY);
      await restate(x, mar, {
        kind: 'entered',
        claimed: [],
        corrections: [dc(feb, d)],
        reason: 'r',
      });
      await restate(x, feb, {
        kind: 'revision',
        revisedOn: '2026-12-01',
        claimed: [],
        checked: c(d),
        reason: 'Claim taken out',
      });
      const jun = await prepare(x, JUN);
      expect(jun.carriedIn.map((m) => m.sourceId)).toEqual([d]);
      const m1 = await one(x, JUN, 'DECREASE_CLAIM_COUNT');
      expect(m1).toContain('paid back more often than claimed');
      expect(m1).not.toMatch(/-1 time/);
      expect(m1).toContain('over-paid by $150.02');
      expect(m1).toMatch(/next step: this BAS already claims it: lodge it, then check here again/i);
      expect(m1).not.toMatch(/claim \$150\.02/i);

      await lodge(x, JUN);
      const m2 = await one(x, JUL, 'DECREASE_CLAIM_COUNT');
      expect(m2).toContain('over-paid by $75.01');
      expect(m2).toMatch(/next step: claim \$75\.01 on the next BAS you lodge/i);
      expect(m2).not.toMatch(/check here again/);
      expect(await one(x, JUN, 'DECREASE_CLAIM_COUNT')).toMatch(/claim \$75\.01 on the next BAS/i);

      const jul = await lodge(x, JUL);
      await restate(x, jul, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'Claimed' });
      await none(x, ALL);
      expect((await lodgedTotal(x, d)).equals('75.01')).toBe(true);
    },
    T,
  );

  it(
    'T1: count -1 with a claim left: claim $75.01 on the next BAS, check again, never twice its GST',
    async () => {
      const { x, d } = await history(true);
      const feb = await lodge(x, FEB);
      const mar = await lodge(x, MAR);
      await restate(x, mar, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'Too' });
      const apr = await lodge(x, APR);
      const may = await lodge(x, MAY);
      await restate(x, apr, {
        kind: 'entered',
        claimed: [],
        corrections: [dc(feb, d)],
        reason: 'r',
      });
      await restate(x, may, {
        kind: 'entered',
        claimed: [],
        corrections: [dc(mar, d)],
        reason: 'r',
      });
      await restate(x, mar, {
        kind: 'revision',
        revisedOn: '2026-12-01',
        claimed: [],
        checked: c(d),
        reason: 'Claim taken out',
      });
      expect((await prepare(x, JUN)).carriedIn).toHaveLength(0);
      const m1 = await one(x, JUN, 'DECREASE_CLAIM_COUNT');
      expect(m1).toContain('over-paid by $150.02');
      expect(m1).toMatch(
        /next step: claim \$75\.01 on the next BAS you lodge \(one claim[^)]*\)[^.]*, then check here again/i,
      );
      expect(m1).not.toMatch(/claim \$150\.02/i);
      expect(m1).toMatch(
        /if a payback was not on the BAS as lodged, take it out of that BAS's record/i,
      );

      const jun = await lodge(x, JUN);
      await restate(x, jun, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'Claimed' });
      const m2 = await one(x, JUL, 'DECREASE_CLAIM_COUNT');
      expect(m2).toContain('over-paid by $75.01');
      expect(m2).not.toMatch(/check here again/);
      const jul = await lodge(x, JUL);
      await restate(x, jul, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'Claimed' });
      await none(x, ALL);
      expect((await lodgedTotal(x, d)).equals('75.01')).toBe(true);
    },
    T,
  );

  it(
    'T2: paid back in full with no note held: GST right for now, get the note first, on the waiting list',
    async () => {
      const { x, d } = await history(false);
      const feb = await lodge(x, FEB);
      await restate(x, feb, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'As lodged' });
      const mar = await lodge(x, MAR);
      await restate(x, mar, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'As lodged' });
      const apr = await lodge(x, APR);
      await restate(x, apr, {
        kind: 'entered',
        claimed: [],
        corrections: [dc(feb, d), dc(mar, d)],
        reason: 'Both paid back',
      });
      const may = await prepare(x, MAY);
      expect(may.waitingForNotes.map((m) => m.sourceId)).toEqual([d]);
      const m1 = await one(x, MAY, 'DECREASE_CLAIM_COUNT');
      expect(m1).not.toMatch(/over-paid|under-paid/);
      expect(m1).toMatch(/the GST is right while no adjustment note is held/i);
      expect(m1).toMatch(/next step: get the adjustment note first/i);
      expect(m1).toMatch(/waiting list/);
      expect(m1).not.toMatch(/claim \$75\.01/i);
      // u5: a BAS that paid back twice is named once, with "twice".
      expect(m1.split('April 2026')).toHaveLength(2);
      expect(m1).toMatch(/April 2026 \(lodged 21 May 2026\) twice/);

      await issueAt(x, d, '2026-06-02', at('2026-06-02'));
      const m2 = await one(x, MAY, 'DECREASE_CLAIM_COUNT');
      expect(m2).toContain('over-paid by $75.01');
      expect(m2).toMatch(/next step: claim \$75\.01 on the next BAS you lodge/i);
      expect(m2).not.toMatch(/check here again/);
      const mayId = await lodge(x, MAY);
      await restate(x, mayId, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'Claimed' });
      await none(x, ALL);
      expect((await lodgedTotal(x, d)).equals('75.01')).toBe(true);
    },
    T,
  );

  it(
    'u1: three claims say three times and the full amount; the next step pays back one claim',
    async () => {
      const { x, d } = await history(true);
      await lodge(x, FEB);
      const mar = await lodge(x, MAR);
      await restate(x, mar, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'Too' });
      const apr = await lodge(x, APR);
      await restate(x, apr, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'Too' });
      const m = await one(x, MAY, 'DECREASE_CLAIMED_TWICE');
      expect(m).toContain('claimed 3 times');
      expect(m).not.toContain('claimed twice');
      expect(m).toContain('under-paid by $150.02');
      expect(m).toMatch(/next step: pay back \$75\.01 \(one claim\)/i);
      expect(m).toMatch(/then check here again/);
    },
    T,
  );

  it(
    'u4: an entered statement after revisions out of order does not end REVISIONS_OUT_OF_ORDER',
    async () => {
      const { x, d } = await history(true);
      const feb = await lodge(x, FEB);
      await restate(x, feb, {
        kind: 'revision',
        revisedOn: '2026-12-01',
        claimed: [],
        checked: c(d),
        reason: 'a',
      });
      await restate(x, feb, {
        kind: 'revision',
        revisedOn: '2026-09-10',
        claimed: c(d),
        reason: 'b',
      });
      await one(x, FEB, 'REVISIONS_OUT_OF_ORDER');
      await restate(x, feb, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'e' });
      await one(x, FEB, 'REVISIONS_OUT_OF_ORDER');
      await restate(x, feb, {
        kind: 'revision',
        revisedOn: '2026-12-05',
        claimed: c(d),
        reason: 'c',
      });
      expect(
        find((await prepare(x, FEB)).lodgedBasWarnings, 'REVISIONS_OUT_OF_ORDER'),
      ).toHaveLength(0);
    },
    T,
  );

  it(
    'u3: the statement form is offered the payback the record holds, even when it is no longer an open double claim',
    async () => {
      const { x, d } = await history(true);
      const feb = await lodge(x, FEB);
      const mar = await lodge(x, MAR);
      await restate(x, mar, {
        kind: 'entered',
        claimed: [],
        corrections: [dc(feb, d)],
        reason: 'r',
      });
      const sources = await x.f.inTenant((trx) =>
        lodgedBasCorrectionSources(trx, { companyId: x.f.companyId, lodgementId: mar }),
      );
      expect(sources.find((s) => s.lodgementId === feb)?.claimed.map((c) => c.sourceId)).toEqual([
        d,
      ]);
    },
    T,
  );
});
