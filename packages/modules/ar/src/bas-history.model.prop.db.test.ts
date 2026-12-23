/**
 * SS-PLAT-482 — model-based property test of the BAS lodgement warnings (T-0457 accounting
 * re-review 3, item 4; ADR-0140 A7, DL-1676). Against a real PostgreSQL as lf_app.
 *
 * Hand-written examples missed three silent double claims (C1, R1, S1), so this searches for the
 * class. fast-check generates short histories of one company: decreases, adjustment notes, BAS
 * periods lodged with the ATO or not, recorded in LedgerForce or not, in any order, preparations,
 * and BAS frequency settings that change during the year (monthly, quarterly, annual; applied as
 * the company's settings history, since a setting takes effect from a month start). The truth —
 * which periods were lodged and what each claimed — is kept apart from what LedgerForce is told.
 * A lodged BAS claims what LedgerForce prepared when it was lodged (the preparer lodges the
 * prepared figures). A simulated clock moves forward: a period is prepared or lodged no earlier
 * than the day after it ends, and never before anything already lodged has ended.
 *
 * Properties, on every preparation of a period not yet lodged:
 * - (A) when the prepared BAS claims a decrease that a lodged BAS already claimed, at least one
 *   warning on it is about that decrease;
 * - (B) when it leaves out a decrease that no lodged BAS claimed and that belongs here (its note is
 *   issued, and it is dated in this period or its own period was lodged without it), at least one
 *   warning on it is about that decrease;
 * - (C) a history where every period is prepared on time, lodged, and recorded at once, in order,
 *   gives no lodged-BAS warning at all.
 *
 * What the records cannot show, and so is not asserted (ADR-0140 A7 states it):
 * - a period prepared over days of a BAS that was lodged but never recorded (LedgerForce has no
 *   trace of that lodgement; the step is counted as `unknowable`);
 * - after a BAS is recorded with figures that differ from what was lodged (a note issued, or an
 *   earlier period recorded, between lodging and recording: T-0464, review 3 S3), the rest of the
 *   history is counted as `diverged` and not asserted.
 *
 * The decision logic is SQL inside the preparation, so the property runs against the database; it
 * cannot be run against a separate pure function without rewriting the preparation. The pure
 * day-coverage rules have their own properties in bas-coverage.test.ts. The runs are seeded; a
 * mutation check (removing the C1, R1 or S1 fix) is recorded in the evidence of T-0457.
 */
import { appendFileSync } from 'node:fs';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays } from './bas-coverage.ts';
import type { SingleSupplyBasPreparation } from './single-supply-bas.ts';
import {
  closeHistories,
  decrease,
  issue,
  lodge,
  newHistoryBase,
  prepare,
  startHistory,
  todayOf,
  type Frequency,
  type History,
  type Period,
} from './testing/bas-history.ts';

const JUL: Period = ['2026-07-01', '2026-07-31'];
const AUG: Period = ['2026-08-01', '2026-08-31'];
const SEP: Period = ['2026-09-01', '2026-09-30'];
const OCT: Period = ['2026-10-01', '2026-10-31'];
const NOV: Period = ['2026-11-01', '2026-11-30'];
const MONTHS = [JUL, AUG, SEP, OCT, NOV];
/** Monthly, quarterly and misaligned periods: BAS ranges need not follow the setting. */
const PERIODS: Period[] = [
  JUL,
  AUG,
  SEP,
  OCT,
  NOV,
  ['2026-07-01', '2026-09-30'],
  ['2026-08-01', '2026-09-30'],
  ['2026-10-01', '2026-11-30'],
];
type Settings = readonly (readonly [string, Frequency])[];
const SETTINGS: Settings[] = [
  [['2026-07-01', 'monthly']],
  [['2026-07-01', 'quarterly']],
  [
    ['2026-07-01', 'monthly'],
    ['2026-10-01', 'quarterly'],
  ],
  [
    ['2026-07-01', 'quarterly'],
    ['2026-11-01', 'monthly'],
  ],
  [
    ['2026-07-01', 'monthly'],
    ['2026-08-01', 'annual'],
    ['2026-10-01', 'monthly'],
  ],
];

type Step =
  | { k: 'decrease'; m: number }
  | { k: 'note'; i: number }
  | { k: 'prepare'; p: number }
  | { k: 'lodge'; p: number }
  | { k: 'record'; p: number };

