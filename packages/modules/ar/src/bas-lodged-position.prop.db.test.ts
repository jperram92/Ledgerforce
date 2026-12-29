/**
 * SS-PLAT-570 — T-0465 accounting review 1 (B1, B2), ADR-0140 A14, DL-1868: one rule for a change
 * to a lodged BAS period. Per lodged BAS, the GST counted in all records together (the effective
 * record, the later BASs' records that include a change, and what a later BAS not yet lodged will
 * include) and what the pages show as still open add up to the GST of the ledger. Whatever differs
 * is shown once, so a reader who follows every page corrects each amount once.
 *
 * The oracle is plain addition over the records and the ledger; it does not use the change list.
 * Random sequences on either basis, with sales (GP-001) and purchases (GP-008): a change posted
 * after August was recorded, its reversal, answers (included in September or October, revised,
 * already in the BAS as lodged), later BASs recorded, August revised, labels entered as lodged.
 * Real PostgreSQL as lf_app; every journal through the posting engine.
 */
import { Decimal } from 'decimal.js';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { lodgedBasSnapshot } from './bas-snapshot-read.ts';
import {
  AUG,
  OCT,
  SEP,
  answer,
  augustChange,
  codeOf,
  golden,
  ledgerGst,
  lodge,
  lodgedCompanies,
  prepare,
  settle,
  statement,
  type Co,
  type Period,
} from './testing/lodged-fixture.ts';

const T = 1_800_000;
const companies = lodgedCompanies('01900000-0000-7000-8000-00000477');
afterAll(() => companies.closeAll());

type Step =
  | { k: 'change'; sale: boolean }
  | { k: 'reverse'; i: number }
  | { k: 'later'; i: number; p: number }
  | { k: 'record' }
  | { k: 'revise'; all: boolean; i: number }
  | { k: 'enter'; today: boolean; answer: boolean };

const LATER: readonly Period[] = [SEP, OCT];

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.boolean().map((sale): Step => ({ k: 'change', sale })) },
  { weight: 2, arbitrary: fc.nat(5).map((i): Step => ({ k: 'reverse', i })) },
  {
    weight: 3,
    arbitrary: fc.tuple(fc.nat(7), fc.nat(1)).map(([i, p]): Step => ({ k: 'later', i, p })),
  },
  { weight: 2, arbitrary: fc.constant<Step>({ k: 'record' }) },
  {
    weight: 1,
    arbitrary: fc.tuple(fc.boolean(), fc.nat(7)).map(([all, i]): Step => ({ k: 'revise', all, i })),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.boolean(), fc.boolean())
      .map(([today, a]): Step => ({ k: 'enter', today, answer: a })),
  },
);

/** "$1,234.00" in a message → Decimal; the sign from the words around it. */
const money = (s: string) => new Decimal(s.replace(/[$,]/g, ''));

/** What the pages show as still open for August: GST payable, positive = under-paid. */
async function shownOpen(c: Co) {
  const p = await prepare(c, AUG);
  let open = new Decimal(0);
  for (const ch of p.lodgedPeriod?.changes ?? []) {
    if (ch.needsAnswer) open = open.plus(new Decimal(ch.gst).times(1 - ch.count));
  }
  for (const w of p.lodgedBasWarnings) {
    if (w.code !== 'STATEMENT_LABELS_DIFFER') continue;
    const m = /this BAS (over|under)-paid GST by (-?\$[\d,]+\.\d\d)/.exec(w.message);
    if (!m?.[2]) throw new Error(`unreadable label warning: ${w.message}`);
    open = m[1] === 'over' ? open.minus(money(m[2])) : open.plus(money(m[2]));
  }
  return { open, page: p };
}

/** The oracle: ledger less records less what a BAS not yet lodged will include, for all BASs. */
async function oracle(c: Co, lodged: ReadonlyMap<Period, string>) {
  let ledger = new Decimal(0);
  let records = new Decimal(0);
  for (const [p, id] of lodged) {
    ledger = ledger.plus(await ledgerGst(c, p));
    const s = await c.f.inTenant((trx) =>
      lodgedBasSnapshot(trx, { companyId: c.f.companyId, lodgementId: id }),
    );
    const l = s?.labels ?? {};
    records = records.plus(new Decimal(l['1A'] ?? '0').minus(l['1B'] ?? '0'));
  }
  let planned = new Decimal(0);
  for (const p of LATER) {
    if (lodged.has(p)) continue;
    for (const x of (await prepare(c, p)).includedChanges) planned = planned.plus(x.gst);
  }
  return ledger.minus(records).minus(planned);
}

