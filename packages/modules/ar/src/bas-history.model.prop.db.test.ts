/**
 * SS-PLAT-482, SS-PLAT-484, SS-PLAT-508 — model-based property test of the BAS lodgement warnings (T-0457
 * accounting re-reviews 3 and 4; ADR-0140 A7 and A8, DL-1676, DL-1679). Against a real PostgreSQL
 * as lf_app.
 *
 * fast-check generates short histories of one company: decreases, adjustment notes, BAS periods
 * lodged with the ATO or not, recorded in LedgerForce or not (one at a time or in a batch), in any
 * order, preparations, waits, and BAS frequency settings that change during the year. Histories
 * play on their true days (re-review 4 T2): a simulated clock moves forward; each decrease record, note
 * and lodgement record is moved to the moment it happened (test database only), and a lodgement
 * is recorded with its true lodgement day, which can be long before the day it is recorded.
 *
 * The truth — which periods were lodged, on which day, and what each claimed — is kept apart from
 * what LedgerForce is told. A lodged BAS claims what LedgerForce prepared on the day it was lodged
 * (the preparer lodges the prepared figures).
 *
 * Properties:
 * - (A) a preparation of a period not yet lodged that claims a decrease a lodged BAS already
 *   claimed has a warning that lists the decrease, names a lodged BAS that claimed it (or its
 *   days), and does not say "Nothing to correct";
 * - (B) one that leaves out a decrease no lodged BAS claimed and that belongs here (its note is
 *   issued, and it is dated in this period or its own period was lodged without it) lists it as
 *   missing a note, or has a warning that lists it, names its own days or the BAS LedgerForce
 *   stores as claiming it, and does not say "Nothing to correct". When LedgerForce stores a BAS
 *   for a LATER period as claiming the decrease (T-0488, re-review 5 U1, ADR-0140 A9), the
 *   decrease does not belong here under R10 (it belongs to the first BAS lodged while its note
 *   was held, and a missed claim there is corrected after it): the warning must list it and name
 *   that later BAS (`betweenClaims`);
 * - T-0464 (ADR-0140 A10, DL-1741): records may be confirmations; the preparer may enter what a
 *   recorded BAS claimed or record a revision with the ATO that claims nothing; a decrease already
 *   warned is asserted again on every later BAS (the warning stays until settled);
 * - (R) a BAS recorded with claims that differ from what was lodged, when the records show it
 *   (re-review 4 T1, A8), warns on its own page about each such decrease;
 * - (C) a history where every period is prepared on time, lodged and recorded at once, in order,
 *   gives no lodged-BAS warning at all.
 *
 * A decrease already warned about on a BAS that was then lodged (after the record that made it
 * differ) is not asserted on later BASs: the A8 warning is shown on the next BAS only, as r3's.
 *
 * What the records cannot show, and so is not asserted (ADR-0140 A7 cases 1 and 3, A8):
 * - a preparation over days of a BAS that was lodged but never recorded (`hiddenOverlap` steps);
 * - a record that differs from the lodged BAS because something was recorded on the lodgement day
 *   after the BAS was lodged (`sameDay` histories: not asserted from that record on).
 * A preparation over days of a recorded lodgement must not be lodged: only its S2 warning is
 * asserted (`overlapRecorded`).
 *
 * The decision logic is SQL inside the preparation, so the property runs against the database.
 * The pure day-coverage rules have their own properties in bas-coverage.test.ts. The runs are
 * seeded; mutation checks are recorded in the evidence of T-0457.
 */
import { appendFileSync } from 'node:fs';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays } from './bas-coverage.ts';
import { LodgedBasError } from './bas-lodged-snapshot.ts';
import type { SingleSupplyBasPreparation } from './single-supply-bas.ts';
import {
  at,
  closeHistories,
  decreaseAt,
  issueAt,
  lodgeAt,
  newHistoryBase,
  prepare,
  startHistory,
  todayOf,
  type Frequency,
  type History,
  type Period,
  lodgeConfirmedAt,
  restateAt,
} from './testing/bas-history.ts';

const JUL: Period = ['2026-07-01', '2026-07-31'];
const AUG: Period = ['2026-08-01', '2026-08-31'];
const SEP: Period = ['2026-09-01', '2026-09-30'];
const OCT: Period = ['2026-10-01', '2026-10-31'];
const NOV: Period = ['2026-11-01', '2026-11-30'];
const MONTHS = [JUL, AUG, SEP, OCT, NOV];
/** 1B of a revised BAS by the number of decreases it claims (GST 75.01 each; changed figures). */
const REVISED_1B = ['0.00', '75.01', '150.02'];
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
  | { k: 'record'; p: number }
  // T-0464 (DL-1741): recorded without a snapshot and confirmed by the preparer at once.
  | { k: 'confirmed'; p: number }
  // T-0464: the preparer enters what a recorded BAS claimed, where the record differs.
  | { k: 'enter'; p: number }
  // T-0464: a recorded BAS is revised with the ATO to claim nothing, and the revision recorded.
  // `keep` (bit i for decrease i): the decreases the revised BAS claims, a partial set of what it
  // claimed, or a noted decrease of its days it missed; its 1B changes with them.
  | { k: 'revise'; p: number; keep: number }
  | { k: 'batch' }
  | { k: 'wait'; days: number };

