/**
 * SS-PLAT-568, SS-PLAT-569 — T-0465 (RQ-0268, ADR-0140 A12, DL-1798..DL-1800): changes to a lodged
 * BAS period after lodgement. Real PostgreSQL as lf_app; every journal through the posting engine
 * from the Approved golden tables (GP-001 invoice, GP-029 credit note) or the single-supply flows
 * (GP-040a contract, GP-057 variation).
 *
 * - SS-PLAT-568: a lodged period's page shows what was lodged (the record's labels, never today's
 *   preparation) and lists every change since, identified by what the record included (not by a
 *   time): an entry dated in the period and posted later (T-0457 review 1 M1, the August example),
 *   an allocation reversal dated in the period on the cash basis (T-0510 review 1 M2, the October
 *   example), and postings that began before the recording and committed after it (two sessions).
 *   A change with no effect is not a change; a change and its own reversal are listed together and
 *   need no answer. Decreases the adjustment-note rules carry are not listed again. Each later BAS
 *   not yet lodged warns once per lodged period, under-paid as visibly as over-paid.
 * - SS-PLAT-569: a person answers each change: included in a named later BAS (added there, listed,
 *   explained in the GST reconciliation and stored once in that BAS's record; changeable until it
 *   is recorded, final after; open again if that BAS's entered figures leave it out) or the earlier
 *   BAS revised (a revision recorded after the change; one step offered when the revision equals
 *   today's figures, never by itself). A change after a revision is a new change.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  allocate,
  entrySeriesFor,
  post,
  reverse,
  reverseAllocation,
  SOURCE_TYPES,
  subledgerEntriesOf,
} from '@ledgerforce/ledger';
import {
  AU_SERVICES_BINDINGS,
  approvedTables,
  parsePostings,
  toCommand,
  type GoldenJournal,
} from '@ledgerforce/ledger/golden';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { basLabels, setTaxSettings, taxCodeIdOn, type GstBasis } from '@ledgerforce/tax';
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { answerLodgedPeriodChanges, LodgedChangeError } from './bas-lodged-changes.ts';
import { recordLodgedBas } from './bas-lodged-snapshot.ts';
import { recordLodgedBasStatement } from './bas-lodged-statement.ts';
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { recordSingleSupplyVariation } from './single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

const FILE = resolve(import.meta.dirname, '../../../../Docs/accounting/postings.md');
const tables = approvedTables(parsePostings(readFileSync(FILE, 'utf8')));
const table = (id: string): GoldenJournal => {
  const t = tables.find((x) => `${x.entryId}${x.label}` === id);
  if (!t) throw new Error(`golden ${id} not Approved`);
  return t;
};

type Period = readonly [string, string];
const M = (m: string, e: string): Period => [`2026-${m}-01`, `2026-${m}-${e}`];
const AUG = M('08', '31');
const SEP = M('09', '30');
const OCT = M('10', '31');
const NOV = M('11', '30');
const T = 400_000;

interface Co {
  f: LedgerFixture;
  acme: string;
  owner: string;
  basis: GstBasis;
  seq: number;
}
const all: Co[] = [];
let tdb: LedgerFixture['tdb'] | undefined;
let n = 10;
afterAll(async () => {
  for (const c of all.reverse()) await c.f.close();
});

async function company(basis: GstBasis): Promise<Co> {
  const f = await createLedgerFixture(
    `01900000-0000-7000-8000-0000000465${String(n++)}`,
    tdb ? { tdb } : {},
  );
  tdb ??= f.tdb;
  const profiles = await seedBillingCompany(f);
  const [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  const owner = await f.addUser('owner');
  await f.inTenant(async (trx) => {
    const series = [...new Set(Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)))];
    for (const [i, code] of series.entries()) {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: f.companyId, code, prefix: `C${String(i)}-` })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: basis,
      basFrequency: 'monthly',
    });
  });
  const c: Co = { f, acme, owner, basis, seq: 0 };
  all.push(c);
  return c;
}

/** A golden journal posted through the engine on `date` (in `trx` when given). */
async function golden(c: Co, id: string, date: string, trx0?: Parameters<typeof post>[0]) {
  const t = table(id);
  const run = async (trx: Parameters<typeof post>[0]) => {
    const command = toCommand(t, {
      companyId: c.f.companyId,
      entryDate: date,
      idempotencyKey: randomUUID(),
      account: (binding) => {
        const b = AU_SERVICES_BINDINGS[binding];
        if (!b) throw new Error(`${id}: unresolved ${binding}`);
        return 'role' in b ? { role: b.role } : { id: c.f.acct[b.code] ?? `missing ${b.code}` };
      },
      party: () => c.acme,
    });
    const lines = [];
    for (const [i, l] of command.lines.entries()) {
      const g = t.lines[i];
      const taxCodeId = g?.taxCode
        ? await taxCodeIdOn(trx, c.f.companyId, g.taxCode, date)
        : undefined;
      if (g?.taxCode && !taxCodeId) throw new Error(`${id}: tax code ${g.taxCode} not seeded`);
      lines.push({
        ...l,
        ...(taxCodeId ? { taxCodeId } : {}),
        ...(g?.taxAmount ? { taxAmount: g.taxAmount } : {}),
      });
    }
    return (await post(trx, { ...command, lines })).entryId;
  };
  return trx0 ? run(trx0) : c.f.inTenant(run);
}

