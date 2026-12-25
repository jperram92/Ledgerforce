/**
 * SS-PLAT-538..541: ADR-0140 R6 under `credit_note_bas = ato_adjustment` and on the cash basis
 * (T-0456, RQ-0262, DL-1749..DL-1751). Against a real PostgreSQL as lf_app; every journal through
 * the posting engine (GP-040a, GP-057b, GP-044a/b, GP-058 coding; GP-020, GP-019, GP-044d).
 *
 * - ato_adjustment (accruals, monthly): an unheld GP-057b decrease (GST 75.01) is left out of 1B
 *   (G1 unchanged) in October and carried into November at 1B; a held decrease (GST 100.00) and a
 *   GP-044a cancellation (GST 1,000.00) with its note stay in October; the GP-044b refund's
 *   allocation is reversed in November (no label moves). October and November are lodged with
 *   snapshots; November prepared again carries from its snapshot. The GST reconciliation explains
 *   every movement with no unexplained difference (1A − the GST-ADJ part of 1B).
 * - cash (monthly): two partial GP-020 receipts, the second reversed in a later period (GP-019,
 *   error correction), cancellation (no entry) and the GP-044d refund of the cash held (GST 100.00)
 *   without its note: October leaves out the refund's whole share, November carries exactly that
 *   amount; a held refund stays. No R6 decrease entry on the cash basis has an open item, so its
 *   cash share falls only in its own period (AC-3, RQ-0262 Finding 1).
 */
import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { reverseAllocation } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { BAS_LABELS, basLabels, PRESENTED_BAS_LABELS, setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueAdjustmentNote, type AdjustmentNoteSource } from './adjustment-notes.ts';
import { recordLodgedBas } from './bas-lodged-snapshot.ts';
import { approveCustomerRefund, createCustomerRefund, payCustomerRefund } from './refunds.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { cancelSingleSupply, refundCancelledSingleSupply } from './single-supply-cancel.ts';
import { finaliseSingleSupply } from './single-supply-final.ts';
import { reverseSingleSupplyReceipt } from './single-supply-reversal.ts';
import { recordSingleSupplyVariation } from './single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

interface Ctx {
  f: LedgerFixture;
  acme: string;
  owner: string;
  approver: string;
  bank: string;
  seq: number;
}

const OCT: [string, string] = ['2026-10-01', '2026-10-31'];
const NOV: [string, string] = ['2026-11-01', '2026-11-30'];
const DEC: [string, string] = ['2026-12-01', '2026-12-31'];
const SEP: [string, string] = ['2026-09-01', '2026-09-30'];

const full = <L extends string>(labels: readonly L[], want: Partial<Record<L, string>>) =>
  Object.fromEntries(labels.map((l) => [l, want[l] ?? '0.0000']));

let today = '';

async function setup(
  tenant: string,
  gstBasis: 'accrual' | 'cash',
  atoAdjustment = gstBasis === 'accrual',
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
    today =
      (
        await sql<{ d: string }>`
          SELECT to_char((now() AT TIME ZONE app.sod_report_timezone())::date, 'YYYY-MM-DD') AS d`.execute(
          trx,
        )
      ).rows[0]?.d ?? '';
  });
  return { f, acme, owner, approver, bank: f.acct['1010'] ?? '', seq: 0 };
}

async function contract(x: Ctx, receipts: readonly [string, string][]): Promise<string> {
  const n = ++x.seq;
  const c = await x.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: x.f.companyId,
      partyId: x.acme,
      reference: `R6X-${String(n)}`,
      contractDate: '2026-07-01',
      knownNet: '10000.00',
      confirmedBy: x.owner,
      idempotencyKey: `r6x-contract-${String(n)}`,
    }),
  );
  let i = 0;
  for (const [receiptDate, gross] of receipts) {
    await x.f.inTenant((trx) =>
      recordSingleSupplyReceipt(trx, {
        companyId: x.f.companyId,
        contractId: c.contractId,
        receiptDate,
        gross,
        depositTo: { accountId: x.bank },
        idempotencyKey: `r6x-${String(n)}-r${String(++i)}`,
      }),
    );
  }
  return c.contractId;
}