interface Dec {
  id: string;
  date: string;
  noted: boolean;
}

interface Truth {
  claims: Set<string>;
  /** The lodgement day. */
  day: string;
  recorded: boolean;
  /** T-0464: the lodgement id once recorded. */
  id?: string;
  /** Something was recorded on its lodgement day after it was lodged, before its record. */
  sameDayAfter: boolean;
}

interface Outcome {
  checked: number;
  doubleClaims: number;
  missedClaims: number;
  betweenClaims: number;
  /** Steps over days of a lodgement never recorded (A7 case 1). */
  hiddenOverlap: number;
  /** Preparations over days of a recorded lodgement: only the S2 warning is asserted. */
  overlapRecorded: number;
  /** A record differed from the lodged BAS for a same-day reason (A7 case 3, A8). */
  sameDay: boolean;
  /** Records that differed from the lodged BAS where the records show it (A8): asserted. */
  visibleDiffs: number;
  /**
   * Checks of a decrease already warned on a BAS lodged after the differing record. Before T-0464
   * they were skipped (the warning showed on the next BAS only); since T-0464 the warning stays on
   * every later BAS until an entered record settles it (AC-4), so they are asserted (DL-1741).
   */
  acknowledged: number;
  /** T-0464: statements recorded (entered, revision) and confirmations, and refusals. */
  entered: number;
  revised: number;
  confirmed: number;
  refused: number;
  /**
   * T-0464 review 1 M4: checks that a decrease stored as claimed by two recorded BASs (a statement
   * recorded a real double claim) warns DECREASE_CLAIMED_TWICE on both.
   */
  twice: number;
  /** Review 1 B2: statements that claimed a decrease of an earlier period not yet recorded. */
  earlierUnrecorded: number;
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
const name = (p: Period) => `${p[0]}..${p[1]}`;

/** What a preparation claims: its own decreases with the note held, and those carried in. */
function claimsOf(prep: SingleSupplyBasPreparation, p: Period, decs: readonly Dec[]): Set<string> {
  const missing = new Set(prep.missingAdjustmentNotes.map((m) => m.sourceId));
  const out = new Set(prep.carriedIn.map((m) => m.sourceId));
  for (const d of decs) if (within(d.date, p) && !missing.has(d.id)) out.add(d.id);
  return out;
}

type Warning = SingleSupplyBasPreparation['lodgedBasWarnings'][number];
const rangesOf = (w: Warning): Period[] => [
  ...w.periods.map((r): Period => [r.from, r.to]),
  ...(w.from !== null && w.to !== null ? [[w.from, w.to] as Period] : []),
];
const lists = (w: Warning, d: Dec) =>
  w.decreases.some((m) => m.sourceId === d.id) && !/Nothing to correct/.test(w.message);
const overlapOn = (w: Warning, d: Dec) =>
  w.code === 'PERIOD_OVERLAPS_LODGEMENT' &&
  w.periods.some((r) => r.from <= d.date && d.date <= r.to);

/** (A): lists the decrease and names a BAS that claimed it, or its days (re-review 4 t3). */
const strictA = (prep: SingleSupplyBasPreparation, d: Dec, claimers: readonly Period[]) =>
  prep.lodgedBasWarnings.some(
    (w) =>
      (lists(w, d) && rangesOf(w).some((r) => claimers.some((c) => overlaps(r, c)))) ||
      overlapOn(w, d),
  );

/** (B): missing a note, or listed with its own days or the BAS stored as claiming it named. */
const strictB = (prep: SingleSupplyBasPreparation, d: Dec, storedBy: Period | null) =>
  prep.missingAdjustmentNotes.some((m) => m.sourceId === d.id) ||
  prep.lodgedBasWarnings.some(
    (w) =>
      (lists(w, d) &&
        rangesOf(w).some(
          (r) => within(d.date, r) || (storedBy !== null && overlaps(r, storedBy)),
        )) ||
      overlapOn(w, d),
  );

async function runHistory(settings: Settings, steps: readonly Step[], inOrder: boolean) {
  const x: History = await startHistory(b, tenant(), settings);
  const o: Outcome = {
    checked: 0,
    doubleClaims: 0,
    missedClaims: 0,
    betweenClaims: 0,
    hiddenOverlap: 0,
    overlapRecorded: 0,
    sameDay: false,
    visibleDiffs: 0,
    acknowledged: 0,
    entered: 0,
    revised: 0,
    confirmed: 0,
    refused: 0,
    twice: 0,
    earlierUnrecorded: 0,
    violations: [],
  };
  /** T-0464: what LedgerForce stores as claimed by each recorded lodgement. */
  const storedOf = new Map<number, Set<string>>();
  const decs: Dec[] = [];
  const truth = new Map<number, Truth>();
  /** The BAS LedgerForce stores as claiming each decrease. */
  const storedBy = new Map<string, number>();
  /** Decreases recorded with a claim that differs from what was lodged, by event number. */
  const staleSince = new Map<string, number>();
  const acknowledged = new Set<string>();
  let day = '2026-07-01';
  let minute = 0;
  let event = 0;
  const log: string[] = [`settings ${settings.map(([f, q]) => `${q} from ${f}`).join(', ')}`];
  const tick = (d: string) => {
    if (d > day) {
      day = d;
      minute = 0;
    }
  };
  const moment = () => at(day, ++minute);
  const sameDay = () => {
    for (const t of truth.values()) if (!t.recorded && t.day === day) t.sameDayAfter = true;
  };
  const fail = (text: string) => o.violations.push(`${text} [${log.join('; ')}]`);

  /** Store `stored` as lodgement i's claims (T-0464: a record can release a claim). */
  const store = (i: number, stored: ReadonlySet<string>) => {
    storedOf.set(i, new Set(stored));
    // Review 1 M4: a decrease may be stored by two lodgements (a recorded double claim); it stays
    // stored as long as one of them claims it.
    for (const [id, by] of [...storedBy]) {
      if (by !== i || stored.has(id)) continue;
      const other = [...storedOf.entries()].find(([j, ss]) => j !== i && ss.has(id));
      if (other) storedBy.set(id, other[0]);
      else storedBy.delete(id);
    }
    for (const id of stored) if (!storedBy.has(id)) storedBy.set(id, i);
  };
  /** Claims another recorded lodgement already stores: a record of i cannot claim them too. */
  const takenElsewhere = (i: number, ids: Iterable<string>) =>
    [...ids].filter((id) => {
      const by = storedBy.get(id);
      return by !== undefined && by !== i;
    });

  const recordOne = async (i: number, confirmed = false) => {
    const t = truth.get(i);
    const p = PERIODS[i];
    if (!t || t.recorded || !p) return;
    t.recorded = true;
    sameDay();
    let stored: Set<string>;
    if (confirmed) {
      // The preparer ticks what the lodged BAS claimed, except a decrease another record already
      // claims (the one-claim rule refuses it; the warnings then deal with it).
      const taken = new Set(takenElsewhere(i, t.claims));
      const tick = [...t.claims].filter((id) => !taken.has(id));
      const r = await lodgeConfirmedAt(x, p, t.day, tick, moment());
      t.id = r.lodgementId;
      o.confirmed++;
      stored = new Set(
        r.snapshot.decreases.filter((m) => m.treatment !== 'excluded').map((m) => m.sourceId),
      );
    } else {
      const r = await lodgeAt(x, p, t.day, moment());
      t.id = r.lodgement.lodgementId;
      stored = new Set(
        (r.snapshot?.decreases ?? [])
          .filter((m) => m.treatment !== 'excluded')
          .map((m) => m.sourceId),
      );
    }
    event++;
    store(i, stored);
    const differs = [...new Set([...stored, ...t.claims])].filter(
      (id) => stored.has(id) !== t.claims.has(id),
    );
    log.push(
      `${confirmed ? 'record and confirm' : 'record'} ${name(p)} (lodged ${t.day}) on ${day}${differs.length > 0 ? ' (differs)' : ''}`,
    );
    if (differs.length === 0 || o.sameDay) return;
    if (t.sameDayAfter) {
      o.sameDay = true;
      return;
    }
    o.visibleDiffs++;
    const page = await prepare(x, p);
    for (const id of differs) {
      staleSince.set(id, event);
      const d = decs.find((e) => e.id === id);
      if (
        d &&
        !page.lodgedBasWarnings.some((w) => lists(w, d) && rangesOf(w).some((q) => overlaps(q, p)))
      ) {
        fail(
          `(R) ${name(p)} is stored with a claim of the ${d.date} decrease that differs from the BAS as lodged, silently on its page`,
        );
      }
    }
  };

  try {
    for (const s of steps) {
      if (s.k === 'wait') {
        // Simulated moments stay before today: a record is made at the real time and then moved,
        // so a moment later than the real time would be in its future.
        const d = addDays(day, s.days);
        if (d < today) tick(d);
      } else if (s.k === 'decrease') {
        if (decs.length >= 2) continue;
        const date = `${(MONTHS[s.m] ?? JUL)[0].slice(0, 7)}-20`;
        tick(date);
        sameDay();
        // T-0465 (DL-1798): the contract and its receipt are dated in the decrease's own month,
        // so the history posts nothing into a period already lodged (that would be a change of
        // a lodged period, which LODGED_PERIOD_CHANGED rightly reports).
        decs.push({
          id: await decreaseAt(x, date, moment(), `${date.slice(0, 7)}-01`),
          date,
          noted: false,
        });
        event++;
        log.push(`decrease ${date} posted ${day}`);
      } else if (s.k === 'note') {
        const d = decs[s.i];
        if (!d || d.noted) continue;
        sameDay();
        await issueAt(x, d.id, day, moment());
        event++;
        d.noted = true;
        log.push(`note for ${d.date} on ${day}`);
      } else if (s.k === 'record' || s.k === 'confirmed') {
        await recordOne(s.p, s.k === 'confirmed');
      } else if (s.k === 'enter' || s.k === 'revise') {
        const t = truth.get(s.p);
        const p = PERIODS[s.p];
        if (!t?.recorded || t.id === undefined || !p) continue;
        if (s.k === 'revise') {
          // The BAS is revised with the ATO; the truth changes to the decreases `keep` names among
          // those it claimed or noted decreases dated in or before its period.
          const next = new Set(
            decs
              .filter((_, i) => (s.keep & (1 << i)) !== 0)
              .filter((d) => t.claims.has(d.id) || (d.noted && d.date <= p[1]))
              .map((d) => d.id),
          );
          if (next.size === t.claims.size && [...next].every((id) => t.claims.has(id))) continue;
          t.claims = next;
        }
        const want = new Set(t.claims);
        const stored = storedOf.get(s.p) ?? new Set<string>();
        if (s.k === 'enter' && [...want].every((id) => stored.has(id)) && want.size === stored.size)
          continue;
        // Review 1 M4/B2 (ADR-0140 A11): a statement records what was lodged, also a decrease
        // another BAS claims (a double claim) or one of an earlier period not recorded yet. The
        // preparer answers for every decrease the BAS could list (checked, M3).
        const taken = new Set(takenElsewhere(s.p, want));
        const claimed = [...want];
        const checked = decs.filter((d) => d.date <= p[1]).map((d) => ({ sourceId: d.id }));
        if (
          claimed.some((id) => {
            const d = decs.find((e) => e.id === id);
            return (
              d !== undefined &&
              !within(d.date, p) &&
              ![...truth.entries()].some(
                ([i2, t2]) => t2.recorded && within(d.date, PERIODS[i2] ?? p),
              )
            );
          })
        )
          o.earlierUnrecorded++;
        sameDay();
        try {
          const r = await restateAt(
            x,
            t.id,
            {
              kind: s.k === 'enter' ? 'entered' : 'revision',
              claimed: claimed.map((sourceId) => ({ sourceId })),
              checked,
              reason: s.k === 'enter' ? 'As lodged' : 'Revised with the ATO',
              ...(s.k === 'revise'
                ? { revisedOn: day, labels: { '1B': REVISED_1B[claimed.length] ?? '0.00' } }
                : {}),
            },
            moment(),
          );
          event++;
          if (s.k === 'enter') o.entered++;
          else o.revised++;
          const now = new Set(
            r.decreases.filter((m) => m.treatment !== 'excluded').map((m) => m.sourceId),
          );
          store(s.p, now);
          // A record that now matches the lodged BAS no longer differs from it.
          for (const id of [...staleSince.keys()])
            if (now.has(id) === t.claims.has(id)) staleSince.delete(id);
          log.push(
            `${s.k === 'enter' ? 'enter' : 'revise and record'} ${name(p)} on ${day}: claims ${claimed.length}${taken.size > 0 ? `, ${String(taken.size)} also claimed elsewhere` : ''}`,
          );
          // M4: every decrease two recorded BASs store as claimed warns on both.
          for (const d of decs) {
            const by = [...storedOf.entries()].filter(([, ss]) => ss.has(d.id)).map(([i]) => i);
            if (by.length < 2) continue;
            for (const i of by) {
              const q = PERIODS[i];
              if (!q) continue;
              o.twice++;
              const w = (await prepare(x, q)).lodgedBasWarnings;
              if (!w.some((v) => v.code === 'DECREASE_CLAIMED_TWICE' && lists(v, d)))
                fail(
                  `(M4) ${name(q)} stores the ${d.date} decrease claimed twice without saying so`,
                );
            }
          }
        } catch (e) {
          if (!(e instanceof LodgedBasError)) throw e;
          o.refused++;
          log.push(`${s.k} ${name(p)} refused (${e.code})`);
        }
      } else if (s.k === 'batch') {
        const open = [...truth.entries()]
          .filter(([, t]) => !t.recorded)
          .sort(([i], [j]) => ((PERIODS[i] ?? JUL)[0] < (PERIODS[j] ?? JUL)[0] ? -1 : 1));
        if (open.length > 0) log.push(`batch on ${day}`);
        for (const [i] of open) await recordOne(i);
      } else {
        const p = PERIODS[s.p];
        if (!p || truth.has(s.p)) continue;
        const lodged = [...truth.entries()];
        if (s.k === 'lodge' && lodged.some(([i]) => overlaps(PERIODS[i] ?? p, p))) continue;
        const asAt = later(day, addDays(p[1], 1));
        if (asAt >= today) continue;
        tick(asAt);
        const prep = await prepare(x, p, asAt);
        log.push(`${s.k} ${name(p)} on ${asAt}`);
        if (inOrder) {
          o.checked++;
          if (prep.lodgedBasWarnings.length > 0) {
            fail(
              `in-order history warned on ${name(p)}: ${prep.lodgedBasWarnings.map((w) => w.code).join(', ')}`,
            );
          }
        } else if (!o.sameDay) {
          const recordedOver = lodged.filter(
            ([i, t]) => t.recorded && overlaps(PERIODS[i] ?? p, p),
          );
          if (lodged.some(([i, t]) => !t.recorded && overlaps(PERIODS[i] ?? p, p)))
            o.hiddenOverlap++;
          else if (recordedOver.length > 0) {
            // A BAS over days of a recorded lodgement must not be lodged at all: the S2 warning
            // says so, and the claims of its other days are not asserted.
            o.overlapRecorded++;
            for (const [i] of recordedOver) {
              const q = PERIODS[i] ?? p;
              if (
                !prep.lodgedBasWarnings.some(
                  (w) => w.code === 'PERIOD_OVERLAPS_LODGEMENT' && w.from === q[0] && w.to === q[1],
                )
              ) {
                fail(`(S2) ${name(p)} overlaps the recorded ${name(q)} without saying so`);
              }
            }
          } else {
            o.checked++;
            const here = claimsOf(prep, p, decs);
            for (const d of decs) {
              const claimers = lodged
                .filter(([, t]) => t.claims.has(d.id))
                .map(([i]) => PERIODS[i] ?? p);
              const own = lodged.find(([i]) => within(d.date, PERIODS[i] ?? p));
              const belongs =
                d.noted &&
                (within(d.date, p) || (own !== undefined && (PERIODS[own[0]] ?? p)[1] < p[0]));
              const doubled = here.has(d.id) && claimers.length > 0;
              const missed = !here.has(d.id) && claimers.length === 0 && belongs;
              if (!doubled && !missed) continue;
              // T-0464 AC-4: the warning stays on every later BAS, so these are asserted too.
              if (acknowledged.has(d.id)) o.acknowledged++;
              if (doubled) {
                o.doubleClaims++;
                if (!strictA(prep, d, claimers)) {
                  fail(
                    `(A) ${name(p)} claims the ${d.date} decrease already claimed by ${claimers.map(name).join(', ')}, with no warning naming it`,
                  );
                }
              }
              if (missed) {
                o.missedClaims++;
                const by = storedBy.get(d.id);
                const laterBy = by === undefined ? null : (PERIODS[by] ?? null);
                if (laterBy !== null && laterBy[0] > p[1]) {
                  // A9: not this BAS's either way; it must name the later BAS stored as claiming it.
                  o.betweenClaims++;
                  if (
                    !prep.lodgedBasWarnings.some(
                      (w) => lists(w, d) && w.from === laterBy[0] && w.to === laterBy[1],
                    )
                  ) {
                    fail(
                      `(B) ${name(p)} leaves out the ${d.date} decrease that the later ${name(laterBy)} is stored as claiming, with no warning naming it`,
                    );
                  }
                } else if (!strictB(prep, d, laterBy)) {
                  fail(
                    `(B) ${name(p)} leaves out the ${d.date} decrease that was never claimed, with no warning naming it`,
                  );
                }
              }
            }
          }
        }
        if (s.k === 'lodge') {
          truth.set(s.p, {
            claims: claimsOf(prep, p, decs),
            day: asAt,
            recorded: false,
            sameDayAfter: false,
          });
          event++;
          // A BAS lodged while warning about a decrease that a record made differ: the preparer
          // was told; later BASs need not repeat it (A8, next BAS only).
          for (const d of decs) {
            if (staleSince.has(d.id) && prep.lodgedBasWarnings.some((w) => lists(w, d)))
              acknowledged.add(d.id);
          }
        }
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
  { weight: 1, arbitrary: fc.constant<Step>({ k: 'batch' }) },
  // T-0464 (DL-1741): confirmations, entered records and revisions.
  { weight: 1, arbitrary: periodIndex.map((p): Step => ({ k: 'confirmed', p })) },
  { weight: 2, arbitrary: periodIndex.map((p): Step => ({ k: 'enter', p })) },
  {
    weight: 1,
    arbitrary: fc
      .tuple(periodIndex, fc.integer({ min: 0, max: 3 }))
      .map(([p, keep]): Step => ({ k: 'revise', p, keep })),
  },
  {
    weight: 3,
    arbitrary: fc.integer({ min: 1, max: 40 }).map((days): Step => ({ k: 'wait', days })),
  },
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
      { k: 'wait', days: 3 },
      { k: 'note', i: 0 },
    ];
    // Sometimes the note comes after the first other lodgement instead.
    const body = events.map(([, e]) => e);
    return [
      ss,
      noteFirst
        ? [...head, ...body]
        : [...head.slice(0, 3), ...body.slice(0, 1), ...head.slice(3), ...body.slice(1)],
    ] as const;
  });

/**
 * Re-review 4 T2: true days. Waits of a day to six weeks between steps (none for some steps, so
 * records also fall on the lodgement day), and some records turned into a batch of every
 * lodgement not yet recorded.
 */
const onTrueDays = (h: fc.Arbitrary<readonly [Settings, readonly Step[]]>) =>
  fc
    .tuple(
      h,
      fc.array(fc.integer({ min: 0, max: 45 }), { minLength: 40, maxLength: 40 }),
      fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 40, maxLength: 40 }),
      // T-0464 (DL-1741): some records confirmed instead, some followed by an entered record or a
      // revision some days later.
      fc.array(fc.integer({ min: 0, max: 7 }), { minLength: 40, maxLength: 40 }),
    )
    .map(([[ss, steps], waits, kinds, fixes]) => {
      const out: Step[] = [];
      const after: Step[] = [];
      steps.forEach((e, i) => {
        const w = waits[i % 40] ?? 0;
        if (w > 10) out.push({ k: 'wait', days: w - 10 });
        const kind = kinds[i % 40] ?? 1;
        const fix = fixes[i % 40] ?? 7;
        if (e.k === 'record' && kind === 0) out.push({ k: 'batch' });
        else if (e.k === 'record' && fix === 0) out.push({ k: 'confirmed', p: e.p });
        else out.push(e);
        if (e.k === 'record' && fix === 1) after.push({ k: 'enter', p: e.p });
        if (e.k === 'record' && fix === 2) after.push({ k: 'revise', p: e.p, keep: 0 });
        if (e.k === 'record' && fix === 3) after.push({ k: 'revise', p: e.p, keep: 1 + (i % 3) });
        // The fixes follow the next step, so the BAS between can be prepared first.
        if (after.length > 0 && e.k !== 'record') out.push(...after.splice(0));
      });
      out.push(...after);
      return [ss, out] as const;
    });