/** A GP-006 refund of `amount` allocated to the credit note `doc` on `date`. */
async function refund(c: Co, doc: string, amount: string, date: string) {
  return c.f.inTenant(async (trx) => {
    const e = await post(trx, {
      companyId: c.f.companyId,
      idempotencyKey: randomUUID(),
      entryDate: date,
      sourceType: 'ar_refund',
      lines: [
        { account: { role: 'AR_CONTROL' }, debit: amount, partyId: c.acme },
        { account: { id: c.f.acct['1010'] ?? '' }, credit: amount },
      ],
    });
    const [from] = await subledgerEntriesOf(trx, e.entryId);
    const [to] = await subledgerEntriesOf(trx, doc);
    return (
      await allocate(trx, {
        companyId: c.f.companyId,
        idempotencyKey: randomUUID(),
        fromEntryId: from?.id ?? '',
        toEntryId: to?.id ?? '',
        amount,
        allocationDate: date,
      })
    ).allocationId;
  });
}

const unapply = (c: Co, allocationId: string, date: string, trx0?: Parameters<typeof post>[0]) => {
  const run = (trx: Parameters<typeof post>[0]) =>
    reverseAllocation(trx, {
      companyId: c.f.companyId,
      idempotencyKey: randomUUID(),
      allocationId,
      allocationDate: date,
    });
  return trx0 ? run(trx0) : c.f.inTenant(run);
};

const reverseEntry = (c: Co, entryId: string, date: string) =>
  c.f.inTenant((trx) =>
    reverse(trx, {
      companyId: c.f.companyId,
      entryId,
      idempotencyKey: randomUUID(),
      entryDate: date,
    }),
  );

/** A single-supply contract (July) varied down on `date` to `variedNet` (GP-057). */
async function variation(c: Co, date: string, variedNet: string) {
  const k = ++c.seq;
  const ct = await c.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: c.f.companyId,
      partyId: c.acme,
      reference: `LP-${String(k)}`,
      contractDate: '2026-07-01',
      knownNet: '10000.00',
      confirmedBy: c.owner,
      idempotencyKey: `lp-contract-${String(k)}`,
    }),
  );
  await c.f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: c.f.companyId,
      contractId: ct.contractId,
      receiptDate: '2026-07-01',
      gross: '3300.00',
      depositTo: { accountId: c.f.acct['1010'] ?? '' },
      idempotencyKey: `lp-${String(k)}-r`,
    }),
  );
  return c.f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: c.f.companyId,
      contractId: ct.contractId,
      variationDate: date,
      variedNet,
      reason: 'Scope reduced at the customer request',
      idempotencyKey: `lp-vary-${String(k)}`,
      createdBy: c.owner,
    }),
  );
}

const prepare = (c: Co, [from, to]: Period) =>
  c.f.inTenant((trx) => prepareSingleSupplyBas(trx, { companyId: c.f.companyId, from, to }));
const lodge = async (c: Co, [from, to]: Period, lodgedOn: string) =>
  (
    await c.f.inTenant((trx) =>
      recordLodgedBas(trx, { companyId: c.f.companyId, from, to, lodgedOn, recordedBy: c.owner }),
    )
  ).lodgement.lodgementId;