interface Dec {
  id: string;
  date: string;
  noted: boolean;
}

interface Outcome {
  checked: number;
  /** Preparations that claimed a decrease already claimed (A) or left out one that belongs (B). */
  doubleClaims: number;
  missedClaims: number;
  unknowable: number;
  diverged: boolean;
  violations: string[];
}

const b = newHistoryBase();
let today = '';
let next = 0;
const tenant = () =>
  `01900000-0000-7000-8000-${(0x457500000 + next++).toString(16).padStart(12, '0')}`;

const overlaps = (a: Period, c: Period) => a[0] <= c[1] && c[0] <= a[1];
const within = (day: string, p: Period) => p[0] <= day && day <= p[1];
const later = (a: string, c: string) => (a > c ? a : c);

/** What a preparation claims: its own decreases with the note held, and those carried in. */
function claimsOf(prep: SingleSupplyBasPreparation, p: Period, decs: readonly Dec[]): Set<string> {
  const missing = new Set(prep.missingAdjustmentNotes.map((m) => m.sourceId));
  const out = new Set(prep.carriedIn.map((m) => m.sourceId));
  for (const d of decs) if (within(d.date, p) && !missing.has(d.id)) out.add(d.id);
  return out;
}

const aboutIt = (prep: SingleSupplyBasPreparation, d: Dec) =>
  prep.lodgedBasWarnings.some(
    (w) =>
      w.decreases.some((m) => m.sourceId === d.id) ||
      (w.code === 'PERIOD_OVERLAPS_LODGEMENT' &&
        w.periods.some((r) => r.from <= d.date && d.date <= r.to)),
  ) || prep.missingAdjustmentNotes.some((m) => m.sourceId === d.id);

async function runHistory(settings: Settings, steps: readonly Step[], inOrder: boolean) {
  const x: History = await startHistory(b, tenant(), settings);
  const o: Outcome = {
    checked: 0,
    doubleClaims: 0,
    missedClaims: 0,
    unknowable: 0,
    diverged: false,
    violations: [],
  };
  const decs: Dec[] = [];
  const truth = new Map<number, { claims: Set<string>; recorded: boolean }>();
  let clock = '2026-07-01';
  const log: string[] = [`settings ${settings.map(([f, q]) => `${q} from ${f}`).join(', ')}`];
  try {
    for (const s of steps) {
      if (s.k === 'decrease') {
        if (decs.length >= 2) continue;
        const date = `${(MONTHS[s.m] ?? JUL)[0].slice(0, 7)}-20`;
        decs.push({ id: await decrease(x, date), date, noted: false });
        log.push(`decrease ${date}`);
      } else if (s.k === 'note') {
        const d = decs[s.i];
        if (!d || d.noted) continue;
        await issue(x, d.id, d.date);
        d.noted = true;
        log.push(`note for ${d.date}`);
      } else if (s.k === 'record') {
        const t = truth.get(s.p);
        const p = PERIODS[s.p];
        if (!t || t.recorded || !p) continue;
        const r = await lodge(x, p, today);
        t.recorded = true;
        const stored = new Set(
          (r.snapshot?.decreases ?? [])
            .filter((m) => m.treatment !== 'excluded')
            .map((m) => m.sourceId),
        );
        if (stored.size !== t.claims.size || [...stored].some((id) => !t.claims.has(id))) {
          o.diverged = true;
        }
        log.push(`record ${p.join('..')}${o.diverged ? ' (diverged)' : ''}`);
      } else {
        const p = PERIODS[s.p];
        if (!p || truth.has(s.p)) continue;
        const lodged = [...truth.entries()];
        if (s.k === 'lodge' && lodged.some(([i]) => overlaps(PERIODS[i] ?? p, p))) continue;
        const asAt = later(clock, addDays(p[1], 1));
        clock = asAt;
        const prep = await prepare(x, p, asAt);
        log.push(`${s.k} ${p.join('..')} on ${asAt}`);
        if (inOrder) {
          o.checked++;
          if (prep.lodgedBasWarnings.length > 0) {
            o.violations.push(
              `in-order history warned on ${p.join('..')}: ${prep.lodgedBasWarnings.map((w) => w.code).join(', ')} [${log.join('; ')}]`,
            );
          }
        } else if (!o.diverged) {
          const hidden = lodged.some(([i, t]) => !t.recorded && overlaps(PERIODS[i] ?? p, p));
          if (hidden) o.unknowable++;
          else {
            o.checked++;
            const here = claimsOf(prep, p, decs);
            for (const d of decs) {
              const claimedBy = lodged.find(([, t]) => t.claims.has(d.id));
              const own = lodged.find(([i]) => within(d.date, PERIODS[i] ?? p));
              const belongs =
                d.noted &&
                (within(d.date, p) || (own !== undefined && (PERIODS[own[0]] ?? p)[1] < p[0]));
              if (here.has(d.id) && claimedBy) o.doubleClaims++;
              if (!here.has(d.id) && !claimedBy && belongs) o.missedClaims++;
              if (here.has(d.id) && claimedBy && !aboutIt(prep, d)) {
                o.violations.push(
                  `(A) ${p.join('..')} claims the ${d.date} decrease already claimed by ${(PERIODS[claimedBy[0]] ?? p).join('..')}, silently [${log.join('; ')}]`,
                );
              }
              if (!here.has(d.id) && !claimedBy && belongs && !aboutIt(prep, d)) {
                o.violations.push(
                  `(B) ${p.join('..')} leaves out the ${d.date} decrease that was never claimed, silently [${log.join('; ')}]`,
                );
              }
            }
          }
        }
        if (s.k === 'lodge') truth.set(s.p, { claims: claimsOf(prep, p, decs), recorded: false });
      }
    }
  } finally {
    if (x !== b.all[0]) {
      b.all.splice(b.all.indexOf(x), 1);
      await x.f.close();
    }
  }
  return o;
}