/**
 * Catch-up histories (re-review 4 T1): decreases, consecutive periods lodged with the ATO on time,
 * notes in between, a few recorded at once, then the rest recorded weeks later in one batch, then
 * the next periods prepared or lodged (and sometimes another batch).
 */
const catchUpHistory = fc
  .tuple(
    settings,
    fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 1, maxLength: 2 }),
    // Gap orders (re-review 5 U1): a later period lodged before the one between.
    fc.constantFrom<number[]>(
      [0, 1, 2],
      [0, 1, 2, 3],
      [0, 1],
      [5, 3],
      [0, 6, 3],
      [0, 1, 2, 7],
      [0, 2],
      [0, 3],
      [0, 2, 3],
      [0, 1, 3],
    ),
    fc.integer({ min: 2, max: 4 }),
    fc.array(
      fc.tuple(
        fc.integer({ min: 0, max: 9 }),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 2 }),
      ),
      {
        minLength: 4,
        maxLength: 4,
      },
    ),
    fc.integer({ min: 1, max: 60 }),
    fc.array(fc.tuple(fc.boolean(), periodIndex), { minLength: 1, maxLength: 3 }),
    // T-0464 (DL-1741): after the batch, the preparer enters every BAS as lodged (1) or revises
    // the first one with the ATO to claim nothing (2) or a partial or other set (3), or neither.
    fc.integer({ min: 0, max: 4 }),
  )
  .map(([ss, months, order, n, per, gap, after, fix]) => {
    const steps: Step[] = months.map((m): Step => ({ k: 'decrease', m }));
    order.slice(0, n).forEach((pi, k) => {
      const [wait, rec, note] = per[k] ?? [0, 1, 0];
      if (wait > 0) steps.push({ k: 'wait', days: wait });
      steps.push({ k: 'lodge', p: pi });
      if (rec === 0) steps.push({ k: 'record', p: pi });
      if (note > 0) steps.push({ k: 'wait', days: 2 + note }, { k: 'note', i: note - 1 });
    });
    steps.push({ k: 'wait', days: gap }, { k: 'batch' });
    const lodgedHere = order.slice(0, n);
    if (fix === 1) for (const pi of lodgedHere) steps.push({ k: 'enter', p: pi });
    if (fix === 2 && lodgedHere[0] !== undefined)
      steps.push({ k: 'wait', days: 5 }, { k: 'revise', p: lodgedHere[0], keep: 0 });
    if (fix === 3 && lodgedHere[0] !== undefined)
      steps.push({ k: 'wait', days: 5 }, { k: 'revise', p: lodgedHere[0], keep: 1 + (gap % 3) });
    for (const [lodge, pi] of after) {
      steps.push(lodge ? { k: 'lodge', p: pi } : { k: 'prepare', p: pi });
      if (lodge && gap % 2 === 0) steps.push({ k: 'wait', days: 3 }, { k: 'batch' });
    }
    return [ss, steps] as const;
  });