const answer = (
  c: Co,
  lodgementId: string,
  a: {
    keys: readonly string[];
    answer: 'included_later' | 'revised';
    later?: Period;
    statementId?: string;
    reason?: string;
  },
) =>
  c.f.inTenant((trx) =>
    answerLodgedPeriodChanges(trx, {
      companyId: c.f.companyId,
      lodgementId,
      keys: a.keys,
      answer: a.answer,
      ...(a.later ? { laterFrom: a.later[0], laterTo: a.later[1] } : {}),
      ...(a.statementId ? { statementId: a.statementId } : {}),
      reason: a.reason ?? 'Agreed with the BAS agent',
      answeredBy: c.owner,
    }),
  );
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'OK';
  } catch (e) {
    if (e instanceof LodgedChangeError) return e.code;
    throw e;
  }
};
const d = (v: string | undefined) => new Decimal(v ?? '0');
const warnings = async (c: Co, p: Period, code = 'LODGED_PERIOD_CHANGED') =>
  (await prepare(c, p)).lodgedBasWarnings.filter((w) => w.code === code);
/** The label effect of one entry on a period, from the label query itself. */
const effect = (c: Co, entryId: string, [from, to]: Period) =>
  c.f.inTenant((trx) =>
    basLabels(trx, { companyId: c.f.companyId, basis: c.basis, from, to, entryIds: [entryId] }),
  );

/** T-0457 review 1 M1: August lodged with nothing; a decrease of 750.00 + GST 75.00 posted later. */
async function augustExample() {
  const c = await company('accrual');
  const aug = await lodge(c, AUG, '2026-09-21');
  const v = await variation(c, '2026-08-20', '9250.00');
  return { c, aug, v };
}

/** T-0510 review 1 M2 (probe 3): October cash; the refund's allocation reversed after lodging. */
async function octoberExample() {
  const c = await company('cash');
  const cn = await golden(c, 'GP-029', '2026-10-06');
  const a = await refund(c, cn, '220.00', '2026-10-18');
  const oct = await lodge(c, OCT, '2026-11-21');
  await unapply(c, a, '2026-10-27');
  return { c, cn, a, oct };
}