/** Mostly whole months (where the interesting orders are), sometimes quarters or odd ranges. */
const periodIndex = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 0, max: 3 }) },
  { weight: 2, arbitrary: fc.integer({ min: 0, max: PERIODS.length - 1 }) },
);
const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc
      .oneof(
        { weight: 3, arbitrary: fc.constant(0) },
        { weight: 1, arbitrary: fc.integer({ min: 0, max: 2 }) },
      )
      .map((m): Step => ({ k: 'decrease', m })),
  },
  { weight: 3, arbitrary: fc.integer({ min: 0, max: 1 }).map((i): Step => ({ k: 'note', i })) },
  { weight: 3, arbitrary: periodIndex.map((p): Step => ({ k: 'prepare', p })) },
  { weight: 4, arbitrary: periodIndex.map((p): Step => ({ k: 'lodge', p })) },
  { weight: 4, arbitrary: periodIndex.map((p): Step => ({ k: 'record', p })) },
);
const settings = fc.constantFrom(...SETTINGS);
/** Free histories: any step in any order (finds what the shaped histories do not imagine). */
const freeHistory = fc.tuple(
  settings,
  fc
    .array(step, { minLength: 6, maxLength: 14 })
    .map((steps): Step[] => [{ k: 'decrease', m: 0 }, ...steps]),
);

/**
 * Shaped histories: one or two decreases, two to four periods each lodged and usually recorded
 * (the record never before its lodgement), notes and preparations, all in a random order. Dense
 * in the orders that matter: lodged before or after a note, recorded late or never.
 */
const timed = <T>(a: fc.Arbitrary<T>) => fc.tuple(a, fc.double({ min: 0, max: 1, noNaN: true }));
const shapedHistory = fc
  .tuple(
    settings,
    fc.array(
      fc.oneof(
        { weight: 3, arbitrary: fc.constant(0) },
        { weight: 2, arbitrary: fc.integer({ min: 0, max: 2 }) },
      ),
      { minLength: 1, maxLength: 2 },
    ),
    fc.uniqueArray(periodIndex, { minLength: 2, maxLength: 4 }),
    fc.array(
      fc.tuple(
        fc.double({ min: 0, max: 1, noNaN: true }),
        // Recorded at once (most), late, or never.
        fc.oneof(
          { weight: 3, arbitrary: fc.constant(0.001) },
          { weight: 1, arbitrary: fc.double({ min: 0, max: 1, noNaN: true }) },
          { weight: 1, arbitrary: fc.constant(Number.POSITIVE_INFINITY) },
        ),
        fc.boolean(),
      ),
      { minLength: 4, maxLength: 4 },
    ),
    fc.array(timed(fc.integer({ min: 0, max: 1 })), { minLength: 1, maxLength: 2 }),
    fc.array(timed(periodIndex), { minLength: 1, maxLength: 3 }),
  )
  .map(([ss, months, periods, times, notes, prepares]) => {
    const events: [number, Step][] = [];
    periods.forEach((pi, k) => {
      const [t, gap, prepFirst] = times[k] ?? [0, 0.001, false];
      if (prepFirst) events.push([t * 0.9, { k: 'prepare', p: pi }]);
      events.push([t, { k: 'lodge', p: pi }]);
      if (Number.isFinite(gap)) events.push([t + gap, { k: 'record', p: pi }]);
    });
    for (const [i, t] of notes) events.push([t, { k: 'note', i }]);
    for (const [pi, t] of prepares) events.push([t, { k: 'prepare', p: pi }]);
    events.sort((x, y) => x[0] - y[0]);
    return [
      ss,
      [...months.map((m): Step => ({ k: 'decrease', m })), ...events.map(([, e]) => e)],
    ] as const;
  });

