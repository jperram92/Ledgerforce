/**
 * SS-PLAT-565 — BAS preparation lists the decreases of earlier periods still waiting for an
 * adjustment note, with their period (T-0460, RQ-0267, DL-1791). Against a real PostgreSQL as
 * lf_app; every journal through the posting engine (GP-040a, GP-057b, GP-044a/c, GP-058 coding;
 * cash: GP-020, GP-044d).
 *
 * Accruals (`net`, monthly): September lodged with a snapshot without the note for W1 (GST 75.01);
 * October has no lodgement record and W2 (GST 75.01) waits there (EARLIER_PERIOD_NOT_LODGED also
 * names it). $75.00 and a decrease whose note was held at September's lodgement are never listed.
 * Contract S: a decreasing variation in September, then a cancellation in October; the later
 * document leaves the earlier decrease waiting for its own note. After November is lodged, W1's
 * note is issued: November prepared again still lists W1 (fixed at its lodgement) and shows the
 * note; December carries W1 in and no longer lists it.
 *
 * ato_adjustment and cash: the row says 1B; on the cash basis the list carries a notice.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { Decimal } from 'decimal.js';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueAdjustmentNote, type AdjustmentNoteSource } from './adjustment-notes.ts';
import { recordLodgedBas } from './bas-lodged-snapshot.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { cancelSingleSupply, refundCancelledSingleSupply } from './single-supply-cancel.ts';
import { recordSingleSupplyVariation } from './single-supply-variation.ts';
import { at, issueAt } from './testing/bas-history.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

interface Ctx {
  f: LedgerFixture;
  acme: string;
  owner: string;
  approver: string;
  bank: string;
  seq: number;
}

const SEP: [string, string] = ['2026-09-01', '2026-09-30'];
const OCT: [string, string] = ['2026-10-01', '2026-10-31'];
const NOV: [string, string] = ['2026-11-01', '2026-11-30'];
const DEC: [string, string] = ['2026-12-01', '2026-12-31'];

async function setup(
  tenant: string,
  gstBasis: 'accrual' | 'cash',
  atoAdjustment = false,
): Promise<Ctx> {
  const f = await createLedgerFixture(tenant);
  const profiles = await seedBillingCompany(f);
  const [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  const owner = await f.addUser('owner');
  const approver = await f.addUser('owner');
  await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis,
      basFrequency: 'monthly',
      ...(atoAdjustment ? { creditNoteBas: 'ato_adjustment' as const } : {}),
    });
    await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
               WHERE id = ${f.companyId}::uuid`.execute(trx);
  });
  return { f, acme, owner, approver, bank: f.acct['1010'] ?? '', seq: 0 };
}

async function contract(x: Ctx, reference: string, gross = '3300.00'): Promise<string> {
  const n = ++x.seq;
  const c = await x.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: x.f.companyId,
      partyId: x.acme,
      reference,
      contractDate: '2026-07-01',
      knownNet: '10000.00',
      confirmedBy: x.owner,
      idempotencyKey: `wait-contract-${String(n)}`,
    }),
  );
  await x.f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: x.f.companyId,
      contractId: c.contractId,
      receiptDate: '2026-07-01',
      gross,
      depositTo: { accountId: x.bank },
      idempotencyKey: `wait-${String(n)}-r`,
    }),
  );
  return c.contractId;
}

/** GP-060 measure: GST on 9,249.90 is 924.99 (−75.01); on 9,250.00 it is 925.00 (−75.00). */
const vary = async (x: Ctx, contractId: string, variationDate: string, variedNet: string) =>
  (
    await x.f.inTenant((trx) =>
      recordSingleSupplyVariation(trx, {
        companyId: x.f.companyId,
        contractId,
        variationDate,
        variedNet,
        reason: 'Scope reduced at the customer request',
        idempotencyKey: `wait-vary-${contractId}-${variationDate}`,
        createdBy: x.owner,
      }),
    )
  ).variationId;

const cancel = (x: Ctx, contractId: string, cancelDate: string, refund: 'agreed' | 'undecided') =>
  x.f.inTenant((trx) =>
    cancelSingleSupply(trx, {
      companyId: x.f.companyId,
      contractId,
      cancelDate,
      refund,
      reason: 'Customer cancelled the project',
      idempotencyKey: `wait-cancel-${contractId}`,
      createdBy: x.owner,
    }),
  );

const issue = (x: Ctx, sourceType: AdjustmentNoteSource, sourceId: string, issueDate: string) =>
  x.f.inTenant((trx) =>
    issueAdjustmentNote(trx, {
      companyId: x.f.companyId,
      sourceType,
      sourceId,
      issueDate,
      issuedBy: x.owner,
    }),
  );

