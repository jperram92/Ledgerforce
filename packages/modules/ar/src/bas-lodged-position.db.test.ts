/**
 * SS-PLAT-568, SS-PLAT-569, SS-PLAT-570 — T-0465 accounting review 1 (ADR-0140 A14, DL-1868,
 * DL-1869): the reviewer's probes as named tests, on the one rule. Per change and lodged BAS, the
 * GST the records count (the effective record, a revision or labels entered as lodged that include
 * it, the later BASs' records, a later BAS not yet lodged that will include it) equals the ledger's;
 * whatever differs is open and shown once, in one place, with one remedy.
 *
 * GP-001 (GST 125.00) dated 10 Aug, posted after August was recorded; GP-008 (GST 250.00) for a
 * bill. Real PostgreSQL as lf_app; every journal through the posting engine.
 */
import { Decimal } from 'decimal.js';
import { afterAll, describe, expect, it } from 'vitest';
import {
  AUG,
  NOV,
  OCT,
  SEP,
  answer,
  augustChange,
  codeOf,
  golden,
  lodge,
  lodgedCompanies,
  prepare,
  settle,
  statement,
  type Co,
  type Period,
} from './testing/lodged-fixture.ts';

const T = 300_000;
const companies = lodgedCompanies('01900000-0000-7000-8000-00000478');
afterAll(() => companies.closeAll());

const d = (v: string | undefined) => new Decimal(v ?? '0');
const changesOf = async (c: Co) => (await prepare(c, AUG)).lodgedPeriod?.changes ?? [];
const codes = async (c: Co, p: Period) =>
  (await prepare(c, p)).lodgedBasWarnings.map((w) => w.code);
const warning = async (c: Co, p: Period, code: string) =>
  (await prepare(c, p)).lodgedBasWarnings.find((w) => w.code === code)?.message ?? null;

/** August recorded with nothing, optionally labels entered as lodged, then a change. */
async function august(basis: 'accrual' | 'cash', sale = true, entered?: Record<string, string>) {
  const c = await companies.company(basis);
  const aug = await lodge(c, AUG, '2026-09-21');
  if (entered) await statement(c, aug, 'entered', entered);
  const ch = await augustChange(c, sale);
  return { c, aug, ch };
}

describe('SS-PLAT-569 B1: a change dealt with and then reversed is open again, opposite sign [T-0465]', () => {
  it(
    'SS-PLAT-569 included in September, September recorded, then reversed in August: the reversal is open and can go in October',
    async () => {
      const { c, aug, ch } = await august('accrual');
      await answer(c, aug, { keys: [ch.key], answer: 'included_later', later: SEP });
      await lodge(c, SEP, '2026-10-21');
      const rev = await ch.reverse();
      const r = (await changesOf(c)).find((x) => x.key === rev);
      expect(r).toMatchObject({ needsAnswer: true, gst: '-125.0000', open: '-125.0000' });
      expect((await prepare(c, AUG)).lodgedPeriod?.openGst).toBe('-125.0000');
      expect(await warning(c, OCT, 'LODGED_PERIOD_CHANGED')).toContain('over-paid by $125.00');
      expect(
        await codeOf(answer(c, aug, { keys: [rev], answer: 'included_later', later: OCT })),
      ).toBe('OK');
      expect((await prepare(c, OCT)).includedChanges.map((x) => x.gst)).toEqual(['-125.0000']);
      expect(await codes(c, NOV)).not.toContain('LODGED_PERIOD_CHANGED');
    },
    T,
  );

  it(
    'SS-PLAT-569 answered September, not yet recorded, then reversed: the reversal is open; answered into September too, September nets to nil',
    async () => {
      const { c, aug, ch } = await august('accrual');
      await answer(c, aug, { keys: [ch.key], answer: 'included_later', later: SEP });
      const rev = await ch.reverse();
      expect((await changesOf(c)).find((x) => x.key === rev)).toMatchObject({
        needsAnswer: true,
        open: '-125.0000',
      });
      expect(
        await codeOf(answer(c, aug, { keys: [rev], answer: 'included_later', later: SEP })),
      ).toBe('OK');
      const sep = await prepare(c, SEP);
      expect(sep.includedChanges.reduce((t, x) => t.plus(x.gst), new Decimal(0)).isZero()).toBe(
        true,
      );
      expect(d(sep.labels['1A']).isZero()).toBe(true);
    },
    T,
  );

  it(
    'SS-PLAT-569 August revised with the change, then reversed: the reversal is open',
    async () => {
      const { c, aug, ch } = await august('accrual');
      const id = await statement(c, aug, 'revision', (await prepare(c, AUG)).labels);
      await answer(c, aug, { keys: [ch.key], answer: 'revised', statementId: id });
      const rev = await ch.reverse();
      expect((await changesOf(c)).find((x) => x.key === rev)).toMatchObject({
        needsAnswer: true,
        open: '-125.0000',
      });
      expect(await codes(c, AUG)).not.toContain('STATEMENT_LABELS_DIFFER');
      expect(await warning(c, SEP, 'LODGED_PERIOD_CHANGED')).toContain('over-paid by $125.00');
    },
    T,
  );

  it(
    'SS-PLAT-569 a bill included in September, then reversed in August: the credit no longer exists, GST under-paid',
    async () => {
      const { c, aug, ch } = await august('accrual', false);
      await answer(c, aug, { keys: [ch.key], answer: 'included_later', later: SEP });
      await lodge(c, SEP, '2026-10-21');
      const rev = await ch.reverse();
      expect((await changesOf(c)).find((x) => x.key === rev)).toMatchObject({
        needsAnswer: true,
        gst: '250.0000',
        open: '250.0000',
      });
      expect(await warning(c, OCT, 'LODGED_PERIOD_CHANGED')).toContain('under-paid by $250.00');
    },
    T,
  );

  it(
    'SS-PLAT-569 cash: a receipt allocation included in September, then unapplied in August: open',
    async () => {
      const { c, aug, ch } = await august('cash');
      await answer(c, aug, { keys: [ch.key], answer: 'included_later', later: SEP });
      await lodge(c, SEP, '2026-10-21');
      const rev = await ch.reverse();
      const r = (await changesOf(c)).find((x) => x.key === rev);
      expect(r).toMatchObject({ needsAnswer: true, open: '-125.0000' });
      // m3: a cash change names its document.
      expect(r?.documentNo).toMatch(/^C\d+-/);
    },
    T,
  );

  it(
    'SS-PLAT-568 a change and its reversal, neither dealt with, cancel together and need no answer',
    async () => {
      const { c, aug, ch } = await august('accrual');
      const rev = await ch.reverse();
      const all = await changesOf(c);
      expect(all.map((x) => [x.needsAnswer, x.open])).toEqual([
        [false, '0.0000'],
        [false, '0.0000'],
      ]);
      expect(
        await codeOf(answer(c, aug, { keys: [rev], answer: 'included_later', later: SEP })),
      ).toBe('NOTHING_TO_ANSWER');
    },
    T,
  );
});