/**
 * Carry histories: a July decrease left out of a July BAS lodged and recorded before its note,
 * then the note, then one or two other periods lodged (recorded at once, late or never) and
 * preparations, in a random order: the family where a carried decrease can be claimed twice.
 */
const carryHistory = fc
  .tuple(
    settings,
    fc.uniqueArray(fc.integer({ min: 1, max: PERIODS.length - 1 }), { minLength: 1, maxLength: 2 }),
    fc.array(fc.tuple(fc.double({ min: 0, max: 1, noNaN: true }), fc.integer({ min: 0, max: 2 })), {
      minLength: 2,
      maxLength: 2,
    }),
    fc.array(timed(fc.integer({ min: 1, max: PERIODS.length - 1 })), {
      minLength: 1,
      maxLength: 3,
    }),
    fc.boolean(),
  )
  .map(([ss, others, times, prepares, noteFirst]) => {
    const events: [number, Step][] = [];
    others.forEach((pi, k) => {
      const [t, mode] = times[k] ?? [0.5, 2];
      events.push([t, { k: 'lodge', p: pi }]);
      if (mode === 0) events.push([t + 0.001, { k: 'record', p: pi }]);
      if (mode === 1) events.push([t + (1 - t) * 0.5, { k: 'record', p: pi }]);
    });
    for (const [pi, t] of prepares) events.push([t, { k: 'prepare', p: pi }]);
    events.sort((x, y) => x[0] - y[0]);
    const head: Step[] = [
      { k: 'decrease', m: 0 },
      { k: 'lodge', p: 0 },
      { k: 'record', p: 0 },
      { k: 'note', i: 0 },
    ];
    // Sometimes the note comes after the first other lodgement instead.
    const body = events.map(([, e]) => e);
    return [
      ss,
      noteFirst
        ? [...head, ...body]
        : [...head.slice(0, 3), ...body.slice(0, 1), head[3] as Step, ...body.slice(1)],
    ] as const;
  });

const history = fc.oneof(
  { weight: 2, arbitrary: carryHistory },
  { weight: 3, arbitrary: shapedHistory },
  { weight: 1, arbitrary: freeHistory },
);

/** In order and on time: each period gets an optional decrease and note, then lodge and record. */
const inOrderHistory = fc
  .tuple(
    fc.constantFrom<[Settings, number[]]>(
      [[['2026-07-01', 'monthly']], [0, 1, 2, 3, 4]],
      [
        [
          ['2026-07-01', 'quarterly'],
          ['2026-10-01', 'monthly'],
        ],
        [5, 3, 4],
      ],
    ),
    fc.array(fc.tuple(fc.boolean(), fc.boolean(), fc.integer({ min: 0, max: 1 })), {
      minLength: 5,
      maxLength: 5,
    }),
    fc.integer({ min: 2, max: 5 }),
  )
  .map(([[ss, order], extras, n]) => {
    const steps: Step[] = [];
    order.slice(0, n).forEach((pi, k) => {
      const [dec, note, which] = extras[k] ?? [false, false, 0];
      const month = MONTHS.findIndex((m) => m[0] === (PERIODS[pi] ?? JUL)[0]);
      if (dec && month >= 0 && month <= 2) steps.push({ k: 'decrease', m: month });
      if (note) steps.push({ k: 'note', i: which });
      steps.push({ k: 'lodge', p: pi }, { k: 'record', p: pi });
    });
    return [ss, steps] as const;
  });