/**
 * Gap histories (accounting review 1 of T-0488, V4): shaped like U1 so the model reaches the BAS
 * between a decrease's own period and a later BAS stored as claiming it often. A decrease without a
 * note, its period lodged, the note, a later period lodged past one or two periods, a batch record,
 * then the periods in between and after prepared (sometimes one of them lodged and recorded).
 */
const gapHistory = fc
  .tuple(
    fc.constantFrom<Settings>(
      SETTINGS[0] ?? [['2026-07-01', 'monthly']],
      SETTINGS[2] ?? [['2026-07-01', 'monthly']],
    ),
    fc.constantFrom<[number, number, number[]]>(
      [0, 2, [1, 3]],
      [0, 3, [1, 2, 4]],
      [1, 3, [2, 4]],
      [0, 2, [1]],
      [1, 4, [2, 3]],
    ),
    fc.integer({ min: 1, max: 20 }),
    fc.integer({ min: 1, max: 30 }),
    fc.boolean(),
    fc.boolean(),
  )
  .map(([ss, [own, later, prep], noteAfter, gap, recordOwn, lodgeAfter]) => {
    const steps: Step[] = [
      { k: 'decrease', m: own },
      { k: 'lodge', p: own },
    ];
    if (recordOwn) steps.push({ k: 'record', p: own });
    steps.push({ k: 'wait', days: noteAfter }, { k: 'note', i: 0 }, { k: 'lodge', p: later });
    steps.push({ k: 'wait', days: gap }, { k: 'batch' });
    for (const p of prep) steps.push({ k: 'prepare', p });
    const next = prep[prep.length - 1] ?? later;
    if (lodgeAfter && next > later) steps.push({ k: 'lodge', p: next }, { k: 'record', p: next });
    return [ss, steps] as const;
  });