describe('SS-PLAT-570 B2: the label check and the list count a change once [T-0465]', () => {
  it(
    'SS-PLAT-570 labels entered as lodged, then a change: one item (the list); included in September: nothing open; a label correction as well: over-corrected',
    async () => {
      const { c, aug, ch } = await august('accrual', true, { G1: '0', '1A': '0', '1B': '0' });
      expect(await codes(c, AUG)).not.toContain('STATEMENT_LABELS_DIFFER');
      expect((await changesOf(c)).map((x) => x.open)).toEqual(['125.0000']);
      await answer(c, aug, { keys: [ch.key], answer: 'included_later', later: SEP });
      const sep = await lodge(c, SEP, '2026-10-21');
      expect(await codes(c, AUG)).not.toContain('STATEMENT_LABELS_DIFFER');
      expect((await prepare(c, AUG)).lodgedPeriod?.openGst).toBe('0.0000');
      expect(await codes(c, OCT)).not.toContain('LODGED_PERIOD_CHANGED');
      // The same 125.00 also taken as a label correction in September: corrected twice.
      await statement(
        c,
        sep,
        'entered',
        { G1: '2750', '1A': '250', '1B': '0' },
        { corrections: [{ kind: 'labels', sourceLodgementId: aug, amount: '125.00' }] },
      );
      expect(await warning(c, AUG, 'STATEMENT_LABELS_DIFFER')).toContain(
        'this BAS over-paid GST by $125.00',
      );
    },
    T,
  );

  it(
    'SS-PLAT-570 included in September, then August revised to today: the revision is 125.00 too high, said once',
    async () => {
      const { c, aug, ch } = await august('accrual');
      await answer(c, aug, { keys: [ch.key], answer: 'included_later', later: SEP });
      await lodge(c, SEP, '2026-10-21');
      await statement(c, aug, 'revision', (await prepare(c, AUG)).labels);
      const w = (await prepare(c, AUG)).lodgedBasWarnings.filter(
        (x) => x.code === 'STATEMENT_LABELS_DIFFER' || x.code === 'LODGED_PERIOD_CHANGED',
      );
      expect(w.map((x) => x.code)).toEqual(['STATEMENT_LABELS_DIFFER']);
      expect(w[0]?.message).toContain('this BAS over-paid GST by $125.00');
      expect((await changesOf(c)).map((x) => x.open)).toEqual(['0.0000']);
    },
    T,
  );
});

