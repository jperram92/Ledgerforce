/**
 * T-0464 accounting re-review 5 (`.agent/evidence/T-0464/accounting-review-5.md`; ADR-0140 A13
 * R30e, DL-1847). Against a real PostgreSQL as lf_app; histories play on their true days, from
 * February 2026.
 *
 * SS-PLAT-561:
 * - v1: one function (`carryOf`) decides whether LedgerForce carries a decrease in by itself (no
 *   lodged record claims it) or it is claimed by hand (a record still claims it). The waiting list
 *   says which, and the carry follows what it says.
 * - v2: on a lodged BAS, a decrease no record claims, note held: the next BAS you lodge already
 *   carries it in; the text never says to claim it.
 * - v3: no note held and a count of one: the warning on the lodged BASs adds "If you cannot get
 *   the note, pay back the last claim too", and the form offers that claim for payback. After it,
 *   the count is nought and the lodged total is the true total (nothing, with no note).
 */
import Decimal from 'decimal.js';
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
  startHistory(b, `01900000-0000-7000-8000-0000000475${String(k++)}`, [['2026-01-01', 'monthly']]);
const M = (m: string, e: string): Period => [`2026-${m}-01`, `2026-${m}-${e}`];
const FEB = M('02', '28');
const MAR = M('03', '31');
const APR = M('04', '30');
const MAY = M('05', '31');
const JUN = M('06', '30');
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
const entered = (
  x: History,
  id: string,
  d: string,
  claim: boolean,
  corrections: ReturnType<typeof dc>[] = [],
) =>
  restate(x, id, {
    kind: 'entered',
    claimed: claim ? c(d) : [],
    checked: c(d),
    corrections,
    reason: 'As lodged',
  });
const one = async (x: History, p: Period, code: string) => {
  const ws = find((await prepare(x, p)).lodgedBasWarnings, code);
  expect(ws, `${code} on ${p[0]}`).toHaveLength(1);
  return ws[0]?.message ?? '';
};
const texts = async (x: History, p: Period) =>
  (await prepare(x, p)).lodgedBasWarnings.map((w) => w.message);
const LAST = 'If you cannot get the note, pay back the last claim too';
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
const offered = async (x: History, lodgementId: string, source: string) =>
  (
    await x.f.inTenant((trx) =>
      lodgedBasCorrectionSources(trx, { companyId: x.f.companyId, lodgementId }),
    )
  )
    .find((s) => s.lodgementId === source)
    ?.claimed.map((m) => m.sourceId) ?? [];
const history = async (note: boolean) => {
  const x = await start();
  const d = await decreaseAt(x, '2026-02-20', at('2026-02-20'), '2026-02-01');
  if (note) await issueAt(x, d, '2026-02-25', at('2026-02-25'));
  return { x, d };
};