describe('SS-PLAT-568: a lodged period shows what was lodged and lists the changes since [T-0465]', () => {
  it(
    'August (accruals): the record keeps 0.00; the 75.00 decrease posted later is listed; GST over-paid',
    async () => {
      const { c } = await augustExample();
      const p = await prepare(c, AUG);
      const lp = p.lodgedPeriod;
      expect(lp?.labelsFrom).toBe('snapshot');
      expect(lp?.identifiedBy).toBe('inputs');
      // What was lodged, never today's preparation.
      expect(d(lp?.labels?.['1B']).isZero()).toBe(true);
      expect(d(lp?.labels?.['G18']).isZero()).toBe(true);
      // Today's figures differ by the change.
      expect(d(p.labels['1B']).equals(75)).toBe(true);
      expect(d(p.labels.G18).equals(825)).toBe(true);
      expect(lp?.changes).toHaveLength(1);
      const ch = lp?.changes[0];
      expect(ch?.kind).toBe('entry');
      expect(ch?.date).toBe('2026-08-20');
      expect(ch?.needsAnswer).toBe(true);
      expect(d(ch?.gst).equals(-75)).toBe(true);
      expect(d(lp?.gstChange).equals(-75)).toBe(true);
      // The earlier period's reconciliation explains the difference (point 5).
      expect(d(p.gstReconciliation.changesSinceLodgement).equals(-75)).toBe(true);
      // September (not yet lodged) warns once, with the amount and the direction.
      const w = await warnings(c, SEP);
      expect(w).toHaveLength(1);
      expect(w[0]?.from).toBe(AUG[0]);
      expect(w[0]?.message).toContain('$75.00');
      expect(w[0]?.message).toMatch(/over-paid/);
      expect(w[0]?.message).toContain(
        'ask your registered tax or BAS agent whether this BAS can carry it or the earlier one must be revised',
      );
      // Not added to September by itself.
      expect(d((await prepare(c, SEP)).labels['1B']).isZero()).toBe(true);
    },
    T,
  );

  it(
    'October (cash): the reversed refund allocation of 27 Oct is listed; GST under-paid 20.00, as visible',
    async () => {
      const { c, cn } = await octoberExample();
      const p = await prepare(c, OCT);
      const lp = p.lodgedPeriod;
      // The record holds what was lodged (1A −20.00 presented), not today's figures.
      expect(lp?.labels).not.toEqual(p.labels);
      expect(lp?.changes).toHaveLength(1);
      expect(lp?.changes[0]?.kind).toBe('allocation');
      expect(lp?.changes[0]?.documentEntryId).toBe(cn);
      expect(lp?.changes[0]?.date).toBe('2026-10-27');
      expect(d(lp?.changes[0]?.gst).equals(20)).toBe(true);
      expect(d(p.gstReconciliation.changesSinceLodgement).equals(20)).toBe(true);
      const w = await warnings(c, NOV);
      expect(w).toHaveLength(1);
      expect(w[0]?.message).toContain('$20.00');
      expect(w[0]?.message).toMatch(/under-paid/);
      expect(w[0]?.message).toContain('ask your registered tax or BAS agent');
    },
    T,
  );

  it(
    'two sessions: an entry and an allocation reversal that began before the recording and committed after it are listed',
    async () => {
      // Each writer opens its transaction (now() fixed) before the lodgement is recorded, and
      // commits after it: by time it would look earlier than the record.
      const acc = await company('accrual');
      const cash = await company('cash');
      const cn = await golden(cash, 'GP-029', '2026-10-06');
      const a = await refund(cash, cn, '220.00', '2026-10-18');
      let goA!: () => void;
      let goB!: () => void;
      const gateA = new Promise<void>((ok) => (goA = ok));
      const gateB = new Promise<void>((ok) => (goB = ok));
      let started = 0;
      let bothStarted!: () => void;
      const starts = new Promise<void>((ok) => (bothStarted = ok));
      const tick = () => {
        if (++started === 2) bothStarted();
      };
      const writerEntry = acc.f.inTenant(async (trx) => {
        await sql`SELECT now()`.execute(trx);
        tick();
        await gateA;
        return golden(acc, 'GP-001', '2026-08-10', trx);
      });
      const writerAlloc = cash.f.inTenant(async (trx) => {
        await sql`SELECT now()`.execute(trx);
        tick();
        await gateB;
        await unapply(cash, a, '2026-10-27', trx);
      });
      await starts;
      await lodge(acc, AUG, '2026-09-21');
      await lodge(cash, OCT, '2026-11-21');
      goA();
      goB();
      const inv = await writerEntry;
      await writerAlloc;
      const pa = await prepare(acc, AUG);
      expect(pa.lodgedPeriod?.changes.map((x) => x.key)).toEqual([`entry:${inv}`]);
      const e = await effect(acc, inv, AUG);
      expect(d(pa.lodgedPeriod?.changes[0]?.gst).equals(d(e['1A']).minus(e['1B']))).toBe(true);
      const pc = await prepare(cash, OCT);
      expect(pc.lodgedPeriod?.changes).toHaveLength(1);
      expect(pc.lodgedPeriod?.changes[0]?.kind).toBe('allocation');
    },
    T,
  );

  it(
    'a change and its own reversal are listed together and need no answer; a change without effect is not listed',
    async () => {
      const c = await company('accrual');
      const aug = await lodge(c, AUG, '2026-09-21');
      const inv = await golden(c, 'GP-001', '2026-08-10');
      await reverseEntry(c, inv, '2026-08-11');
      // A transfer between two expense accounts dated in August: no tax code, no label moves.
      await c.f.inTenant(async (trx) => {
        const [x, y] = (
          await sql<{ id: string }>`
            SELECT id::text FROM app.account
             WHERE company_id = ${c.f.companyId}::uuid AND type = 'expense' AND NOT is_control
             ORDER BY code LIMIT 2`.execute(trx)
        ).rows;
        await post(trx, {
          companyId: c.f.companyId,
          idempotencyKey: randomUUID(),
          entryDate: '2026-08-12',
          sourceType: 'manual_journal',
          lines: [
            { account: { id: x?.id ?? '' }, debit: '10.00' },
            { account: { id: y?.id ?? '' }, credit: '10.00' },
          ],
        });
      });
      const lp = (await prepare(c, AUG)).lodgedPeriod;
      expect(lp?.changes).toHaveLength(2);
      expect(lp?.changes.every((x) => !x.needsAnswer)).toBe(true);
      expect(new Set(lp?.changes.map((x) => x.group)).size).toBe(1);
      expect(d(lp?.gstChange).isZero()).toBe(true);
      expect(await warnings(c, SEP)).toHaveLength(0);
      expect(await codeOf(answer(c, aug, { keys: [`entry:${inv}`], answer: 'revised' }))).toBe(
        'NOTHING_TO_ANSWER',
      );
    },
    T,
  );

  it(
    'a decrease over $75 posted later is carried by the adjustment-note rules and not listed again',
    async () => {
      const c = await company('accrual');
      await lodge(c, AUG, '2026-09-21');
      await variation(c, '2026-08-20', '9249.90'); // GST 75.01: an adjustment-note decrease
      expect((await prepare(c, AUG)).lodgedPeriod?.changes).toHaveLength(0);
      expect(await warnings(c, SEP)).toHaveLength(0);
    },
    T,
  );

  it(
    'a lodgement recorded before LedgerForce stored what it included falls back to the time, listing too much, and says so',
    async () => {
      const { c, aug } = await augustExample();
      // Test database only: remove the stored inputs, as for a lodgement recorded before migration `ar_bas_lodged_period_changes`.
      const k = await c.f.admin.connect();
      try {
        await k.query('BEGIN');
        await k.query('SET LOCAL session_replication_role = replica');
        await k.query('DELETE FROM app.bas_lodgement_input WHERE lodgement_id = $1::uuid', [aug]);
        await k.query('DELETE FROM app.bas_lodgement_input_set WHERE lodgement_id = $1::uuid', [
          aug,
        ]);
        await k.query('COMMIT');
      } finally {
        k.release();
      }
      const lp = (await prepare(c, AUG)).lodgedPeriod;
      expect(lp?.identifiedBy).toBe('time');
      expect(lp?.changes.length).toBeGreaterThanOrEqual(1);
      expect((await warnings(c, SEP))[0]?.message).toMatch(/may list too much/);
    },
    T,
  );
});

