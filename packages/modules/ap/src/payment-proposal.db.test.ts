/**
 * T-0538 AC-2 (SS-PLAT-586, ADR-0153 point 2, RQ-0273 Q3, DL-1854), against a real PostgreSQL as
 * lf_app: one function decides what can be paid, for the proposal and for the create.
 *
 * The proposal lists every bill due by the date, oldest due first: the payable ones, and the
 * others with the reason (NOT_APPROVED, IN_LIVE_BATCH with the batch number,
 * NO_VERIFIED_BANK_DETAILS, BANK_DETAILS_COOLING_OFF with the time it becomes payable, and NOT_DUE
 * when asked), the payable total, and how many releases that total needs. A create that carries
 * `seen` pays only what was seen, and refuses by name an item that is no longer payable or whose
 * amount changed.
 */
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBill } from './bills.ts';
import {
  createPaymentBatch,
  paymentProposal,
  type PaymentBatchError,
  type PaymentProposal,
} from './payment-batches.ts';
import { seedPayablesCompany, type PayablesFixture } from './testing/payables-fixture.ts';

let f: LedgerFixture;
let p: PayablesFixture;
let clerk = '';
const party: Record<string, string> = {};
const bill: Record<string, string> = {};

const propose = (dueBy: string, includeNotDue = false) =>
  f.inTenant((trx) => paymentProposal(trx, { companyId: f.companyId, dueBy, includeNotDue }));
const create = (seen?: Parameters<typeof createPaymentBatch>[1]['seen'], dueBy = '2026-11-10') =>
  f.inTenant((trx) =>
    createPaymentBatch(trx, {
      companyId: f.companyId,
      id: randomUUID(),
      paymentDate: '2026-11-12',
      dueBy,
      accountId: f.acct['1010'] ?? '',
      createdBy: clerk,
      ...(seen ? { seen } : {}),
    }),
  );
