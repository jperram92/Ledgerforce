/**
 * SS-PLAT-507 — T-0488 AC-5 (accounting re-review 5, "not verified: speed"; DL-1707). Against a
 * real PostgreSQL as lf_app.
 *
 * Each preparation replays every earlier lodgement recorded after its lodgement day (ADR-0140 A8
 * R17). This measures a preparation for a company with 60 lodgements recorded late, with
 * decreases and notes among them, and keeps a ceiling so a slow replay fails the suite. The
 * measured times are printed (and appended to LF_BAS_TIMING_OUT when set) for the evidence.
 */
import { appendFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays } from './bas-coverage.ts';
import {
  at,
  closeHistories,
  decrease,
  issue,
  lodge,
  lodgeAt,
  newHistoryBase,
  prepare,
  startHistory,
  type History,
  type Period,
} from './testing/bas-history.ts';

const b = newHistoryBase();
let x: History;
/** The same history with each lodgement recorded on its lodgement day: the baseline. */
let y: History;
/** Worst case: a decrease with a note held in every period, all recorded late in one batch. */
let z: History;
/** 60 two-day BAS periods from 1 July 2026, each lodged the next day and recorded today. */
const PERIODS: Period[] = Array.from({ length: 60 }, (_, k) => {
  const from = addDays('2026-07-01', 2 * k);
  return [from, addDays(from, 1)] as const;
});
/** Ceiling for one preparation (the measured median is recorded in the evidence). */
const CEILING_MS = 5_000;

async function build(h: History, onTime: boolean, every = 6) {
  for (const [k, p] of PERIODS.entries()) {
    if (k % every === 0) {
      const d = await decrease(h, p[0]);
      // Notes for every other decrease, issued two periods later.
      if (k % (2 * every) === 0 || every === 1)
        await issue(h, d, addDays(p[0], every === 1 ? 1 : 4));
    }
  }
  for (const p of PERIODS) {
    const day = addDays(p[1], 1);
    if (onTime) await lodgeAt(h, p, day, at(day));
    else await lodge(h, p, day);
  }
}

async function measure(h: History) {
  const times: number[] = [];
  let warnings = 0;
  for (let i = 0; i < 5; i++) {
    const t0 = process.hrtime.bigint();
    const prep = await prepare(h, ['2026-11-01', '2026-11-30']);
    times.push(Number.parseInt(String((process.hrtime.bigint() - t0) / 1_000_000n), 10));
    warnings = prep.lodgedBasWarnings.length;
  }
  const median = [...times].sort((a, c) => a - c)[2] ?? Number.POSITIVE_INFINITY;
  return { times, median, warnings };
}

beforeAll(async () => {
  x = await startHistory(b, '01900000-0000-7000-8000-000000048890');
  y = await startHistory(b, '01900000-0000-7000-8000-000000048891');
  await build(x, false);
  await build(y, true);
  z = await startHistory(b, '01900000-0000-7000-8000-000000048892');
  await build(z, false, 1);
}, 900_000);

afterAll(async () => {
  await closeHistories(b);
});

describe('SS-PLAT-507: a BAS preparation with 60 lodgements recorded late stays fast (AC-5) [T-0488]', () => {
  it('prepares November in well under the ceiling, five times, beside the same history recorded on time', async () => {
    const late = await measure(x);
    const onTime = await measure(y);
    const dense = await measure(z);
    const line =
      `SS-PLAT-507 60 lodgements recorded late: preparation ms ${late.times.join(', ')} ` +
      `(median ${String(late.median)}, lodged-BAS warnings ${String(late.warnings)}); recorded on ` +
      `time: ms ${onTime.times.join(', ')} (median ${String(onTime.median)}); a noted decrease in ` +
      `every period, recorded late: ms ${dense.times.join(', ')} (median ${String(dense.median)}, ` +
      `lodged-BAS warnings ${String(dense.warnings)})`;
    const out = process.env['LF_BAS_TIMING_OUT'];
    if (out) appendFileSync(out, `${line}\n`);
    expect(late.median).toBeLessThan(CEILING_MS);
    expect(dense.median).toBeLessThan(CEILING_MS);
  }, 300_000);
});