const prepare = (x: Ctx, [from, to]: [string, string], asAt?: string) =>
  x.f.inTenant((trx) =>
    prepareSingleSupplyBas(trx, {
      companyId: x.f.companyId,
      from,
      to,
      ...(asAt ? { asAt } : {}),
    }),
  );

const lodge = (x: Ctx, [from, to]: [string, string], lodgedOn: string) =>
  x.f.inTenant((trx) =>
    recordLodgedBas(trx, { companyId: x.f.companyId, from, to, lodgedOn, recordedBy: x.owner }),
  );

let acc: Ctx;
let w1 = ''; // GP-057b 2026-09-20, GST 75.01, no note when September was lodged
let w2 = ''; // GP-057b 2026-10-20, GST 75.01, October has no lodgement record
let c7500 = ''; // GP-057b 2026-09-20, GST 75.00: within s 29-80, never listed
let held = ''; // GP-057b 2026-09-10, GST 100.00, note issued 2026-09-15 (held at lodgement)
let sVar = ''; // contract S: GP-057b 2026-09-25, GST 75.01, then cancelled 2026-10-15
let sContract = '';

let ato: Ctx;
let atoVar = '';
let cash: Ctx;
let cashRefund = '';

beforeAll(async () => {
  acc = await setup('01900000-0000-7000-8000-000000046001', 'accrual');
  w1 = await vary(acc, await contract(acc, 'W-1'), '2026-09-20', '9249.90');
  w2 = await vary(acc, await contract(acc, 'W-2'), '2026-10-20', '9249.90');
  c7500 = await vary(acc, await contract(acc, 'W-3'), '2026-09-20', '9250.00');
  held = await vary(acc, await contract(acc, 'W-4'), '2026-09-10', '9000.00');
  // Held when September was lodged: issued and recorded on 15 September (bas-history helper).
  await issueAt(acc, held, '2026-09-15', at('2026-09-15'));
  sContract = await contract(acc, 'W-5');
  sVar = await vary(acc, sContract, '2026-09-25', '9249.90');
  // September lodged with a snapshot: W1 and S's variation left out, the held decrease claimed.
  await lodge(acc, SEP, '2026-10-21');
  // The later document on contract S, in October (no lodgement record).
  await cancel(acc, sContract, '2026-10-15', 'agreed');

  ato = await setup('01900000-0000-7000-8000-000000046002', 'accrual', true);
  atoVar = await vary(ato, await contract(ato, 'A-1'), '2026-10-20', '9249.90');
  await lodge(ato, OCT, '2026-11-21');

  cash = await setup('01900000-0000-7000-8000-000000046003', 'cash');
  const k = await contract(cash, 'C-1', '2200.00');
  await cancel(cash, k, '2026-10-05', 'undecided');
  await cash.f.inTenant((trx) =>
    refundCancelledSingleSupply(trx, {
      companyId: cash.f.companyId,
      contractId: k,
      refundDate: '2026-10-20',
      payFrom: { accountId: cash.bank },
      reason: 'Refund of the money held',
      createdBy: cash.owner,
      approvedBy: cash.approver,
      idempotencyKey: `wait-refund-${k}`,
    }),
  );
  cashRefund = k;
  await lodge(cash, OCT, '2026-11-21');
}, 600_000);

afterAll(async () => {
  await (acc as Ctx | undefined)?.f.close();
  await (ato as Ctx | undefined)?.f.close();
  await (cash as Ctx | undefined)?.f.close();
});

const ids = (ws: readonly { sourceType: string; sourceId: string }[]) =>
  ws.map((w) => `${w.sourceType}:${w.sourceId}`);