const refused = (pr: Promise<unknown>) =>
  pr.then(
    () => null,
    (e: unknown) => e as PaymentBatchError,
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000058601');
  p = await seedPayablesCompany(f);
  clerk = await f.addUser('ap_clerk');
  party['eel'] = await p.addSupplier('Eel River Timber', 72);
  party['dune'] = await p.addSupplier('Dune Couriers', null);
  party['cove'] = await p.addSupplier('Cove Printing', 2);
  party['harbour'] = await p.addSupplier('Harbour Paper Co', 72);
  await f.inTenant((trx) =>
    sql`UPDATE app.party SET abn = '51824753556' WHERE id = ${party['harbour']}::uuid`.execute(trx),
  );
  bill['E-1'] = await p.postBill(party['eel'], 'E-1', '250.00', '2026-11-02');
  // PB-000001 pays E-1 (live, unreleased).
  await create(undefined, '2026-11-02');
  bill['D-1'] = await p.postBill(party['dune'], 'D-1', '400.00', '2026-11-03');
  bill['C-1'] = await p.postBill(party['cove'], 'C-1', '300.00', '2026-11-04');
  bill['H-1'] = await p.postBill(party['harbour'], 'H-1', '1000.00', '2026-11-05');
  bill['H-2'] = await f.inTenant(
    async (trx) =>
      (
        await createBill(trx, {
          companyId: f.companyId,
          partyId: party['harbour'] ?? '',
          supplierRef: 'H-2',
          billDate: '2026-11-02',
          dueDate: '2026-11-06',
          lines: [
            {
              accountId: f.acct['6230'] ?? '',
              description: 'Supplies',
              amount: '200.00',
              taxCode: 'GST-FREE',
            },
          ],
        })
      ).billId,
  );
  bill['H-4'] = await p.postBill(party['harbour'], 'H-4', '300.00', '2026-11-07');
  bill['H-3'] = await p.postBill(party['harbour'], 'H-3', '500.00', '2026-12-15');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

const row = (pr: PaymentProposal, ref: string) => pr.items.find((i) => i.supplierRef === ref);

describe('SS-PLAT-586 the payable-bills proposal and a create kept to what was seen', () => {
  it('SS-PLAT-586 the proposal lists every bill due by the date, oldest due first, with the reason for each one that cannot be paid', async () => {
    const pr = await propose('2026-11-10');
    expect(pr.items.map((i) => [i.supplierRef, i.payable, i.reason])).toEqual([
      ['E-1', false, 'IN_LIVE_BATCH'],
      ['D-1', false, 'NO_VERIFIED_BANK_DETAILS'],
      ['C-1', false, 'BANK_DETAILS_COOLING_OFF'],
      ['H-1', true, null],
      ['H-2', false, 'NOT_APPROVED'],
      ['H-4', true, null],
    ]);
    expect(row(pr, 'E-1')).toMatchObject({
      kind: 'bill',
      batchNo: 'PB-000001',
      amount: '250.0000',
    });
    expect(row(pr, 'C-1')?.payableFrom).toBeInstanceOf(Date);
    expect(row(pr, 'H-1')).toMatchObject({
      id: bill['H-1'],
      number: expect.stringMatching(/^BILL-/) as string,
      partyId: party['harbour'],
      partyName: 'Harbour Paper Co',
      dueDate: '2026-11-05',
      abnMissing: false,
    });
    expect(row(pr, 'H-2')).toMatchObject({ number: null, amount: '200.0000' });
    expect(row(pr, 'D-1')?.abnMissing).toBe(true);
    expect(pr).toMatchObject({
      dueBy: '2026-11-10',
      payableCount: 2,
      payableTotal: '1300.0000',
      releasesRequired: 1,
    });
  });

  it('SS-PLAT-586 asked, the proposal also lists the bills not yet due', async () => {
    const pr = await propose('2026-11-10', true);
    expect(row(pr, 'H-3')).toMatchObject({ payable: false, reason: 'NOT_DUE' });
    expect(pr.payableTotal).toBe('1300.0000');
  });

  it('SS-PLAT-586 a create that saw a bill no longer payable, or a different amount, is refused naming each one; nothing is created', async () => {
    const err = await refused(
      create({
        bills: [
          { billId: bill['H-1'] ?? '', amount: '999.00' },
          { billId: bill['C-1'] ?? '', amount: '300.00' },
        ],
      }),
    );
    expect(err?.code).toBe('PROPOSAL_CHANGED');
    expect(err?.changes).toEqual([
      expect.objectContaining({
        kind: 'bill',
        id: bill['H-1'],
        change: 'AMOUNT_CHANGED',
        amount: '1000.0000',
      }),
      expect.objectContaining({
        kind: 'bill',
        id: bill['C-1'],
        change: 'NOT_PAYABLE',
        reason: 'BANK_DETAILS_COOLING_OFF',
      }),
    ]);
    expect(err?.message).toMatch(/C-1/);
    const batches = await f.inTenant(
      async (trx) =>
        (await sql<{ n: number }>`SELECT count(*)::int AS n FROM app.payment_batch`.execute(trx))
          .rows[0]?.n,
    );
    expect(batches).toBe(1);
  });

  it('SS-PLAT-586 a create pays only the bills the person saw; a payable bill not seen stays for later', async () => {
    const b = await create({ bills: [{ billId: bill['H-1'] ?? '', amount: '1000.00' }] });
    expect(b.payments.map((x) => x.billId)).toEqual([bill['H-1']]);
    expect(b.total).toBe('1000.0000');
    const pr = await propose('2026-11-10');
    expect(row(pr, 'H-4')).toMatchObject({ payable: true });
    expect(row(pr, 'H-1')).toMatchObject({
      payable: false,
      reason: 'IN_LIVE_BATCH',
      batchNo: b.batchNo,
    });
  });

  it('SS-PLAT-586 a seen list with nothing payable in it is refused', async () => {
    const err = await refused(create({ bills: [] }));
    expect(err?.code).toBe('NOTHING_DUE');
  });
});
