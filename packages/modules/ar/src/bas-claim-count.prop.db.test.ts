/**
 * T-0464 accounting re-review 3 S1 (ADR-0140 A13 R30, DL-1836): one count per decrease, claims less
 * paybacks over every effective lodged BAS. Property over random histories: July claims a decrease
 * (GST 75.01); August, September and October each may claim it too and may pay back any earlier
 * claim; July may then be revised to leave it out. Then:
 *
 * - DECREASE_CLAIM_COUNT shows on the BAS not yet lodged (November) if and only if the decrease was
 *   paid back and its count is below one; DECREASE_CLAIMED_TWICE if and only if the count is two or
 *   more;
 * - following the warning brings the count to one and ends both: a payback taken out of a record
 *   one at a time (count below one), or the double claim paid back on November (two or more).
 *
 * Against a real PostgreSQL as lf_app; each run is a fresh tenant (LF_BAS_COUNT_RUNS, default 6;
 * seed LF_BAS_COUNT_SEED).
 */
import fc from 'fast-check';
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

const RUNS = Number.parseInt(process.env['LF_BAS_COUNT_RUNS'] ?? '6', 10);
const SEED = Number.parseInt(process.env['LF_BAS_COUNT_SEED'] ?? '4641', 10);
const b = newHistoryBase();
afterAll(async () => {
  await closeHistories(b);
});
let k = 100;
const start = () => startHistory(b, `01900000-0000-7000-8000-000000475${String(k++)}`);
const M = (m: string, e: string): Period => [`2026-${m}-01`, `2026-${m}-${e}`];
const PERIODS = [M('07', '31'), M('08', '31'), M('09', '30'), M('10', '31')] as const;
const NOV = M('11', '30');
const DEC = M('12', '31');

interface Step {
  readonly claim: boolean;
  /** Which earlier claimers (by index into the claimers so far) this record pays back. */
  readonly payback: readonly boolean[];
}
const step = fc.record({
  claim: fc.boolean(),
  payback: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
});

describe('SS-PLAT-561: the claim count warns if and only if a decrease is not claimed exactly once [T-0464 re-review 3 S1]', () => {
  it('property: warning iff count is not one; following it brings it to one', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 3, maxLength: 3 }),
        fc.boolean(),
        async (steps, reviseJulyOut) => {
          const x: History = await start();
          const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
          await issueAt(x, d, '2026-07-25', at('2026-07-25'));
          const ids: string[] = [];
          for (const [i, p] of PERIODS.entries()) {
            const on = `2026-${String(i + 8).padStart(2, '0')}-21`;
            ids.push((await lodgeAt(x, p, on, at(on))).lodgement.lodgementId);
          }
          // Model: which records claim it, and every payback record -> sources it pays back.
          const claims = new Set<number>([0]);
          const paybacks = new Map<number, number[]>();
          for (const [i, s] of (steps as readonly Step[]).entries()) {
            const at_ = i + 1;
            const sources = [...claims]
              .filter((c) => c < at_)
              .filter((_, j) => s.payback[j] === true);
            if (s.claim) claims.add(at_);
            await restate(x, ids[at_] ?? '', {
              kind: 'entered',
              claimed: s.claim ? [{ sourceId: d }] : [],
              checked: [{ sourceId: d }],
              corrections: sources.map((c) => ({
                kind: 'double_claim' as const,
                sourceLodgementId: ids[c] ?? '',
                sourceId: d,
                amount: '75.01',
              })),
              reason: 'As lodged',
            });
            if (sources.length) paybacks.set(at_, sources);
          }
          if (reviseJulyOut) {
            await restate(x, ids[0] ?? '', {
              kind: 'revision',
              revisedOn: '2026-12-01',
              claimed: [],
              checked: [{ sourceId: d }],
              reason: 'Claim taken out',
            });
            claims.delete(0);
          }
          const paid = () => [...paybacks.values()].reduce((t, v) => t + v.length, 0);
          const count = () => claims.size - paid();
          const shows = async (p: Period, code: string) =>
            find((await prepare(x, p)).lodgedBasWarnings, code).length > 0;
          expect(await shows(NOV, 'DECREASE_CLAIM_COUNT')).toBe(paid() > 0 && count() < 1);
          expect(await shows(NOV, 'DECREASE_CLAIMED_TWICE')).toBe(count() >= 2);

          // Follow the advice.
          let after = NOV;
          while (paid() > 0 && count() < 1) {
            const [rec = 0, srcs = []] = [...paybacks].at(-1) ?? [];
            const rest = srcs.slice(1);
            await restate(x, ids[rec] ?? '', {
              kind: 'correction',
              claimed: claims.has(rec) ? [{ sourceId: d }] : [],
              corrections: rest.map((c) => ({
                kind: 'double_claim' as const,
                sourceLodgementId: ids[c] ?? '',
                sourceId: d,
                amount: '75.01',
              })),
              reason: 'The payback was not on the BAS as lodged',
            });
            if (rest.length) paybacks.set(rec, rest);
            else paybacks.delete(rec);
          }
          if (count() >= 2) {
            const n = (await lodgeAt(x, NOV, '2026-12-21', at('2026-12-21'))).lodgement.lodgementId;
            const open = [...claims].slice(0, count() - 1);
            await restate(x, n, {
              kind: 'entered',
              claimed: [],
              corrections: open.map((c) => ({
                kind: 'double_claim' as const,
                sourceLodgementId: ids[c] ?? '',
                sourceId: d,
                amount: '75.01',
              })),
              reason: 'Paid back the double claim',
            });
            paybacks.set(4, open);
            after = DEC;
          }
          if (paid() > 0 || claims.size > 0) expect(count()).toBe(1);
          for (const p of [...PERIODS, after]) {
            expect(await shows(p, 'DECREASE_CLAIM_COUNT'), `${p[0]}`).toBe(false);
            expect(await shows(p, 'DECREASE_CLAIMED_TWICE'), `${p[0]}`).toBe(false);
          }
        },
      ),
      { numRuns: RUNS, seed: SEED, endOnFailure: true },
    );
  }, 1_800_000);
});
