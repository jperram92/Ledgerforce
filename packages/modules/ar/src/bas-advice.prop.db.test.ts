/**
 * T-0464 accounting re-review 2 R1 (ADR-0140 A13, DL-1807): a correct BAS that followed
 * LedgerForce's own advice never warns. Property over every advice text that gives an amount:
 *
 * - STATEMENT_LABELS_DIFFER: "report $X less GST" / "report $X more GST on a later BAS" (random
 *   difference and direction);
 * - DECREASE_CLAIMED_TWICE on a BAS not yet lodged: "pay back $X on a later BAS";
 * - STORED_CLAIM_AFTER_LODGEMENT_DAY: "add $X to 1B on this BAS".
 *
 * Each run reads the amount from the text, follows the text literally on the later BAS (the labels
 * LedgerForce prepares, moved by that amount, and the correction or claim recorded with it), then
 * no BAS of the history shows that warning or a label difference. Against a real PostgreSQL as
 * lf_app; each run is a fresh tenant, so runs are few (LF_BAS_ADVICE_RUNS, default 8; fixed seed
 * LF_BAS_ADVICE_SEED for a reproducible counterexample).
 */
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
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
  restateAt,
  sale,
  startHistory,
  type History,
  type Period,
} from './testing/bas-history.ts';

const RUNS = Number.parseInt(process.env['LF_BAS_ADVICE_RUNS'] ?? '8', 10);
const SEED = Number.parseInt(process.env['LF_BAS_ADVICE_SEED'] ?? '4640', 10);
const b = newHistoryBase();
afterAll(async () => {
  await closeHistories(b);
});
let k = 100;
const start = () => startHistory(b, `01900000-0000-7000-8000-000000474${String(k++)}`);
const M = (m: string, e: string): Period => [`2026-${m}-01`, `2026-${m}-${e}`];
const JUL = M('07', '31');
const AUG = M('08', '31');
const SEP = M('09', '30');
const OCT = M('10', '31');
const c = (d: string) => [{ sourceId: d }];
const money = (v: Decimal.Value) =>
  Money.of(new Decimal(v).toString(), 'AUD').toNumericString().slice(0, -2);
const labelsOf = async (x: History, p: Period) => ({ ...(await prepare(x, p)).labels });
/** The one amount the advice names, as dollars and cents. */
const amountIn = (text: string, re: RegExp): string => {
  const m = re.exec(text);
  expect(m, `advice ${String(re)} in: ${text}`).not.toBeNull();
  return (m?.[1] ?? '').replaceAll(',', '');
};
const warnings = async (x: History, p: Period) => (await prepare(x, p)).lodgedBasWarnings;

/** The labels of a later BAS that follows "report $X more|less GST": 1A up, or 1B up. */
const moved = (lf: Record<string, string>, more: boolean, amount: string) => ({
  G1: money(lf['G1'] ?? '0'),
  '1A': money(more ? new Decimal(lf['1A'] ?? '0').plus(amount) : (lf['1A'] ?? '0')),
  '1B': money(more ? (lf['1B'] ?? '0') : new Decimal(lf['1B'] ?? '0').plus(amount)),
});