/**
 * Warned-again histories (T-0464, DL-1741): the "already warned, checked again" case made common.
 * A July decrease; July lodged before its note; the note; August lodged before July is recorded
 * (so the BAS as lodged does not carry it); weeks later both are recorded in a batch, and August is
 * stored as carrying it, which differs from the BAS as lodged. September is then prepared and
 * lodged while warning about it, and October and November are prepared (sometimes lodged) after:
 * the warning must stay on each (ADR-0140 A10 R20). Sometimes the preparer enters August as
 * lodged, or revises it, before or after September.
 */
const warnedAgainHistory = fc
  .tuple(
    fc.integer({ min: 0, max: 10 }),
    fc.integer({ min: 1, max: 9 }),
    fc.integer({ min: 15, max: 60 }),
    fc.integer({ min: 0, max: 5 }),
    fc.array(fc.boolean(), { minLength: 2, maxLength: 2 }),
  )
  .map(([beforeLodge, noteAfter, gap, fix, lodgeLater]) => {
    const steps: Step[] = [{ k: 'decrease', m: 0 }];
    if (beforeLodge > 0) steps.push({ k: 'wait', days: beforeLodge });
    steps.push({ k: 'lodge', p: 0 }, { k: 'wait', days: noteAfter }, { k: 'note', i: 0 });
    steps.push({ k: 'lodge', p: 1 }, { k: 'wait', days: gap }, { k: 'batch' });
    const settle: Step[] =
      fix === 1
        ? [{ k: 'enter', p: 1 }]
        : fix === 2
          ? [{ k: 'revise', p: 1, keep: 1 }]
          : fix === 3
            ? [{ k: 'confirmed', p: 2 }]
            : [];
    steps.push({ k: 'lodge', p: 2 });
    steps.push(fix === 3 ? { k: 'confirmed', p: 2 } : { k: 'record', p: 2 });
    if (fix !== 3) steps.push(...settle);
    steps.push({ k: 'prepare', p: 3 });
    if (lodgeLater[0]) steps.push({ k: 'lodge', p: 3 }, { k: 'record', p: 3 });
    steps.push({ k: 'prepare', p: 4 });
    if (lodgeLater[1]) steps.push({ k: 'lodge', p: 4 });
    return [SETTINGS[0] ?? [['2026-07-01', 'monthly']], steps] as const;
  });