describe('SS-PLAT-561: re-review 5, the carry promise, the lodged BAS texts and the note that never comes [T-0464]', () => {
  it(
    'v1: claimed in February without a note and paid back in March: the waiting list says to claim it by hand, and it is not carried',
    async () => {
      const { x, d } = await history(false);
      const f = await lodge(x, FEB);
      await entered(x, f, d, true);
      const m = await lodge(x, MAR);
      await entered(x, m, d, false, [dc(f, d)]);
      const w = (await prepare(x, APR)).waitingForNotes.find((q) => q.sourceId === d);
      expect(w?.carry).toBe('by_hand');
      await issueAt(x, d, '2026-04-10', at('2026-04-10'));
      const apr = await prepare(x, APR);
      expect(apr.carriedIn.map((q) => q.sourceId)).not.toContain(d);
      expect(await one(x, APR, 'DECREASE_CLAIM_COUNT')).toMatch(/Next step: claim \$75\.01/);
    },
    T,
  );

  it(
    'v1: left out of February with no note and claimed by no record: the waiting list says it is carried, and it is',
    async () => {
      const { x, d } = await history(false);
      const f = await lodge(x, FEB);
      await entered(x, f, d, false);
      const w = (await prepare(x, MAR)).waitingForNotes.find((q) => q.sourceId === d);
      expect(w?.carry).toBe('automatic');
      await issueAt(x, d, '2026-03-10', at('2026-03-10'));
      expect((await prepare(x, MAR)).carriedIn.map((q) => q.sourceId)).toContain(d);
    },
    T,
  );

  it(
    'v2: paid back in March, February revised out, note held: March says the next BAS already carries it in, never to claim it',
    async () => {
      const { x, d } = await history(true);
      const f = await lodge(x, FEB);
      await entered(x, f, d, true);
      const m = await lodge(x, MAR);
      await entered(x, m, d, false, [dc(f, d)]);
      await restate(x, f, {
        kind: 'revision',
        revisedOn: '2026-12-01',
        claimed: [],
        checked: c(d),
        reason: 'Claim taken out',
      });
      const mar = await one(x, MAR, 'DECREASE_CLAIM_COUNT');
      expect(mar).toContain(
        'Next step: the next BAS you lodge already carries it in: lodge it as prepared',
      );
      expect(mar).not.toMatch(/Next step: claim/);
      expect(await one(x, APR, 'DECREASE_CLAIM_COUNT')).toContain(
        'Next step: this BAS already claims it: lodge it',
      );
      expect((await prepare(x, APR)).carriedIn.map((q) => q.sourceId)).toContain(d);
    },
    T,
  );

  it(
    'v3: claimed twice with no note, one paid back: the lodged BASs add the last payback, the form offers it, and then the total is right',
    async () => {
      const { x, d } = await history(false);
      const f = await lodge(x, FEB);
      await entered(x, f, d, true);
      const m = await lodge(x, MAR);
      await entered(x, m, d, true);
      const a = await lodge(x, APR);
      await entered(x, a, d, false, [dc(f, d)]);
      for (const p of [FEB, MAR, APR]) {
        const t = await one(x, p, 'DECREASE_CLAIM_COUNT');
        expect(t).toContain('In all, GST is under-paid by $75.01');
        expect(t).toContain(
          `${LAST}: pay back $75.01 (one claim) on the next BAS you lodge where the ATO allows`,
        );
      }
      const y = await lodge(x, MAY);
      // The claim still standing is offered for payback; the one paid back is not.
      expect(await offered(x, y, m)).toEqual([d]);
      expect(await offered(x, y, f)).toEqual([]);
      await entered(x, y, d, false, [dc(m, d)]);
      expect((await lodgedTotal(x, d)).isZero()).toBe(true);
      for (const p of [FEB, MAR, APR, MAY, JUN]) {
        for (const t of await texts(x, p)) expect(t).not.toContain(LAST);
        for (const w of find((await prepare(x, p)).lodgedBasWarnings, 'DECREASE_CLAIM_COUNT')) {
          expect(w.message).toContain(
            'In all, the GST is right while no adjustment note is held.',
          );
        }
      }
    },
    T,
  );

  it(
    'v3: claimed once with no note and no payback: the lodged BAS says to pay back the last claim if the note cannot be had, and the form offers it',
    async () => {
      const { x, d } = await history(false);
      const f = await lodge(x, FEB);
      await entered(x, f, d, true);
      const t = await one(x, FEB, 'LODGED_ATTRIBUTION_DIFFERS');
      expect(t).toContain(`${LAST}: pay back $75.01 (one claim) on the next BAS you lodge`);
      const m = await lodge(x, MAR);
      expect(await offered(x, m, f)).toEqual([d]);
      await entered(x, m, d, false, [dc(f, d)]);
      expect((await lodgedTotal(x, d)).isZero()).toBe(true);
      for (const p of [FEB, MAR, APR]) {
        for (const s of await texts(x, p)) expect(s).not.toContain(LAST);
      }
      // With the note held, no payback of a single claim is offered.
      const h = await history(true);
      const hf = await lodge(h.x, FEB);
      await entered(h.x, hf, h.d, true);
      expect(await offered(h.x, await lodge(h.x, MAR), hf)).toEqual([]);
    },
    T,
  );
});