async function labelsAdvice(cents: number, over: boolean): Promise<void> {
  const x = await start();
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  await issueAt(x, d, '2026-07-25', at('2026-07-25'));
  await sale(x, '2026-07-05', '1000.00');
  const j = (await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'))).lodgement.lodgementId;
  const lf = await labelsOf(x, JUL);
  const delta = new Decimal(cents).dividedBy(100);
  // Lodged with a GST difference: 1A too high (over-paid) or 1B too high (under-paid).
  await restate(x, j, {
    kind: 'entered',
    claimed: c(d),
    checked: c(d),
    labels: {
      G1: money(lf.G1),
      '1A': money(over ? new Decimal(lf['1A']).plus(delta) : lf['1A']),
      '1B': money(over ? lf['1B'] : new Decimal(lf['1B']).plus(delta)),
    },
    reason: 'As lodged',
  });
  const w = find(await warnings(x, JUL), 'STATEMENT_LABELS_DIFFER');
  expect(w).toHaveLength(1);
  const text = w[0]?.message ?? '';
  const amount = amountIn(text, /report \$([\d,]+\.\d\d) (?:less|more) GST on a later BAS/);
  const more = /report \$[\d,]+\.\d\d more GST/.test(text);
  const a = (await lodgeAt(x, AUG, '2026-09-21', at('2026-09-21'))).lodgement.lodgementId;
  await restate(x, a, {
    kind: 'entered',
    claimed: [],
    labels: moved(await labelsOf(x, AUG), more, amount),
    corrections: [{ kind: 'labels', sourceLodgementId: j, amount: more ? amount : `-${amount}` }],
    reason: 'Corrected as advised',
  });
  for (const p of [JUL, AUG, SEP])
    expect(find(await warnings(x, p), 'STATEMENT_LABELS_DIFFER')).toEqual([]);
}

async function payBackAdvice(): Promise<void> {
  const x = await start();
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  await issueAt(x, d, '2026-07-25', at('2026-07-25'));
  await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
  const a = (await lodgeAt(x, AUG, '2026-09-21', at('2026-09-21'))).lodgement.lodgementId;
  await restate(x, a, { kind: 'entered', claimed: c(d), checked: c(d), reason: 'Both claimed' });
  const w = find(await warnings(x, SEP), 'DECREASE_CLAIMED_TWICE');
  expect(w).toHaveLength(1);
  const amount = amountIn(
    w[0]?.message ?? '',
    /pay back \$([\d,]+\.\d\d) \(one claim\) on the next BAS you lodge/,
  );
  const s = (await lodgeAt(x, SEP, '2026-10-21', at('2026-10-21'))).lodgement.lodgementId;
  await restate(x, s, {
    kind: 'entered',
    claimed: [],
    labels: moved(await labelsOf(x, SEP), true, amount),
    corrections: [{ kind: 'double_claim', sourceLodgementId: a, sourceId: d, amount }],
    reason: 'Paid back as advised',
  });
  for (const p of [JUL, AUG, SEP, OCT]) {
    const ws = await warnings(x, p);
    expect(find(ws, 'DECREASE_CLAIMED_TWICE')).toEqual([]);
    expect(find(ws, 'STATEMENT_LABELS_DIFFER')).toEqual([]);
  }
}

async function addAdvice(): Promise<void> {
  const x = await start();
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  await issueAt(x, d, '2026-07-25', at('2026-07-25'));
  const j = (await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'))).lodgement.lodgementId;
  await restateAt(
    x,
    j,
    { kind: 'revision', claimed: [], revisedOn: '2026-09-23', reason: 'Claim taken out' },
    at('2026-09-24'),
  );
  await lodgeAt(x, AUG, '2026-09-21', at('2026-09-26'));
  const text = (await warnings(x, SEP)).map((v) => v.message).join('\n');
  const amount = amountIn(text, /add \$([\d,]+\.\d\d) to 1B on this BAS/);
  const s = (await lodgeAt(x, SEP, '2026-10-21', at('2026-10-21'))).lodgement.lodgementId;
  await restate(x, s, {
    kind: 'entered',
    claimed: c(d),
    checked: c(d),
    labels: moved(await labelsOf(x, SEP), false, amount),
    reason: 'Claimed as advised',
  });
  for (const p of [SEP, OCT]) {
    const ws = await warnings(x, p);
    expect(find(ws, 'STATEMENT_LABELS_DIFFER')).toEqual([]);
    expect(ws.map((v) => v.message).join('\n')).not.toMatch(/add \$[\d,]+\.\d\d to 1B/);
  }
}

describe('SS-PLAT-560: following an advice text that gives an amount ends its warning [T-0464 re-review 2 R1]', () => {
  it('property: every amount advice, followed literally, leaves no warning of its kind', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.record({
            kind: fc.constant('labels' as const),
            cents: fc.integer({ min: 100, max: 99_999 }),
            over: fc.boolean(),
          }),
          fc.constant({ kind: 'payBack' as const }),
          fc.constant({ kind: 'add' as const }),
        ),
        async (s) => {
          if (s.kind === 'labels') await labelsAdvice(s.cents, s.over);
          else if (s.kind === 'payBack') await payBackAdvice();
          else await addAdvice();
        },
      ),
      {
        numRuns: RUNS,
        seed: SEED,
        endOnFailure: true,
        // Every kind of advice runs at least once, whatever the seed draws.
        examples: [
          [{ kind: 'labels', cents: 1000, over: true }],
          [{ kind: 'labels', cents: 7501, over: false }],
          [{ kind: 'payBack' }],
          [{ kind: 'add' }],
        ],
      },
    );
  }, 1_200_000);
});