/**
 * T-0464 accounting review 1 (ADR-0140 A11, DL-1785): statements that record what was really
 * lodged, even when wrong. `twice`: August is revised to claim July's decrease too (a double
 * claim, M4), then July is revised to drop it or not. Otherwise (B2): September is revised to claim
 * an August decrease while August's lodgement is not recorded yet, then August is recorded.
 */
const statementTruthHistory = fc
  .tuple(fc.boolean(), fc.boolean(), fc.integer({ min: 1, max: 9 }), fc.boolean())
  .map(([twice, resolve, gap, lodgeLater]) => {
    const steps: Step[] = twice
      ? [
          { k: 'decrease', m: 0 },
          { k: 'note', i: 0 },
          { k: 'lodge', p: 0 },
          { k: 'record', p: 0 },
          { k: 'lodge', p: 1 },
          { k: 'record', p: 1 },
          { k: 'wait', days: gap },
          { k: 'revise', p: 1, keep: 1 },
          ...(resolve
            ? [{ k: 'wait', days: 2 } as Step, { k: 'revise', p: 0, keep: 0 } as Step]
            : []),
          { k: 'prepare', p: 2 },
        ]
      : [
          { k: 'decrease', m: 1 },
          { k: 'note', i: 0 },
          { k: 'lodge', p: 0 },
          { k: 'record', p: 0 },
          { k: 'lodge', p: 1 },
          { k: 'lodge', p: 2 },
          { k: 'record', p: 2 },
          { k: 'wait', days: gap },
          { k: 'revise', p: 2, keep: 1 },
          { k: 'wait', days: 2 },
          { k: 'record', p: 1 },
          { k: 'prepare', p: 3 },
        ];
    if (lodgeLater) steps.push({ k: 'lodge', p: twice ? 2 : 3 });
    return [SETTINGS[0] ?? [['2026-07-01', 'monthly']], steps] as const;
  });