const vary = (x: Ctx, contractId: string, variationDate: string, variedNet: string) =>
  x.f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: x.f.companyId,
      contractId,
      variationDate,
      variedNet,
      reason: 'Scope reduced at the customer request',
      idempotencyKey: `r6x-vary-${contractId}`,
      createdBy: x.owner,
    }),
  );

const cancel = (x: Ctx, contractId: string, cancelDate: string, refund: 'agreed' | 'undecided') =>
  x.f.inTenant((trx) =>
    cancelSingleSupply(trx, {
      companyId: x.f.companyId,
      contractId,
      cancelDate,
      refund,
      reason: 'Customer cancelled the project',
      idempotencyKey: `r6x-cancel-${contractId}`,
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

const prepare = (x: Ctx, [from, to]: [string, string]) =>
  x.f.inTenant((trx) => prepareSingleSupplyBas(trx, { companyId: x.f.companyId, from, to }));

const lodge = (x: Ctx, [from, to]: [string, string], lodgedOn: string) =>
  x.f.inTenant((trx) =>
    recordLodgedBas(trx, { companyId: x.f.companyId, from, to, lodgedOn, recordedBy: x.owner }),
  );

const entryLabelsOf = (
  x: Ctx,
  basis: 'accrual' | 'cash',
  [from, to]: [string, string],
  ids: string[],
) =>
  x.f.inTenant((trx) =>
    basLabels(trx, { companyId: x.f.companyId, basis, from, to, entryIds: ids }),
  );

// ---------------------------------------------------------------------------------------------
// ato_adjustment (accruals)
// ---------------------------------------------------------------------------------------------
let ato: Ctx;
let unheld = ''; // GP-057b 2026-10-20, GST 75.01 (GST-ADJ), no note at October's lodgement
let heldVar = ''; // GP-057b 2026-10-10, GST 100.00 (GST-ADJ), note issued 2026-10-15
let cancelled = ''; // GP-044a 2026-10-12, GST 1,000.00 (GST-ADJ), note issued 2026-10-12
let unheldEntry = '';

// ---------------------------------------------------------------------------------------------
// cash
// ---------------------------------------------------------------------------------------------
let cash: Ctx;
let cashUnheld = ''; // GP-044d 2026-10-20, GST 100.00, no note at October's lodgement
let cashHeld = ''; // GP-044d 2026-10-22, GST 200.00, note issued 2026-10-22
let cashUnheldEntry = '';

beforeAll(async () => {
  ato = await setup('01900000-0000-7000-8000-000000045601', 'accrual');
  // GP-060 measure: GST on 9,249.90 is 924.99, a change of −75.01; on 9,000.00 it is −100.00.
  unheld = await contract(ato, [['2026-07-01', '3300.00']]);
  unheldEntry = (await vary(ato, unheld, '2026-10-20', '9249.90')).entryId ?? '';
  heldVar = await contract(ato, [['2026-07-01', '3300.00']]);
  await vary(ato, heldVar, '2026-10-10', '9000.00');
  await issue(ato, 'single_supply_variation', await variationId(ato, heldVar), '2026-10-15');
  cancelled = await contract(ato, [['2026-07-01', '3300.00']]);
  await cancel(ato, cancelled, '2026-10-12', 'agreed');
  await issue(ato, 'single_supply_cancellation', cancelled, '2026-10-12');
  // GP-044b: the refund owed paid on 2026-10-25 and allocated to the 44a credit.
  const refundId = randomUUID();
  await ato.f.inTenant((trx) =>
    createCustomerRefund(trx, {
      companyId: ato.f.companyId,
      id: refundId,
      partyId: ato.acme,
      refundDate: '2026-10-25',
      amount: '3300.00',
      method: 'bank_batch',
      reason: 'Refund after cancellation',
      createdBy: ato.owner,
    }),
  );
  await ato.f.inTenant((trx) =>
    approveCustomerRefund(trx, { companyId: ato.f.companyId, refundId, approvedBy: ato.approver }),
  );
  await ato.f.inTenant((trx) =>
    payCustomerRefund(trx, {
      companyId: ato.f.companyId,
      refundId,
      paidOn: '2026-10-25',
      bankAccountId: ato.bank,
      createdBy: ato.owner,
    }),
  );

  cash = await setup('01900000-0000-7000-8000-000000045602', 'cash');
  // Two partial GP-020 receipts; the August one reversed on 5 September (GP-019, error correction).
  cashUnheld = await contract(cash, [
    ['2026-07-01', '1100.00'],
    ['2026-08-01', '2200.00'],
  ]);
  const aug = await cash.f.inTenant(
    async (trx) =>
      (
        await sql<{ id: string }>`
          SELECT r.id::text FROM app.single_supply_receipt r
           WHERE r.contract_id = ${cashUnheld}::uuid AND r.receipt_date = '2026-08-01'`.execute(trx)
      ).rows[0]?.id ?? '',
  );
  await cash.f.inTenant((trx) =>
    reverseSingleSupplyReceipt(trx, {
      companyId: cash.f.companyId,
      receiptId: aug,
      reversalDate: '2026-09-05',
      reason: 'Payment dishonoured',
      idempotencyKey: 'r6x-cash-reverse',
      createdBy: cash.owner,
    }),
  );
  await cancel(cash, cashUnheld, '2026-10-05', 'undecided');
  cashUnheldEntry = (await refund(cash, cashUnheld, '2026-10-20')).entryId ?? '';
  cashHeld = await contract(cash, [['2026-07-01', '2200.00']]);
  await cancel(cash, cashHeld, '2026-10-06', 'undecided');
  await refund(cash, cashHeld, '2026-10-22');
  await issue(cash, 'single_supply_refund', cashHeld, '2026-10-22');
}, 600_000);

afterAll(async () => {
  await (ato as Ctx | undefined)?.f.close();
  await (cash as Ctx | undefined)?.f.close();
});

async function variationId(x: Ctx, contractId: string): Promise<string> {
  return x.f.inTenant(
    async (trx) =>
      (
        await sql<{ id: string }>`
          SELECT id::text FROM app.single_supply_variation WHERE contract_id = ${contractId}::uuid`.execute(
          trx,
        )
      ).rows[0]?.id ?? '',
  );
}

function refund(x: Ctx, contractId: string, refundDate: string) {
  return x.f.inTenant((trx) =>
    refundCancelledSingleSupply(trx, {
      companyId: x.f.companyId,
      contractId,
      refundDate,
      payFrom: { accountId: x.bank },
      reason: 'Refund of the money held',
      createdBy: x.owner,
      approvedBy: x.approver,
      idempotencyKey: `r6x-refund-${contractId}`,
    }),
  );
}

describe('SS-PLAT-538 ato_adjustment: an unheld decrease leaves 1B (G1 unchanged) and is carried in at 1B [T-0456]', () => {
  it('AC-1 October before lodgement: the unheld 75.01 leaves 1B; the held decreases stay; G1 never moves', async () => {
    const oct = await prepare(ato, OCT);
    expect(oct.basis).toBe('accrual');
    // GP-058: every decrease is a 1B adjustment; G1 and 1A are untouched.
    expect(oct.raw).toEqual(full(BAS_LABELS, { '1B': '1175.0100' }));
    expect(oct.missingAdjustmentNotes.map((m) => [m.sourceId, m.decreaseTax])).toEqual([
      [await variationId(ato, unheld), '75.0100'],
    ]);
    expect(oct.excludedLabels).toEqual(full(BAS_LABELS, { '1B': '75.0100' }));
    expect(oct.reportedRaw).toEqual(full(BAS_LABELS, { '1B': '1100.0000' }));
    expect(oct.labels).toEqual(full(PRESENTED_BAS_LABELS, { '1B': '1100.0000' }));
    expect(oct.carriedIn).toEqual([]);
  });

  it('AC-1 October lodged with a snapshot (held notes recorded before it); a note recorded after carries the 75.01 into November at 1B, G1 unchanged', async () => {
    // Lodged today, after the held notes were recorded and before the unheld one (ADR-0140 R8, A5).
    await lodge(ato, OCT, today);
    await issue(ato, 'single_supply_variation', await variationId(ato, unheld), '2026-10-25');
    const nov = await prepare(ato, NOV);
    expect(nov.raw).toEqual(full(BAS_LABELS, {}));
    expect(nov.carriedIn.map((m) => [m.sourceId, m.entryId, m.decreaseTax, m.sourceFrom])).toEqual([
      [await variationId(ato, unheld), unheldEntry, '75.0100', '2026-10-01'],
    ]);
    // The carried amount equals the amount left out of October.
    expect(nov.carriedInLabels).toEqual((await prepare(ato, OCT)).excludedLabels);
    expect(nov.reportedRaw).toEqual(full(BAS_LABELS, { '1B': '75.0100' }));
    expect(nov.labels).toEqual(full(PRESENTED_BAS_LABELS, { '1B': '75.0100' }));
  });

  it('AC-1 the GP-044b allocation reversed in November moves no label; November lodged keeps the carry from its snapshot, December has none', async () => {
    const alloc = await ato.f.inTenant(
      async (trx) =>
        (
          await sql<{ id: string }>`
            SELECT a.id::text FROM app.allocation a
              JOIN app.subledger_entry s ON s.id = a.to_entry_id OR s.id = a.from_entry_id
              JOIN app.single_supply_cancellation x ON x.entry_id = s.entry_id
             WHERE x.contract_id = ${cancelled}::uuid AND a.reversal_of_id IS NULL`.execute(trx)
        ).rows[0]?.id ?? '',
    );
    expect(alloc).not.toBe('');
    await ato.f.inTenant((trx) =>
      reverseAllocation(trx, {
        companyId: ato.f.companyId,
        idempotencyKey: 'r6x-ato-unallocate',
        allocationId: alloc,
        allocationDate: '2026-11-05',
        createdBy: ato.owner,
      }),
    );
    expect((await prepare(ato, NOV)).reportedRaw).toEqual(full(BAS_LABELS, { '1B': '75.0100' }));
    await lodge(ato, NOV, today);
    const nov = await prepare(ato, NOV);
    expect(nov.snapshot?.decreases.map((d) => d.treatment)).toEqual(['carried_in']);
    expect(nov.carriedIn.map((m) => m.entryId)).toEqual([unheldEntry]);
    expect(nov.reportedRaw).toEqual(full(BAS_LABELS, { '1B': '75.0100' }));
    const dec = await prepare(ato, DEC);
    expect(dec.carriedIn).toEqual([]);
    expect(dec.reportedRaw).toEqual(full(BAS_LABELS, {}));
  });
});

describe('SS-PLAT-539 cash basis: an unheld refund leaves its own period whole and the same amount is carried in [T-0456]', () => {
  it('AC-2 September: the reversed partial receipt is an error correction, nothing moves', async () => {
    const sep = await prepare(cash, SEP);
    expect(sep.basis).toBe('cash');
    expect(sep.raw).toEqual(full(BAS_LABELS, { G1: '-2200.0000', '1A': '-200.0000' }));
    expect(sep.reportedRaw).toEqual(sep.raw);
    expect(sep.excludedLabels).toEqual(full(BAS_LABELS, {}));
  });

  it('AC-2 October before lodgement: the refund without its note leaves its whole share; the held refund stays', async () => {
    const oct = await prepare(cash, OCT);
    expect(oct.raw).toEqual(full(BAS_LABELS, { G1: '-3300.0000', '1A': '-300.0000' }));
    expect(
      oct.missingAdjustmentNotes.map((m) => [m.sourceType, m.sourceId, m.decreaseTax]),
    ).toEqual([['single_supply_refund', cashUnheld, '100.0000']]);
    expect(oct.excludedLabels).toEqual(full(BAS_LABELS, { G1: '-1100.0000', '1A': '-100.0000' }));
    // The share reported in the refund's own period is the whole refund.
    expect(oct.excludedLabels).toEqual(await entryLabelsOf(cash, 'cash', OCT, [cashUnheldEntry]));
    expect(oct.reportedRaw).toEqual(full(BAS_LABELS, { G1: '-2200.0000', '1A': '-200.0000' }));
    expect(oct.labels).toEqual(full(PRESENTED_BAS_LABELS, { G18: '2200.0000', '1B': '200.0000' }));
  });

  it('AC-2 October lodged with a snapshot; November carries exactly the amount left out; once lodged it keeps it', async () => {
    // Lodged today, after the held note was recorded and before the unheld one (ADR-0140 R8, A5).
    await lodge(cash, OCT, today);
    await issue(cash, 'single_supply_refund', cashUnheld, '2026-10-25');
    const nov = await prepare(cash, NOV);
    expect(nov.carriedIn.map((m) => [m.sourceType, m.entryId, m.decreaseTax])).toEqual([
      ['single_supply_refund', cashUnheldEntry, '100.0000'],
    ]);
    const oct = await prepare(cash, OCT);
    expect(oct.excludedLabels).toEqual(full(BAS_LABELS, { G1: '-1100.0000', '1A': '-100.0000' }));
    expect(nov.carriedInLabels).toEqual(oct.excludedLabels);
    expect(nov.reportedRaw).toEqual(full(BAS_LABELS, { G1: '-1100.0000', '1A': '-100.0000' }));
    await lodge(cash, NOV, today);
    const again = await prepare(cash, NOV);
    expect(again.snapshot?.decreases.map((d) => d.treatment)).toEqual(['carried_in']);
    expect(again.carriedInLabels).toEqual(oct.excludedLabels);
    expect((await prepare(cash, DEC)).carriedIn).toEqual([]);
  });
});

describe('SS-PLAT-540 cash basis: an R6 decrease is settled in one period, its own (AC-3, RQ-0262) [T-0456]', () => {
  it('no R6 decrease entry of a cash-basis company has an open item, so no other period gets a share of it', async () => {
    const withItems = await cash.f.inTenant(
      async (trx) =>
        (
          await sql<{ n: string }>`
            SELECT count(*)::text AS n FROM app.subledger_entry s
             WHERE s.company_id = ${cash.f.companyId}::uuid
               AND s.entry_id IN (SELECT entry_id FROM app.single_supply_refund
                                  UNION ALL SELECT entry_id FROM app.single_supply_cancellation
                                   WHERE entry_id IS NOT NULL
                                  UNION ALL SELECT entry_id FROM app.single_supply_variation
                                   WHERE entry_id IS NOT NULL
                                  UNION ALL SELECT entry_id FROM app.single_supply_finalisation)`.execute(
            trx,
          )
        ).rows[0]?.n,
    );
    expect(withItems).toBe('0');
    // Cancellations post nothing on the cash basis (GP-044 note).
    const cancellationEntries = await cash.f.inTenant(
      async (trx) =>
        (
          await sql<{ n: string }>`
            SELECT count(*)::text AS n FROM app.single_supply_cancellation
             WHERE company_id = ${cash.f.companyId}::uuid AND entry_id IS NOT NULL`.execute(trx)
        ).rows[0]?.n,
    );
    expect(cancellationEntries).toBe('0');
    for (const p of [SEP, NOV, DEC]) {
      expect(await entryLabelsOf(cash, 'cash', p, [cashUnheldEntry])).toEqual(full(BAS_LABELS, {}));
    }
  });
});

describe('SS-PLAT-541 the GST reconciliation explains every moved decrease with no unexplained difference [T-0456]', () => {
  it('ato_adjustment October: control movement, the excluded 75.01 and the GST-ADJ part of 1B reconcile to 1A', async () => {
    const r = (await prepare(ato, OCT)).gstReconciliation;
    expect(r).toMatchObject({
      gstControl: '-1175.0100',
      excludedTax: '75.0100',
      carriedInTax: '0.0000',
      controlAfterMoves: '-1100.0000',
      reported1A: '0.0000',
      adjustment1B: '1100.0000',
      unexplained: '0.0000',
    });
    expect(r.moved.map((m) => [m.direction, m.entryId])).toEqual([['excluded', unheldEntry]]);
  });

  it('ato_adjustment November (lodged, from its snapshot): the carried 75.01 at 1B reconciles', async () => {
    const r = (await prepare(ato, NOV)).gstReconciliation;
    expect(r).toMatchObject({
      gstControl: '0.0000',
      excludedTax: '0.0000',
      carriedInTax: '75.0100',
      controlAfterMoves: '-75.0100',
      reported1A: '0.0000',
      adjustment1B: '75.0100',
      unexplained: '0.0000',
    });
    expect(r.moved.map((m) => [m.direction, m.entryId, m.sourceFrom])).toEqual([
      ['carried_in', unheldEntry, '2026-10-01'],
    ]);
  });

  it('cash basis September, October and November reconcile with no GST-ADJ part (adjustment lines are accruals-only)', async () => {
    expect((await prepare(cash, SEP)).gstReconciliation).toMatchObject({
      gstControl: '-200.0000',
      reported1A: '-200.0000',
      adjustment1B: '0.0000',
      unexplained: '0.0000',
    });
    const oct = (await prepare(cash, OCT)).gstReconciliation;
    expect(oct).toMatchObject({
      gstControl: '-300.0000',
      excludedTax: '100.0000',
      controlAfterMoves: '-200.0000',
      reported1A: '-200.0000',
      adjustment1B: '0.0000',
      unexplained: '0.0000',
    });
    expect(oct.moved.map((m) => [m.direction, m.entryId])).toEqual([['excluded', cashUnheldEntry]]);
    expect((await prepare(cash, NOV)).gstReconciliation).toMatchObject({
      gstControl: '0.0000',
      carriedInTax: '100.0000',
      controlAfterMoves: '-100.0000',
      reported1A: '-100.0000',
      adjustment1B: '0.0000',
      unexplained: '0.0000',
    });
  });
});

// ---------------------------------------------------------------------------------------------
// T-0427 accounting review m3 (card T-0456): a later period lodged before an earlier one, and
// decreases from two earlier periods carried into one BAS (accruals, `net`).
// ---------------------------------------------------------------------------------------------
describe('SS-PLAT-538 m3: two earlier periods, lodged out of order, carry into one BAS [T-0456]', () => {
  let multi: Ctx;
  let augC = ''; // GP-057b 2026-08-20, GST 75.01, no note at August's lodgement
  let sepC = ''; // GP-057b 2026-09-20, GST 80.00, no note at September's lodgement
  const AUG: [string, string] = ['2026-08-01', '2026-08-31'];

  beforeAll(async () => {
    multi = await setup('01900000-0000-7000-8000-000000045603', 'accrual', false);
    augC = await contract(multi, [['2026-07-01', '3300.00']]);
    await vary(multi, augC, '2026-08-20', '9249.90');
    sepC = await contract(multi, [['2026-07-01', '3300.00']]);
    await vary(multi, sepC, '2026-09-20', '9200.00');
  }, 600_000);

  afterAll(async () => {
    await (multi as Ctx | undefined)?.f.close();
  });

  it('September lodged before August; notes recorded after both; October carries both, each with its own period', async () => {
    const sepBefore = await prepare(multi, SEP);
    const augBefore = await prepare(multi, AUG);
    expect(sepBefore.missingAdjustmentNotes.map((m) => m.decreaseTax)).toEqual(['80.0000']);
    expect(augBefore.missingAdjustmentNotes.map((m) => m.decreaseTax)).toEqual(['75.0100']);
    await lodge(multi, SEP, today);
    await lodge(multi, AUG, today);
    await issue(multi, 'single_supply_variation', await variationId(multi, augC), '2026-08-25');
    await issue(multi, 'single_supply_variation', await variationId(multi, sepC), '2026-09-25');
    // Lodged BASs keep what they stored: each still leaves its decrease out.
    expect((await prepare(multi, SEP)).excludedLabels).toEqual(sepBefore.excludedLabels);
    expect((await prepare(multi, AUG)).excludedLabels).toEqual(augBefore.excludedLabels);

    const oct = await prepare(multi, OCT);
    expect(oct.raw).toEqual(full(BAS_LABELS, {}));
    expect(oct.carriedIn.map((m) => [m.sourceId, m.decreaseTax, m.sourceFrom, m.sourceTo])).toEqual(
      [
        [await variationId(multi, augC), '75.0100', '2026-08-01', '2026-08-31'],
        [await variationId(multi, sepC), '80.0000', '2026-09-01', '2026-09-30'],
      ],
    );
    expect(oct.carriedInTotal.decreaseTax).toBe('155.0100');
    // The carry is exactly the two amounts left out, label by label.
    for (const l of BAS_LABELS)
      expect([
        l,
        new Decimal(oct.carriedInLabels[l]).equals(
          new Decimal(augBefore.excludedLabels[l]).plus(sepBefore.excludedLabels[l]),
        ),
      ]).toEqual([l, true]);
    expect(oct.reportedRaw['1A']).toBe('-155.0100');
    expect(oct.gstReconciliation).toMatchObject({
      gstControl: '0.0000',
      carriedInTax: '155.0100',
      controlAfterMoves: '-155.0100',
      reported1A: '-155.0100',
      adjustment1B: '0.0000',
      unexplained: '0.0000',
    });
    // Once October is lodged it keeps both; November has none.
    await lodge(multi, OCT, today);
    expect((await prepare(multi, OCT)).carriedInTotal.decreaseTax).toBe('155.0100');
    expect((await prepare(multi, NOV)).carriedIn).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Accounting review 1 m4 (card T-0456): a final-invoice price reduction (GP-045c) under
// `ato_adjustment`, without its note at October's lodgement.
// ---------------------------------------------------------------------------------------------
describe('SS-PLAT-538 m4: a final-invoice reduction under ato_adjustment is left out at 1B and carried in [T-0456]', () => {
  let fin: Ctx;
  let finC = '';

  beforeAll(async () => {
    fin = await setup('01900000-0000-7000-8000-000000045604', 'accrual');
    finC = await contract(fin, [['2026-07-01', '3300.00']]);
    const profile = await fin.f.inTenant(
      async (trx) =>
        (
          await sql<{ id: string }>`
            SELECT id::text FROM app.product_posting_profile
             WHERE company_id = ${fin.f.companyId}::uuid AND code = 'PROFESSIONAL_SERVICES'`.execute(
            trx,
          )
        ).rows[0]?.id ?? '',
    );
    // GP-045c: price 10,000.00 reduced to 8,800.00, GST −120.00 (GST-ADJ under ato_adjustment).
    await fin.f.inTenant((trx) =>
      finaliseSingleSupply(
        trx,
        {
          companyId: fin.f.companyId,
          contractId: finC,
          invoiceDate: '2026-10-20',
          lines: [{ description: 'Work completed', productProfileId: profile, amount: '8800.00' }],
          priceChange: { variationDate: '2026-10-20', reason: 'Scope reduced' },
          idempotencyKey: 'r6x-final-1',
          createdBy: fin.owner,
        },
        { outbox: { publish: async () => {} } },
      ),
    );
  }, 600_000);

  afterAll(async () => {
    await (fin as Ctx | undefined)?.f.close();
  });

  it('October leaves 120.00 out of 1B (G1 unchanged); November carries it at 1B; the difference is zero in both', async () => {
    const oct = await prepare(fin, OCT);
    expect(oct.missingAdjustmentNotes.map((m) => [m.sourceType, m.decreaseTax])).toEqual([
      ['single_supply_final_invoice', '120.0000'],
    ]);
    expect(oct.excludedLabels).toEqual(full(BAS_LABELS, { '1B': '120.0000' }));
    expect(oct.gstReconciliation).toMatchObject({ excludedTax: '120.0000', unexplained: '0.0000' });
    await lodge(fin, OCT, today);
    await issue(fin, 'single_supply_final_invoice', finC, '2026-10-25');
    const nov = await prepare(fin, NOV);
    expect(nov.carriedIn.map((m) => [m.sourceType, m.decreaseTax])).toEqual([
      ['single_supply_final_invoice', '120.0000'],
    ]);
    expect(nov.carriedInLabels).toEqual(full(BAS_LABELS, { '1B': '120.0000' }));
    expect(nov.reportedRaw).toMatchObject({ G1: '0.0000', '1A': '0.0000', '1B': '120.0000' });
    expect(nov.gstReconciliation).toMatchObject({
      gstControl: '0.0000',
      carriedInTax: '120.0000',
      controlAfterMoves: '-120.0000',
      reported1A: '0.0000',
      adjustment1B: '120.0000',
      unexplained: '0.0000',
    });
  });
});