describe('SS-PLAT-569: each change is answered once: included in a later BAS, or the BAS revised [T-0465]', () => {
  it(
    'included in September: added there, listed, explained, stored once; changeable until September is recorded',
    async () => {
      const { c, aug, v } = await augustExample();
      const key = (await prepare(c, AUG)).lodgedPeriod?.changes[0]?.key ?? '';
      expect(key).toBe(`entry:${v.entryId ?? ''}`);
      await answer(c, aug, { keys: [key], answer: 'included_later', later: SEP });
      const sep = await prepare(c, SEP);
      expect(sep.includedChanges.map((x) => x.key)).toEqual([key]);
      expect(d(sep.labels['1B']).equals(75)).toBe(true);
      expect(d(sep.labels.G18).equals(825)).toBe(true);
      expect(d(sep.gstReconciliation.includedChangesTax).equals(-75)).toBe(true);
      expect(d(sep.gstReconciliation.unexplained).isZero()).toBe(true);
      expect(await warnings(c, SEP)).toHaveLength(0);
      const lp = (await prepare(c, AUG)).lodgedPeriod;
      expect(lp?.changes[0]?.answer?.answer).toBe('included_later');
      expect(lp?.changes[0]?.needsAnswer).toBe(false);
      // Changeable to October while September is not recorded.
      await answer(c, aug, { keys: [key], answer: 'included_later', later: OCT });
      expect((await prepare(c, SEP)).includedChanges).toHaveLength(0);
      expect((await prepare(c, OCT)).includedChanges.map((x) => x.key)).toEqual([key]);
      await answer(c, aug, { keys: [key], answer: 'included_later', later: SEP });
      await lodge(c, SEP, '2026-10-21');
      // Stored in September's record once: September keeps it, October does not repeat it.
      expect((await prepare(c, SEP)).includedChanges.map((x) => x.key)).toEqual([key]);
      expect((await prepare(c, OCT)).includedChanges).toHaveLength(0);
      expect(await warnings(c, OCT)).toHaveLength(0);
      // Final once September is recorded.
      expect(
        await codeOf(answer(c, aug, { keys: [key], answer: 'included_later', later: OCT })),
      ).toBe('ANSWER_FINAL');
      // Only a later period not yet lodged can be named.
      expect(
        await codeOf(answer(c, aug, { keys: [key], answer: 'included_later', later: AUG })),
      ).toBe('ANSWER_FINAL');
    },
    T,
  );

  it(
    'September entered as lodged without the change: still not dealt with; warns and can be answered again',
    async () => {
      const { c, aug } = await augustExample();
      const key = (await prepare(c, AUG)).lodgedPeriod?.changes[0]?.key ?? '';
      await answer(c, aug, { keys: [key], answer: 'included_later', later: SEP });
      const sep = await lodge(c, SEP, '2026-10-21');
      await c.f.inTenant((trx) =>
        recordLodgedBasStatement(trx, {
          companyId: c.f.companyId,
          lodgementId: sep,
          kind: 'entered',
          claimed: [],
          checked: [],
          includedChanges: [],
          labels: { G1: '0.00', '1A': '0.00', '1B': '0.00' },
          reason: 'The BAS as lodged left the August change out',
          recordedBy: c.owner,
        }),
      );
      const w = await warnings(c, OCT);
      expect(w).toHaveLength(1);
      expect(w[0]?.message).toMatch(/left it out/);
      expect((await prepare(c, AUG)).lodgedPeriod?.changes[0]?.needsAnswer).toBe(true);
      await answer(c, aug, { keys: [key], answer: 'included_later', later: OCT });
      expect((await prepare(c, OCT)).includedChanges.map((x) => x.key)).toEqual([key]);
      expect(await warnings(c, OCT)).toHaveLength(0);
    },
    T,
  );

  it(
    'revised: only with a revision recorded after the change; one step offered when it equals today, never by itself',
    async () => {
      const { c, aug } = await augustExample();
      const key = (await prepare(c, AUG)).lodgedPeriod?.changes[0]?.key ?? '';
      expect(await codeOf(answer(c, aug, { keys: [key], answer: 'revised' }))).toBe(
        'REVISION_REQUIRED',
      );
      const today = (await prepare(c, AUG)).labels;
      const rev = await c.f.inTenant((trx) =>
        recordLodgedBasStatement(trx, {
          companyId: c.f.companyId,
          lodgementId: aug,
          kind: 'revision',
          claimed: [],
          checked: [],
          // As entered on the form: dollars and cents.
          labels: Object.fromEntries(
            Object.entries(today).map(([l, v]) => [
              l,
              Money.of(v, 'AUD').toNumericString().slice(0, -2),
            ]),
          ),
          revisedOn: '2026-12-01',
          lodgedWithAto: true,
          reason: 'Revised with the ATO for the August decrease',
          recordedBy: c.owner,
        }),
      );
      const lp = (await prepare(c, AUG)).lodgedPeriod;
      expect(lp?.labelsFrom).toBe('statement');
      expect(lp?.revisedMatchesToday?.statementId).toBe(rev.statementId);
      // Offered, not answered.
      expect(lp?.changes[0]?.needsAnswer).toBe(true);
      expect(await warnings(c, SEP)).toHaveLength(1);
      await answer(c, aug, { keys: [key], answer: 'revised', statementId: rev.statementId ?? '' });
      expect(await warnings(c, SEP)).toHaveLength(0);
      // A change after the revision is a new change; the revision does not answer it.
      const inv = await golden(c, 'GP-001', '2026-08-25');
      const after = (await prepare(c, AUG)).lodgedPeriod;
      expect(after?.changes.find((x) => x.key === `entry:${inv}`)?.needsAnswer).toBe(true);
      expect(
        await codeOf(
          answer(c, aug, {
            keys: [`entry:${inv}`],
            answer: 'revised',
            statementId: rev.statementId ?? '',
          }),
        ),
      ).toBe('REVISION_BEFORE_CHANGE');
      expect(await warnings(c, SEP)).toHaveLength(1);
    },
    T,
  );

  it(
    'cash: an included change is explained in the later period and the difference in the earlier one',
    async () => {
      const { c, oct } = await octoberExample();
      const key = (await prepare(c, OCT)).lodgedPeriod?.changes[0]?.key ?? '';
      await answer(c, oct, { keys: [key], answer: 'included_later', later: NOV });
      const nov = await prepare(c, NOV);
      expect(d(nov.gstReconciliation.includedChangesTax).equals(20)).toBe(true);
      expect(d(nov.gstReconciliation.unexplained).isZero()).toBe(true);
      expect(d((await prepare(c, OCT)).gstReconciliation.changesSinceLodgement).equals(20)).toBe(
        true,
      );
    },
    T,
  );
});