async function run(basis: 'accrual' | 'cash', steps: readonly Step[]) {
  const c = await companies.company(basis);
  // The BAS as lodged: one sale dated 5 Aug (settled on 6 Aug on the cash basis).
  const base = await golden(c, 'GP-001', '2026-08-05');
  if (basis === 'cash') await settle(c, base, true, '2026-08-06');
  const aug = await lodge(c, AUG, '2026-09-21');
  const lodged = new Map<Period, string>([[AUG, aug]]);
  const changes: { key: string; reverse: () => Promise<string>; reversed: boolean }[] = [];
  const keys: string[] = [];
  const trace: string[] = [];
  for (const s of steps) {
    trace.push(JSON.stringify(s));
    if (s.k === 'change') {
      const ch = await augustChange(c, s.sale);
      changes.push({ ...ch, reversed: false });
      keys.push(ch.key);
    } else if (s.k === 'reverse') {
      const ch = changes[s.i % Math.max(changes.length, 1)];
      if (!ch || ch.reversed) continue;
      ch.reversed = true;
      keys.push(await ch.reverse());
    } else if (s.k === 'later') {
      const key = keys[s.i % Math.max(keys.length, 1)];
      if (!key) continue;
      trace.push(
        await codeOf(answer(c, aug, { keys: [key], answer: 'included_later', later: LATER[s.p] })),
      );
    } else if (s.k === 'record') {
      const next = LATER.find((p) => !lodged.has(p));
      if (!next) continue;
      lodged.set(next, await lodge(c, next, `2026-${next === SEP ? '10' : '11'}-21`));
    } else if (s.k === 'revise') {
      const today = (await prepare(c, AUG)).labels;
      const id = await statement(c, aug, 'revision', today);
      const named = s.all ? keys : keys.slice(s.i % Math.max(keys.length, 1)).slice(0, 1);
      for (const key of named)
        trace.push(
          await codeOf(answer(c, aug, { keys: [key], answer: 'revised', statementId: id })),
        );
    } else {
      const p = await prepare(c, AUG);
      const labels = s.today ? p.labels : (p.lodgedPeriod?.labels ?? p.labels);
      const id = await statement(c, aug, 'entered', {
        G1: labels.G1 ?? '0',
        '1A': labels['1A'] ?? '0',
        '1B': labels['1B'] ?? '0',
      });
      if (s.answer)
        for (const key of keys)
          trace.push(
            await codeOf(answer(c, aug, { keys: [key], answer: 'revised', statementId: id })),
          );
    }
  }
  const expected = await oracle(c, lodged);
  const { open } = await shownOpen(c);
  expect(
    { open: open.toDecimalPlaces(2).toString(), trace },
    'what the pages show as open equals ledger less records',
  ).toEqual({ open: expected.toDecimalPlaces(2).toString(), trace });
}

describe('SS-PLAT-570 one rule: records and open changes add up to the ledger [T-0465]', () => {
  it(
    'SS-PLAT-570 random changes, reversals, answers, records, revisions and entered labels',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<'accrual' | 'cash'>('accrual', 'cash'),
          fc.array(step, { minLength: 2, maxLength: 7 }),
          (basis, steps) => run(basis, steps),
        ),
        { numRuns: 30, seed: 465, endOnFailure: true },
      );
    },
    T,
  );
  // Without statements the sequences reach the reversal family (B1) instead of the entered labels
  // family (B2), which shrinks first in the run above.
  it(
    'SS-PLAT-570 random changes, reversals, answers and records, no statements',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<'accrual' | 'cash'>('accrual', 'cash'),
          fc.array(
            step.filter((x) => x.k !== 'enter' && x.k !== 'revise'),
            { minLength: 2, maxLength: 7 },
          ),
          (basis, steps) => run(basis, steps),
        ),
        { numRuns: 30, seed: 4651 },
      );
    },
    T,
  );
});