const history = fc.oneof(
  { weight: 2, arbitrary: statementTruthHistory },
  { weight: 3, arbitrary: warnedAgainHistory },
  { weight: 2, arbitrary: gapHistory },
  { weight: 3, arbitrary: catchUpHistory },
  { weight: 2, arbitrary: onTrueDays(carryHistory) },
  { weight: 3, arbitrary: onTrueDays(shapedHistory) },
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
    'U1 (re-review 5): July and September lodged, recorded later in one batch; August prepared',
    [['2026-07-01', 'monthly']],
    [
      { k: 'decrease', m: 0 },
      { k: 'lodge', p: 0 },
      { k: 'wait', days: 5 },
      { k: 'note', i: 0 },
      { k: 'lodge', p: 2 },
      { k: 'wait', days: 10 },
      { k: 'batch' },
      { k: 'prepare', p: 1 },
    ],
  ],
  [
    'T1 (re-review 4): July and August lodged, recorded later in one batch; September prepared',
    [['2026-07-01', 'monthly']],
    [
      { k: 'decrease', m: 0 },
      { k: 'lodge', p: 0 },
      { k: 'wait', days: 5 },
      { k: 'note', i: 0 },
      { k: 'lodge', p: 1 },
      { k: 'wait', days: 10 },
      { k: 'batch' },
      { k: 'prepare', p: 2 },
    ],
  ],
  [
    'M1 (found by this model): quarterly setting, October lodged as a month but not recorded, then August to September prepared',
    [['2026-07-01', 'quarterly']],
    [
      { k: 'decrease', m: 0 },
      { k: 'lodge', p: 0 },
      { k: 'record', p: 0 },
      { k: 'wait', days: 3 },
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
      { k: 'wait', days: 3 },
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
      { k: 'wait', days: 3 },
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
      { k: 'wait', days: 3 },
      { k: 'note', i: 0 },
      { k: 'lodge', p: 2 },
      { k: 'prepare', p: 1 },
    ],
  ],
];