describe('SS-PLAT-569 answers: M1 to M3 [T-0465]', () => {
  it(
    'SS-PLAT-569 M1 the BAS as lodged already included the change: answered as_lodged, nothing open',
    async () => {
      const { c, aug, ch } = await august('accrual');
      const id = await statement(c, aug, 'entered', { G1: '1375', '1A': '125', '1B': '0' });
      // Before the answer: the label check names the answer that settles both.
      expect(await warning(c, AUG, 'STATEMENT_LABELS_DIFFER')).toContain(
        'already in the BAS as lodged',
      );
      expect(
        await codeOf(answer(c, aug, { keys: [ch.key], answer: 'as_lodged', statementId: id })),
      ).toBe('OK');
      const p = await prepare(c, AUG);
      expect(p.lodgedBasWarnings.map((w) => w.code)).not.toContain('STATEMENT_LABELS_DIFFER');
      expect(p.lodgedPeriod?.openGst).toBe('0.0000');
      expect(p.lodgedPeriod?.changes[0]?.answer?.answer).toBe('as_lodged');
      expect(await codes(c, SEP)).not.toContain('LODGED_PERIOD_CHANGED');
      // as_lodged names an entered statement; revised a revision.
      expect(
        await codeOf(answer(c, aug, { keys: [ch.key], answer: 'revised', statementId: id })),
      ).toBe('REVISION_REQUIRED');
    },
    T,
  );

  it(
    'SS-PLAT-569 M2 included later accepts a BAS period only; the page offers the periods',
    async () => {
      const { c, aug, ch } = await august('accrual');
      expect(
        await codeOf(
          answer(c, aug, {
            keys: [ch.key],
            answer: 'included_later',
            later: ['2026-09-05', '2026-09-20'],
          }),
        ),
      ).toBe('NOT_A_BAS_PERIOD');
      expect(
        await codeOf(
          answer(c, aug, {
            keys: [ch.key],
            answer: 'included_later',
            later: ['2026-09-01', '2026-10-31'],
          }),
        ),
      ).toBe('NOT_A_BAS_PERIOD');
      const lp = (await prepare(c, AUG)).lodgedPeriod?.laterPeriods ?? [];
      expect(lp.slice(0, 3)).toEqual([
        { from: SEP[0], to: SEP[1] },
        { from: OCT[0], to: OCT[1] },
        { from: NOV[0], to: NOV[1] },
      ]);
      await lodge(c, SEP, '2026-10-21');
      expect(((await prepare(c, AUG)).lodgedPeriod?.laterPeriods ?? [])[0]).toEqual({
        from: OCT[0],
        to: OCT[1],
      });
    },
    T,
  );

  it(
    'SS-PLAT-569 M3 revised needs 1A and 1B in the revision; a revision without the change is said once, by the label check',
    async () => {
      const { c, aug, ch } = await august('accrual');
      const bare = await statement(c, aug, 'revision', { G1: '0' });
      expect(
        await codeOf(answer(c, aug, { keys: [ch.key], answer: 'revised', statementId: bare })),
      ).toBe('LABELS_REQUIRED');
      const nil = await statement(c, aug, 'revision', { G1: '0', '1A': '0', '1B': '0' });
      expect(
        await codeOf(answer(c, aug, { keys: [ch.key], answer: 'revised', statementId: nil })),
      ).toBe('OK');
      const p = await prepare(c, AUG);
      expect(p.lodgedPeriod?.openGst).toBe('0.0000');
      expect(
        p.lodgedBasWarnings.find((w) => w.code === 'STATEMENT_LABELS_DIFFER')?.message,
      ).toContain('this BAS under-paid GST by $125.00');
    },
    T,
  );
});

describe('SS-PLAT-568 the page says it once (M5, m2, m4, amounts) [T-0465]', () => {
  it(
    'SS-PLAT-568 M5 and m4: the open figure only, the full sum in the reconciliation; no second warning on the lodged page',
    async () => {
      const { c, aug, ch } = await august('accrual');
      const open = await prepare(c, AUG);
      expect(open.lodgedPeriod).toMatchObject({ openGst: '125.0000', gstChange: '125.0000' });
      expect(open.lodgedBasWarnings.map((w) => w.code)).not.toContain('LODGED_PERIOD_CHANGED');
      await answer(c, aug, { keys: [ch.key], answer: 'included_later', later: SEP });
      const after = await prepare(c, AUG);
      expect(after.lodgedPeriod).toMatchObject({ openGst: '0.0000', gstChange: '125.0000' });
      expect(after.gstReconciliation.changesSinceLodgement).toBe('125.0000');
    },
    T,
  );

  it(
    'SS-PLAT-568 amounts with thousands separators; a late bill may be a credit error',
    async () => {
      const c = await companies.company('accrual');
      await lodge(c, AUG, '2026-09-21');
      for (let i = 0; i < 4; i++) await golden(c, 'GP-008', '2026-08-12');
      const w = await warning(c, SEP, 'LODGED_PERIOD_CHANGED');
      expect(w).toContain('over-paid by $1,000.00');
      expect(w).toContain('may be a credit error');
      expect(w).not.toContain('(a credit error)');
    },
    T,
  );

  it(
    'SS-PLAT-568 cash: a part-paid sale settled after the record is listed with its document number',
    async () => {
      const c = await companies.company('cash');
      const inv = await golden(c, 'GP-001', '2026-07-10');
      await lodge(c, AUG, '2026-09-21');
      await settle(c, inv, true, '2026-08-15');
      const [x] = await changesOf(c);
      expect(x?.kind).toBe('allocation');
      expect(x?.documentNo).toMatch(/^C\d+-/);
    },
    T,
  );
});