const RUNS = Number.parseInt(process.env['LF_BAS_MODEL_RUNS'] ?? '40', 10);
const SEED = Number.parseInt(process.env['LF_BAS_MODEL_SEED'] ?? '45710', 10);
/** Optional file for the run totals (evidence); the test output stays quiet otherwise. */
const report = (line: string) => {
  const out = process.env['LF_BAS_MODEL_OUT'];
  if (out) appendFileSync(out, `${line}\n`);
};

beforeAll(async () => {
  today = await todayOf(await startHistory(b, tenant()));
}, 300_000);

afterAll(async () => {
  await closeHistories(b);
});

/** The reviewers' silent cases as histories: the model must check them (and flag them without the fixes). */
const KNOWN: [string, Settings, Step[]][] = [
  [
    'M1 (found by this model): quarterly setting, October lodged as a month but not recorded, then August to September prepared',
    [['2026-07-01', 'quarterly']],
    [
      { k: 'decrease', m: 0 },
      { k: 'lodge', p: 0 },
      { k: 'record', p: 0 },
      { k: 'note', i: 0 },
      { k: 'lodge', p: 3 },
      { k: 'prepare', p: 6 },
    ],
  ],
  [
    'C1: September carries past August, lodged but not recorded',
    [['2026-07-01', 'monthly']],
    [
      { k: 'decrease', m: 0 },
      { k: 'lodge', p: 0 },
      { k: 'record', p: 0 },
      { k: 'note', i: 0 },
      { k: 'lodge', p: 1 },
      { k: 'prepare', p: 2 },
    ],
  ],
  [
    'R1: quarterly setting, September carries past August, lodged but not recorded',
    [['2026-07-01', 'quarterly']],
    [
      { k: 'decrease', m: 0 },
      { k: 'lodge', p: 0 },
      { k: 'record', p: 0 },
      { k: 'note', i: 0 },
      { k: 'lodge', p: 1 },
      { k: 'prepare', p: 2 },
    ],
  ],
  [
    'S1: August prepared late after September claimed it, lodged but not recorded',
    [['2026-07-01', 'monthly']],
    [
      { k: 'decrease', m: 0 },
      { k: 'lodge', p: 0 },
      { k: 'record', p: 0 },
      { k: 'note', i: 0 },
      { k: 'lodge', p: 2 },
      { k: 'prepare', p: 1 },
    ],
  ],
];

describe('SS-PLAT-482: model-based property of the BAS lodgement warnings (re-review 3) [T-0457]', () => {
  for (const [name, ss, steps] of KNOWN) {
    it(`known history — ${name}`, async () => {
      const o = await runHistory(ss, steps, false);
      expect(o.checked).toBeGreaterThan(0);
      expect(o.violations).toEqual([]);
    }, 300_000);
  }

  it('(A) and (B): a double claim or a missed claim always warns on the BAS being prepared', async () => {
    const totals = {
      histories: 0,
      checked: 0,
      doubleClaims: 0,
      missedClaims: 0,
      unknowable: 0,
      diverged: 0,
    };
    await fc.assert(
      fc.asyncProperty(history, async ([ss, steps]) => {
        const o = await runHistory(ss, steps, false);
        totals.histories++;
        totals.checked += o.checked;
        totals.unknowable += o.unknowable;
        totals.doubleClaims += o.doubleClaims;
        totals.missedClaims += o.missedClaims;
        if (o.diverged) totals.diverged++;
        expect(o.violations).toEqual([]);
      }),
      { numRuns: RUNS, seed: SEED, endOnFailure: true },
    );
    report(
      `SS-PLAT-482 (A)(B) seed ${String(SEED)} runs ${String(RUNS)} ${JSON.stringify(totals)}`,
    );
    expect(totals.checked).toBeGreaterThan(RUNS);
  }, 3_600_000);

  it('(C): a history recorded on time and in order gives no lodged-BAS warning', async () => {
    let checked = 0;
    await fc.assert(
      fc.asyncProperty(inOrderHistory, async ([ss, steps]) => {
        const o = await runHistory(ss, steps, true);
        checked += o.checked;
        expect(o.violations).toEqual([]);
      }),
      { numRuns: Math.max(5, Math.floor(RUNS / 4)), seed: SEED, endOnFailure: true },
    );
    report(`SS-PLAT-482 (C) seed ${String(SEED)} preparations checked: ${String(checked)}`);
    expect(checked).toBeGreaterThan(0);
  }, 3_600_000);
});