describe('SS-PLAT-570: the included changes keep one count and survive a statement [T-0465, T-0464 re-review 3 conditions]', () => {
  const enter = (
    c: Co,
    lodgementId: string,
    x: {
      labels?: Record<string, string>;
      includedChanges?: readonly { sourceLodgementId: string; key: string }[];
    },
  ) =>
    c.f.inTenant((trx) =>
      recordLodgedBasStatement(trx, {
        companyId: c.f.companyId,
        lodgementId,
        kind: 'entered',
        claimed: [],
        checked: [],
        ...(x.labels ? { labels: x.labels } : {}),
        ...(x.includedChanges ? { includedChanges: x.includedChanges } : {}),
        reason: 'September as lodged',
        recordedBy: c.owner,
      }),
    );
  const refused = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'OK';
    } catch (e) {
      return (e as { code?: string }).code ?? String(e);
    }
  };

  it(
    '(a) and (b): September entered with 1B 75 counts the included change in its 1A less 1B check, and a statement that does not send the change keeps it',
    async () => {
      const { c, aug } = await augustExample();
      const key = (await prepare(c, AUG)).lodgedPeriod?.changes[0]?.key ?? '';
      await answer(c, aug, { keys: [key], answer: 'included_later', later: SEP });
      const sep = await lodge(c, SEP, '2026-10-21');
      // (a): no amount is stored for the item; the check reads its effect from the ledger.
      await enter(c, sep, { labels: { G1: '0', '1A': '0', '1B': '75' } });
      expect(await warnings(c, SEP, 'STATEMENT_LABELS_DIFFER')).toHaveLength(0);
      // (b): the entered statement did not send `includedChanges`: the change is kept.
      expect((await prepare(c, SEP)).includedChanges.map((x) => x.key)).toEqual([key]);
      expect((await prepare(c, AUG)).lodgedPeriod?.changes[0]?.needsAnswer).toBe(false);
      expect(await warnings(c, OCT)).toHaveLength(0);
      // Entered without the change in its labels: the check warns (1B entered 0).
      await enter(c, sep, { labels: { G1: '0', '1A': '0', '1B': '0' } });
      expect(await warnings(c, SEP, 'STATEMENT_LABELS_DIFFER')).toHaveLength(1);
    },
    T,
  );

  it(
    'the one count rule: a change included by two lodged records is dealt with twice and warns; a key that is not a change is refused',
    async () => {
      const { c, aug } = await augustExample();
      const key = (await prepare(c, AUG)).lodgedPeriod?.changes[0]?.key ?? '';
      await answer(c, aug, { keys: [key], answer: 'included_later', later: SEP });
      await lodge(c, SEP, '2026-10-21');
      const oct = await lodge(c, OCT, '2026-11-21');
      // October may not include it as well: a change is included once.
      expect(
        await refused(enter(c, oct, { includedChanges: [{ sourceLodgementId: aug, key }] })),
      ).toBe('INVALID_STATEMENT');
      expect(
        await refused(
          enter(c, oct, {
            includedChanges: [{ sourceLodgementId: aug, key: `entry:${randomUUID()}` }],
          }),
        ),
      ).toBe('NOT_A_CANDIDATE');
      // Twice by the records: September's lodgement record stored it, and a second record
      // (October's, written directly) includes it too: the count is two and every BAS not yet
      // lodged is told.
      const k = await c.f.admin.connect();
      try {
        // Test database only, as superuser: a second record that includes the change, as a
        // lodgement recorded on paper elsewhere would.
        await k.query('BEGIN');
        await k.query('SET LOCAL session_replication_role = replica');
        await k.query(
          `INSERT INTO app.bas_lodgement_input (tenant_id, company_id, lodgement_id, kind, input_id, source_lodgement_id)
           SELECT tenant_id, company_id, $1::uuid, 'entry', $2::uuid, $3::uuid
             FROM app.bas_lodgement WHERE id = $1::uuid`,
          [oct, key.slice('entry:'.length), aug],
        );
        await k.query('COMMIT');
      } finally {
        k.release();
      }
      const ch = (await prepare(c, AUG)).lodgedPeriod?.changes[0];
      expect(ch?.count).toBe(2);
      expect(ch?.needsAnswer).toBe(true);
      const w = await warnings(c, NOV);
      expect(w).toHaveLength(1);
      expect(w[0]?.message).toMatch(/dealt with twice/);
    },
    T,
  );
});
