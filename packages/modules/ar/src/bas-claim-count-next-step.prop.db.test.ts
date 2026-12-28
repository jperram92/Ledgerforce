/**
 * T-0464 accounting re-review 4 (ADR-0140 A13 R30d, DL-1840), property over random histories: a
 * decrease is claimed and paid back by the BASs for February to May 2026 at random (February may be
 * revised to leave it out), on the accruals basis (a GP-057b decrease, GST 75.01) or the cash
 * basis (a refund, GST 200.00), with or without its adjustment note held. Then the test follows
 * ONLY the next step that the open BAS's warning names, one step at a time, taking the count again
 * after each step:
 *
 * - "get the adjustment note first" / "get it as well": the note is issued;
 * - "this BAS already claims it: lodge it": the open BAS is lodged as prepared;
 * - "claim $X on the next BAS you lodge": the open BAS is lodged and records one claim of $X;
 * - "pay back $X (one claim)": the open BAS is lodged and records one payback of $X.
 *
 * It must end, with no warning of the claim count left on any BAS, at count one, and the GST the
 * lodged records claim less what they pay back must equal the true total to the cent. The oracle
 * computes the true total from the documents (the decrease's GST, once its adjustment note is
 * held; nothing before), not from claims less paybacks. Each amount named must be the decrease's
 * GST once (never a multiple).
 *
 * T-0464 re-review 5 (ADR-0140 A13 R30e, DL-1847):
 * - the texts of the lodged BASs are followed too: each lodged BAS's claim count warning must name
 *   the same next step as the open BAS (v2: never "claim" where the next BAS carries it in); with
 *   no warning on the open BAS, a lodged BAS that says to get the note (count one, v3) is followed;
 * - the waiting list's promise (v1): when the note is issued while the decrease waits, the open
 *   BAS carries it in exactly when the list said `automatic`;
 * - the note that never comes (v3): every "get the note" is ignored; "If you cannot get the note,
 *   pay back the last claim too" is followed, paying back the claim the statement form offers. It
 *   must end at count nought with the lodged total equal to the true total (nothing), with no
 *   claimed-twice warning and no such sentence left (a count of nought says the GST is right).
 *   Histories with fewer claims than paybacks are outside it (a count below nought with no note
 *   is still "get the note first").
 *
 * Against a real PostgreSQL as lf_app; each run is a fresh tenant (LF_BAS_NEXT_RUNS per variant,
 * default 3; seed LF_BAS_NEXT_SEED).
 */
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import fc from 'fast-check';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { lodgedBasCorrectionSources } from './bas-lodged-statement.ts';
import { claimCountsOf } from './single-supply-bas.ts';
import {
  at,
  cashRefundAt,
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

const RUNS = Number.parseInt(process.env['LF_BAS_NEXT_RUNS'] ?? '3', 10);
const SEED = Number.parseInt(process.env['LF_BAS_NEXT_SEED'] ?? '4642', 10);
const b = newHistoryBase();
afterAll(async () => {
  await closeHistories(b);
});
let k = 100;
const M = (m: string, e: string): Period => [`2026-${m}-01`, `2026-${m}-${e}`];
const HISTORY = [M('02', '28'), M('03', '31'), M('04', '30'), M('05', '31')] as const;
const LATER = [
  M('06', '30'),
  M('07', '31'),
  M('08', '31'),
  M('09', '30'),
  M('10', '31'),
  M('11', '30'),
];
const CODES = ['DECREASE_CLAIM_COUNT', 'DECREASE_CLAIMED_TWICE'];
const LAST =
  /If you cannot get the note, pay back the last claim too: pay back \$([\d,]+\.\d\d) \(one claim\)/;
type Action = 'note-first' | 'note-or-last' | 'lodge' | 'claim' | 'payback';
/** The next step a claim count text names (re-review 5: open and lodged BASs alike). */
const actionOf = (t: string): Action => {
  if (/Next step: get the adjustment note first/.test(t)) return 'note-first';
  if (/Next step: get the adjustment note:/.test(t)) return 'note-or-last';
  if (
    /Next step: this BAS already claims it: lodge it/.test(t) ||
    /Next step: the next BAS you lodge already carries it in: lodge it as prepared/.test(t)
  )
    return 'lodge';
  if (/Next step: claim \$/.test(t)) return 'claim';
  if (/Next step: pay back \$/.test(t)) return 'payback';
  throw new Error(`no next step in: ${t}`);
};
type NoteMode = 'held' | 'told' | 'never';
/** The 21st of the month after the period: its lodgement day. */
const lodgedOn = (p: Period) => {
  const [y = 0, m = 0] = p[1].split('-').map((v) => Number.parseInt(v, 10));
  return `${String(m === 12 ? y + 1 : y)}-${String((m % 12) + 1).padStart(2, '0')}-21`;
};
/** The day after the period ends. */
const dayAfter = (p: Period) => {
  const d = new Date(`${p[1]}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
/** Dollars and cents, as the API takes them. */
const cents = (v: Decimal) => Money.of(v.toString(), 'AUD').toNumericString().slice(0, -2);
const lodge = async (x: History, p: Period) =>
  (await lodgeAt(x, p, lodgedOn(p), at(lodgedOn(p)))).lodgement.lodgementId;

/** The true GST of the decrease from its documents (GP-057b: 10% of the net decrease; cash: 1/11 of the refund). */
const documentGst = (basis: 'accrual' | 'cash') =>
  basis === 'accrual'
    ? new Decimal('10000.00').minus('9249.90').times('0.1')
    : new Decimal('2200.00').dividedBy(11);

const noteHeld = (x: History, d: string) =>
  x.f.inTenant(
    async (trx) =>
      (
        await sql<{ n: string }>`
          SELECT count(*)::text AS n FROM app.adjustment_note
           WHERE company_id = ${x.f.companyId}::uuid AND source_id = ${d}::uuid`.execute(trx)
      ).rows[0]?.n !== '0',
  );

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

const countOf = (x: History, d: string) =>
  x.f.inTenant(async (trx) => {
    const all = await claimCountsOf(trx, x.f.companyId);
    return [...all].find(([key]) => key.endsWith(`:${d}`))?.[1];
  });

interface Step {
  readonly claim: boolean;
  /** Which earlier claimers (by index into the claimers so far) this record pays back. */
  readonly payback: readonly boolean[];
}
const step = fc.record({
  claim: fc.boolean(),
  payback: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
});

async function play(
  basis: 'accrual' | 'cash',
  mode: NoteMode | boolean,
  first: boolean,
  steps: readonly Step[],
  reviseFirstOut: boolean,
): Promise<void> {
  const x = await startHistory(
    b,
    `01900000-0000-7000-8000-000000476${String(k++)}`,
    [['2026-01-01', 'monthly']],
    basis,
  );
  const d =
    basis === 'accrual'
      ? await decreaseAt(x, '2026-02-20', at('2026-02-20'), '2026-02-01')
      : await cashRefundAt(x, '2026-02-01', '2026-02-20', at('2026-02-20'));
  const noteMode: NoteMode = mode === true ? 'held' : mode === false ? 'told' : mode;
  if (noteMode === 'held') await issueAt(x, d, '2026-02-25', at('2026-02-25'));
  const gst = documentGst(basis);
  const ids: string[] = [];
  const claims = new Set<number>();
  let paid = 0;
  for (const [i, p] of HISTORY.entries()) {
    ids.push(await lodge(x, p));
    const s =
      i === 0 ? { claim: first, payback: [] } : (steps[i - 1] ?? { claim: false, payback: [] });
    const sources = [...claims].filter((_, j) => s.payback[j] === true);
    if (s.claim) claims.add(i);
    paid += sources.length;
    await restate(x, ids[i] ?? '', {
      kind: 'entered',
      claimed: s.claim ? [{ sourceId: d }] : [],
      checked: [{ sourceId: d }],
      corrections: sources.map((c) => ({
        kind: 'double_claim' as const,
        sourceLodgementId: ids[c] ?? '',
        sourceId: d,
        amount: cents(gst),
      })),
      reason: 'As lodged',
    });
  }
  if (reviseFirstOut && claims.has(0)) {
    await restate(x, ids[0] ?? '', {
      kind: 'revision',
      revisedOn: '2026-12-01',
      claimed: [],
      checked: [{ sourceId: d }],
      reason: 'Claim taken out',
    });
    claims.delete(0);
  }
  const count = claims.size - paid;
  // Inside the rule: a count other than one with something recorded (a count of nought with
  // nothing recorded is the carry rules'), and few enough steps for the months left to lodge.
  fc.pre(
    noteMode === 'never'
      ? claims.size > 0 && count >= 1 && count <= 5
      : count !== 1 && (claims.size > 0 || paid > 0) && count >= -4 && count <= 5,
  );

  const amountOf = (text: string, re: RegExp) => {
    const m = re.exec(text);
    expect(m, `${String(re)} in: ${text}`).not.toBeNull();
    const v = new Decimal((m?.[1] ?? '').replaceAll(',', ''));
    // Never a multiple: one claim or one payback is the decrease's GST once.
    expect(v.equals(gst), `amount in: ${text}`).toBe(true);
    return cents(v);
  };
  const lodged = [...HISTORY];
  const issue = async (open: Period) => {
    const day = dayAfter(lodged.at(-1) ?? open);
    // v1: the waiting list's promise is kept when the note arrives.
    const carry = (await prepare(x, open)).waitingForNotes.find((w) => w.sourceId === d)?.carry;
    await issueAt(x, d, day, at(day));
    if (carry !== undefined) {
      const carried = (await prepare(x, open)).carriedIn.some((m) => m.sourceId === d);
      expect(carried, `carry ${carry} kept on ${open[0]}`).toBe(carry === 'automatic');
    }
  };
  const payBack = async (open: Period, amount: string, offeredOnly: boolean) => {
    const n = await countOf(x, d);
    const id = await lodge(x, open);
    // A claim no payback names yet, the last lodged first (else the last claim).
    const free = (n?.claimers ?? []).filter(
      (c) => !(n?.paybacks ?? []).some((q) => q.sourceLodgementId === c.lodgementId),
    );
    let source = (free.at(-1) ?? n?.claimers.at(-1))?.lodgementId ?? '';
    if (offeredOnly) {
      // v3: the claim the statement form offers for payback.
      const offers = (
        await x.f.inTenant((trx) =>
          lodgedBasCorrectionSources(trx, { companyId: x.f.companyId, lodgementId: id }),
        )
      ).filter((o) => o.claimed.some((m) => m.sourceId === d));
      expect(offers.length, 'the form offers the last claim').toBeGreaterThanOrEqual(1);
      expect(offers.map((q) => q.lodgementId)).toContain(source);
      source = offers[0]?.lodgementId ?? '';
    }
    await restate(x, id, {
      kind: 'entered',
      claimed: [],
      checked: [{ sourceId: d }],
      corrections: [{ kind: 'double_claim', sourceLodgementId: source, sourceId: d, amount }],
      reason: 'Paid back as advised',
    });
  };
  const countTexts = async (p: Period) => {
    const ws = (await prepare(x, p)).lodgedBasWarnings;
    return CODES.flatMap((code) => find(ws, code)).map((w) => w.message);
  };
  let held = noteMode === 'held';
  let o = 0;
  for (let guard = 0; guard < 16; guard += 1) {
    const open = LATER[o];
    expect(open, 'months left to lodge').toBeDefined();
    if (!open) return;
    const texts = await countTexts(open);
    expect(texts.length, 'at most one warning on the open BAS').toBeLessThanOrEqual(1);
    const text = texts[0];
    // Re-review 5 v2: every lodged BAS in the count names the same next step as the open BAS.
    const lodgedActions = new Set<Action>();
    const lastTexts: string[] = [];
    for (const p of lodged) {
      for (const t of await countTexts(p)) lodgedActions.add(actionOf(t));
      for (const w of (await prepare(x, p)).lodgedBasWarnings)
        if (LAST.test(w.message)) lastTexts.push(w.message);
    }
    if (text !== undefined) {
      const a = actionOf(text);
      for (const l of lodgedActions) expect(l, `lodged BAS against open: ${text}`).toBe(a);
    }
    if (text === undefined) {
      if (lodgedActions.has('note-or-last') || lastTexts.length > 0) {
        if (noteMode === 'told' && !held) {
          await issue(open);
          held = true;
          continue;
        }
        if (noteMode === 'never') {
          const t = lastTexts[0] ?? '';
          const amount = amountOf(t, LAST);
          await payBack(open, amount, true);
          lodged.push(open);
          o += 1;
          continue;
        }
      }
      break;
    }
    if (noteMode === 'never' && /Next step: get the adjustment note first/.test(text)) {
      // A count of nought with no note: the GST is right; nothing more while no note comes.
      expect(text).toContain('In all, the GST is right while no adjustment note is held.');
      break;
    }
    if (
      noteMode !== 'never' &&
      (/Next step: get the adjustment note first/.test(text) || /get it as well/.test(text))
    ) {
      await issue(open);
      held = true;
      if (/Next step: get the adjustment note first/.test(text)) continue;
    }
    if (/Next step: this BAS already claims it: lodge it/.test(text)) {
      await lodge(x, open);
    } else if (/Next step: claim \$/.test(text)) {
      const amount = amountOf(text, /Next step: claim \$([\d,]+\.\d\d) on the next BAS you lodge/);
      const id = await lodge(x, open);
      await restate(x, id, {
        kind: 'entered',
        claimed: [{ sourceId: d }],
        checked: [{ sourceId: d }],
        reason: `Claimed ${amount} as advised`,
      });
    } else if (/Next step: pay back \$/.test(text)) {
      const amount = amountOf(text, /Next step: pay back \$([\d,]+\.\d\d) \(one claim\)/);
      await payBack(open, amount, false);
    } else {
      throw new Error(`no next step in: ${text}`);
    }
    lodged.push(open);
    o += 1;
  }
  const end = LATER[o];
  for (const p of [...lodged, ...(end ? [end] : [])]) {
    const ws = (await prepare(x, p)).lodgedBasWarnings;
    for (const w of ws) expect(w.message, `on ${p[0]}`).not.toMatch(LAST);
    if (noteMode === 'never') {
      expect(
        ws.map((w) => w.code),
        p[0],
      ).not.toContain('DECREASE_CLAIMED_TWICE');
      for (const w of find(ws, 'DECREASE_CLAIM_COUNT'))
        expect(w.message).toContain('In all, the GST is right while no adjustment note is held.');
    } else {
      for (const code of CODES)
        expect(
          ws.map((w) => w.code),
          `${code} on ${p[0]}`,
        ).not.toContain(code);
    }
  }
  expect((await countOf(x, d))?.count ?? 0).toBe(noteMode === 'never' ? 0 : 1);
  const truth = (await noteHeld(x, d)) ? gst : new Decimal(0);
  if (noteMode === 'never') expect(await noteHeld(x, d)).toBe(false);
  const total = await lodgedTotal(x, d);
  expect(
    total.equals(truth),
    `lodged total ${total.toString()} equals the true total ${truth.toString()}`,
  ).toBe(true);
}

describe('SS-PLAT-561: following only the next step ends at count one with the true total [T-0464 re-review 4]', () => {
  for (const basis of ['accrual', 'cash'] as const) {
    for (const withNote of ['held', 'told', 'never'] as const) {
      it(`property: ${basis}, note ${withNote === 'held' ? 'held' : withNote === 'told' ? 'not held' : 'never held'}`, async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.boolean(),
            fc.array(step, { minLength: 3, maxLength: 3 }),
            fc.boolean(),
            async (first, steps, reviseFirstOut) => {
              await play(basis, withNote, first, steps, reviseFirstOut);
            },
          ),
          { numRuns: RUNS, seed: SEED, endOnFailure: true },
        );
      }, 1_800_000);
    }
  }

  it('the four named paths each end right: claim on a later BAS, lodge the carrying BAS, pay back, get the note', async () => {
    // Fixed histories, so every next step is taken at least once whatever the random runs give.
    await play(
      'accrual',
      true,
      true,
      [
        { claim: false, payback: [true, false, false] },
        { claim: false, payback: [] },
        { claim: false, payback: [] },
      ],
      true,
    );
    await play(
      'accrual',
      true,
      true,
      [
        { claim: true, payback: [] },
        { claim: false, payback: [true, true, false] },
        { claim: false, payback: [] },
      ],
      false,
    );
    await play(
      'accrual',
      true,
      true,
      [
        { claim: true, payback: [] },
        { claim: true, payback: [] },
        { claim: false, payback: [] },
      ],
      false,
    );
    await play(
      'cash',
      false,
      true,
      [
        { claim: true, payback: [] },
        { claim: false, payback: [true, true, false] },
        { claim: false, payback: [] },
      ],
      false,
    );
    await play(
      'cash',
      false,
      true,
      [
        { claim: true, payback: [] },
        { claim: false, payback: [] },
        { claim: false, payback: [] },
      ],
      false,
    );
  }, 1_800_000);

  it('re-review 5: the note that never comes ends at count nought with the true total (claimed twice, three times, once)', async () => {
    // Claimed in February and March, February paid back in April: count one, no note (v3).
    await play(
      'accrual',
      'never',
      true,
      [
        { claim: true, payback: [] },
        { claim: false, payback: [true, false, false] },
        { claim: false, payback: [] },
      ],
      false,
    );
    // Claimed three times: two paybacks on open BASs, then the last claim from a lodged BAS's text.
    await play(
      'cash',
      'never',
      true,
      [
        { claim: true, payback: [] },
        { claim: true, payback: [] },
        { claim: false, payback: [] },
      ],
      false,
    );
    // Claimed once, never paid back: the lodged BAS's attribution text names the last payback.
    await play(
      'accrual',
      'never',
      false,
      [
        { claim: true, payback: [] },
        { claim: false, payback: [] },
        { claim: false, payback: [] },
      ],
      false,
    );
  }, 1_800_000);
});