describe('SS-PLAT-482 SS-PLAT-484 SS-PLAT-508: model-based property of the BAS lodgement warnings on true days, with gap orders (re-reviews 3 to 5) [T-0457, T-0488]', () => {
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
      betweenClaims: 0,
      visibleDiffs: 0,
      acknowledged: 0,
      entered: 0,
      revised: 0,
      confirmed: 0,
      refused: 0,
      twice: 0,
      earlierUnrecorded: 0,
      hiddenOverlap: 0,
      overlapRecorded: 0,
      sameDayHistories: 0,
    };
    await fc.assert(
      fc.asyncProperty(history, async ([ss, steps]) => {
        const o = await runHistory(ss, steps, false);
        totals.histories++;
        totals.checked += o.checked;
        totals.doubleClaims += o.doubleClaims;
        totals.missedClaims += o.missedClaims;
        totals.betweenClaims += o.betweenClaims;
        totals.visibleDiffs += o.visibleDiffs;
        totals.acknowledged += o.acknowledged;
        totals.entered += o.entered;
        totals.revised += o.revised;
        totals.confirmed += o.confirmed;
        totals.refused += o.refused;
        totals.twice += o.twice;
        totals.earlierUnrecorded += o.earlierUnrecorded;
        totals.hiddenOverlap += o.hiddenOverlap;
        totals.overlapRecorded += o.overlapRecorded;
        if (o.sameDay) totals.sameDayHistories++;
        expect(o.violations).toEqual([]);
      }),
      { numRuns: RUNS, seed: SEED, endOnFailure: true },
    );
    report(
      `SS-PLAT-482 (A)(B) seed ${String(SEED)} runs ${String(RUNS)} ${JSON.stringify(totals)}`,
    );
    expect(totals.checked).toBeGreaterThan(RUNS);
    // Review V4: the in-between case is reached often enough that it cannot drop to zero unseen.
    expect(totals.betweenClaims).toBeGreaterThanOrEqual(Math.max(1, Math.floor(RUNS / 20)));
    // T-0464 (DL-1741): entered records, revisions and confirmations are reached.
    expect(totals.entered).toBeGreaterThan(0);
    expect(totals.revised).toBeGreaterThan(0);
    expect(totals.confirmed).toBeGreaterThan(0);
    // Review 1: double claims recorded by a statement, and claims of an earlier unrecorded period.
    expect(totals.twice).toBeGreaterThan(0);
    expect(totals.earlierUnrecorded).toBeGreaterThan(0);
    // The warned-again case is common (at least one per ten histories), not left to chance.
    expect(totals.acknowledged).toBeGreaterThanOrEqual(Math.max(1, Math.floor(RUNS / 10)));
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