describe('SS-PLAT-565: earlier decreases still waiting for an adjustment note are listed with their period [T-0460]', () => {
  it('AC-2 November (not lodged): recorded and unrecorded earlier periods, each with its period; $75.00 and held notes are not listed', async () => {
    const nov = await prepare(acc, NOV, '2026-12-05');
    expect(ids(nov.waitingForNotes)).toEqual([
      `single_supply_variation:${w1}`,
      `single_supply_variation:${sVar}`,
      `single_supply_cancellation:${sContract}`,
      `single_supply_variation:${w2}`,
    ]);
    expect(nov.waitingForNotes[0]).toEqual(
      expect.objectContaining({
        reference: 'W-1',
        entryDate: '2026-09-20',
        decreaseNet: '750.1000',
        decreaseTax: '75.0100',
        periodFrom: '2026-09-01',
        periodTo: '2026-09-30',
        lodgedOn: '2026-10-21',
        claimedAt: 'g1_1a',
        noteNo: null,
        noteIssuedOn: null,
      }),
    );
    // October has no lodgement record: its period is the uncovered month, with no lodgement day.
    expect(nov.waitingForNotes[3]).toEqual(
      expect.objectContaining({
        reference: 'W-2',
        periodFrom: '2026-10-01',
        periodTo: '2026-10-31',
        lodgedOn: null,
      }),
    );
    const listed = ids(nov.waitingForNotes);
    expect(listed).not.toContain(`single_supply_variation:${c7500}`);
    expect(listed).not.toContain(`single_supply_variation:${held}`);
    expect(nov.missingAdjustmentNotes).toEqual([]);
    expect(nov.carriedIn).toEqual([]);
    const tax = nov.waitingForNotes.reduce((t, w) => t.plus(w.decreaseTax), new Decimal(0));
    expect(new Decimal(nov.waitingForNotesTotal.decreaseTax).equals(tax)).toBe(true);
    expect(nov.waitingNotice).toBeNull();
    // The decrease in the unrecorded period is also named by the warning (the list repeats no text).
    const earlier = nov.lodgedBasWarnings.find((w) => w.code === 'EARLIER_PERIOD_NOT_LODGED');
    expect(earlier?.decreases.map((m) => m.sourceId)).toContain(w2);
  });

  it('AC-2 a period lists none of its own decreases as waiting; September lists nothing earlier', async () => {
    const sep = await prepare(acc, SEP);
    expect(sep.waitingForNotes).toEqual([]);
    expect(sep.missingAdjustmentNotes.map((m) => m.sourceId).sort()).toEqual([w1, sVar].sort());
  });

  it('AC-2 the later cancellation on contract S leaves its earlier variation waiting for its own note', async () => {
    const nov = await prepare(acc, NOV, '2026-12-05');
    const s = nov.waitingForNotes.filter((w) => w.contractId === sContract);
    expect(s.map((w) => [w.sourceType, w.periodFrom, w.lodgedOn])).toEqual([
      ['single_supply_variation', '2026-09-01', '2026-10-21'],
      ['single_supply_cancellation', '2026-10-01', null],
    ]);
  });

  it('AC-2 note issued: lodged November still lists W1 and shows the note; December carries it in; a held note in an unrecorded period leaves the list', async () => {
    await lodge(acc, NOV, '2026-12-10');
    const note = await issue(acc, 'single_supply_variation', w1, '2026-12-12');
    const nov = await prepare(acc, NOV);
    expect(nov.waitingForNotes.find((w) => w.sourceId === w1)).toEqual(
      expect.objectContaining({
        lodgedOn: '2026-10-21',
        noteNo: note.adjustmentNoteNo,
        noteIssuedOn: '2026-12-12',
      }),
    );
    // Preparing November again gives the same list, even after a decrease is posted into October
    // once November was recorded as lodged: November did not know it; December lists it.
    const late = await vary(acc, await contract(acc, 'W-6'), '2026-10-25', '9249.90');
    expect(ids((await prepare(acc, NOV)).waitingForNotes)).toEqual(ids(nov.waitingForNotes));
    expect(ids(nov.waitingForNotes)).not.toContain(`single_supply_variation:${late}`);

    const dec = await prepare(acc, DEC);
    expect(dec.carriedIn.map((m) => m.sourceId)).toEqual([w1]);
    expect(ids(dec.waitingForNotes)).not.toContain(`single_supply_variation:${w1}`);
    expect(ids(dec.waitingForNotes)).toContain(`single_supply_variation:${w2}`);
    expect(ids(dec.waitingForNotes)).toContain(`single_supply_variation:${late}`);
    // W2's note held (unrecorded October): it leaves December's waiting list.
    await issue(acc, 'single_supply_variation', w2, '2026-12-13');
    expect(ids((await prepare(acc, DEC)).waitingForNotes)).not.toContain(
      `single_supply_variation:${w2}`,
    );
  });

  it('AC-2 ato_adjustment: the waiting decrease is claimed at 1B once held', async () => {
    const nov = await prepare(ato, NOV, '2026-12-05');
    expect(nov.waitingForNotes.map((w) => [w.sourceId, w.claimedAt, w.lodgedOn])).toEqual([
      [atoVar, '1b', '2026-11-21'],
    ]);
    expect(nov.waitingNotice).toBeNull();
  });

  it('AC-2 cash basis: the waiting refund is listed with a notice that the held-note rule is the conservative reading', async () => {
    const nov = await prepare(cash, NOV, '2026-12-05');
    expect(nov.waitingForNotes.map((w) => [w.sourceType, w.sourceId, w.claimedAt])).toEqual([
      ['single_supply_refund', cashRefund, 'g1_1a'],
    ]);
    expect(nov.waitingNotice).toMatch(/cash basis/);
    expect(nov.waitingNotice).toMatch(/registered tax agent/);
    // Review 1 m4 (DL-1817): no internal research number is shown to users.
    expect(nov.waitingNotice).not.toMatch(/\b(RQ|DL|ADR|T)-\d{4}/);
  });
});
