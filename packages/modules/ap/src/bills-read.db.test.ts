/**
 * Bill read models (T-0086 behaviour, tested at module level by T-0128) against a real PostgreSQL
 * as lf_app: coding options follow createBill's rules, the list and detail show supplier, state
 * and who did what, and the journal view is the engine preview for a draft and the posted entry
 * once approved (GP-008 amounts: net 2,500.00, GST 250.00, gross 2,750.00).
 */
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { billCodingOptions, billJournalView, getBillDetail, listBills } from './bills-read.ts';
import { approveBill, createBill, submitBill, type BillError } from './bills.ts';
import { seedPayablesCompany, type PayablesFixture } from './testing/payables-fixture.ts';

let f: LedgerFixture;
let p: PayablesFixture;
let supplier = '';
let clerk = '';
let approver = '';

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000012801');
  p = await seedPayablesCompany(f);
  supplier = await p.addSupplier('Stationery Wholesale Pty Ltd', null);
  await f.inTenant((trx) =>
    trx
      .updateTable('app.party')
      .set({ trading_name: 'Stationery Co' })
      .where('id', '=', supplier)
      .execute(),
  );
  clerk = await f.addUser('ap_clerk');
  approver = await f.addUser('approver');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

const refusal = (pr: Promise<unknown>) =>
  pr.then(
    () => undefined,
    (e: unknown) => e as BillError,
  );

const gp008Lines = () => [
  {
    accountId: f.acct['6230'] ?? '',
    description: 'Stationery and consumables',
    amount: '500.00',
    taxCode: 'GST',
  },
  { accountId: f.acct['1500'] ?? '', description: 'Laptop', amount: '2000.00', taxCode: 'GST-CAP' },
];

const draft = (ref: string, billDate: string, createdBy?: string) =>
  f.inTenant((trx) =>
    createBill(trx, {
      companyId: f.companyId,
      partyId: supplier,
      supplierRef: ref,
      billDate,
      dueDate: '2026-11-30',
      ...(createdBy ? { createdBy } : {}),
      lines: gp008Lines(),
    }),
  );

describe('billCodingOptions [T-0128]', () => {
  it('offers active suppliers, postable non-control expense/asset accounts and tax codes in force', async () => {
    const inactive = await p.addSupplier('Former Supplier Pty Ltd', null);
    await f.inTenant((trx) =>
      trx
        .updateTable('app.party_role')
        .set({ active: false })
        .where('party_id', '=', inactive)
        .execute(),
    );
    const o = await f.inTenant((trx) =>
      billCodingOptions(trx, { companyId: f.companyId.toUpperCase(), date: '2026-11-03' }),
    );
    expect(o.suppliers).toContainEqual({ id: supplier, name: 'Stationery Co' });
    expect(o.suppliers.map((s) => s.id)).not.toContain(inactive);
    const codes = o.accounts.map((a) => a.code);
    expect(codes).toEqual(expect.arrayContaining(['6230', '1500']));
    // Control accounts are never offered: AP control (2000), and the asset control accounts
    // (e.g. AR control) that the type filter alone would let through.
    expect(codes).not.toContain('2000');
    const assetControls = await f.inTenant((trx) =>
      trx
        .selectFrom('app.account')
        .select('code')
        .where('company_id', '=', f.companyId)
        .where('is_control', '=', true)
        .where('type', 'in', ['expense', 'asset'])
        .where('status', '=', 'active')
        .where('postable', '=', true)
        .execute(),
    );
    expect(assetControls.length).toBeGreaterThan(0);
    for (const c of assetControls) expect(codes).not.toContain(c.code);
    expect(o.accounts.every((a) => a.type === 'expense' || a.type === 'asset')).toBe(true);
    expect([...codes]).toEqual([...codes].sort());
    expect(o.taxCodes.map((t) => t.code)).toEqual(
      expect.arrayContaining(['GST', 'GST-CAP', 'GST-FREE']),
    );
    expect(o.taxCodes.find((t) => t.code === 'GST')?.rate).toMatch(/^0\.10*$/);
  });

  it('offers no tax code on a date before any is in force', async () => {
    const o = await f.inTenant((trx) =>
      billCodingOptions(trx, { companyId: f.companyId, date: '1900-01-01' }),
    );
    expect(o.taxCodes).toEqual([]);
  });
});

describe('listBills and getBillDetail [T-0128]', () => {
  it('lists drafts, submitted drafts and posted bills newest first with the supplier name', async () => {
    const a = await draft('RD-1', '2026-11-03', clerk);
    const b = await draft('RD-2', '2026-11-04', clerk);
    await f.inTenant((trx) =>
      submitBill(trx, { companyId: f.companyId, billId: b.billId, submittedBy: clerk }),
    );
    const list = await f.inTenant((trx) => listBills(trx, f.companyId.toUpperCase()));
    const ra = list.find((r) => r.id === a.billId);
    const rb = list.find((r) => r.id === b.billId);
    expect(ra).toMatchObject({
      status: 'draft',
      awaitingApproval: false,
      billNo: null,
      supplierName: 'Stationery Co',
      supplierRef: 'RD-1',
      billDate: '2026-11-03',
      dueDate: '2026-11-30',
      gross: '2750.0000',
    });
    expect(rb).toMatchObject({ status: 'draft', awaitingApproval: true });
    // Newest bill date first.
    expect(list.findIndex((r) => r.id === b.billId)).toBeLessThan(
      list.findIndex((r) => r.id === a.billId),
    );
  });

  it('shows the lines and who entered, submitted and approved a posted bill', async () => {
    const d = await draft('RD-3', '2026-11-05', clerk);
    await f.inTenant(async (trx) => {
      await submitBill(trx, { companyId: f.companyId, billId: d.billId, submittedBy: clerk });
      await approveBill(trx, { companyId: f.companyId, billId: d.billId, approvedBy: approver });
    });
    const x = await f.inTenant((trx) =>
      getBillDetail(trx, { companyId: f.companyId.toUpperCase(), billId: d.billId }),
    );
    expect(x).toMatchObject({
      id: d.billId,
      status: 'posted',
      awaitingApproval: false,
      billNo: expect.stringMatching(/^BILL-/),
      currency: 'AUD',
      net: '2500.0000',
      tax: '250.0000',
      gross: '2750.0000',
      entryId: expect.any(String),
    });
    expect(x.lines).toEqual([
      expect.objectContaining({
        lineNo: 1,
        accountCode: '6230',
        taxCode: 'GST',
        amount: '500.0000',
        net: '500.0000',
        tax: '50.0000',
        gross: '550.0000',
      }),
      expect.objectContaining({
        lineNo: 2,
        accountCode: '1500',
        taxCode: 'GST-CAP',
        amount: '2000.0000',
        net: '2000.0000',
        tax: '200.0000',
        gross: '2200.0000',
      }),
    ]);
    expect(x.entered).toMatchObject({ userId: clerk, name: expect.stringMatching(/^ap_clerk /) });
    expect(x.submitted).toMatchObject({ userId: clerk, name: x.entered.name });
    expect(x.approved).toMatchObject({
      userId: approver,
      name: expect.stringMatching(/^approver /),
    });
    expect(x.approved?.at).toBeInstanceOf(Date);
  });

  it('a draft entered by a service without a user shows LedgerForce and no submit or approval', async () => {
    const d = await draft('RD-4', '2026-11-06');
    const x = await f.inTenant((trx) =>
      getBillDetail(trx, { companyId: f.companyId, billId: d.billId }),
    );
    expect(x.entered).toMatchObject({ userId: null, name: 'LedgerForce' });
    expect(x.submitted).toBeNull();
    expect(x.approved).toBeNull();
    expect(x.lines.map((l) => [l.net, l.tax, l.gross])).toEqual([
      [null, null, null],
      [null, null, null],
    ]);
  });

  it('refuses a bill that is not in the company with INVALID_BILL', async () => {
    const e = await refusal(
      f.inTenant((trx) => getBillDetail(trx, { companyId: f.companyId, billId: randomUUID() })),
    );
    expect(e?.code).toBe('INVALID_BILL');
  });
});

describe('billJournalView [T-0128]', () => {
  it('a draft shows the engine preview of GP-008, not posted, with account names', async () => {
    const d = await draft('RJ-1', '2026-11-07', clerk);
    const v = await f.inTenant((trx) =>
      billJournalView(trx, { companyId: f.companyId.toUpperCase(), billId: d.billId }),
    );
    expect(v).toMatchObject({
      posted: false,
      entryNo: null,
      entryDate: '2026-11-07',
      requestedDate: '2026-11-07',
      redirected: false,
      baseCurrency: 'AUD',
      total: '2750.0000',
    });
    expect(v.lines.map((l) => [l.accountCode, l.debit, l.credit])).toEqual([
      ['6230', '500.0000', '0.0000'],
      ['1500', '2000.0000', '0.0000'],
      ['1820', '250.0000', '0.0000'],
      ['2000', '0.0000', '2750.0000'],
    ]);
    expect(v.lines.every((l) => l.accountName !== '' && l.accountType !== '')).toBe(true);
    expect(v.lines[3]?.partyId).toBe(supplier);
  });

  it('a posted bill shows its posted entry with the same lines and total', async () => {
    const d = await draft('RJ-2', '2026-11-08', clerk);
    const posted = await f.inTenant(async (trx) => {
      await submitBill(trx, { companyId: f.companyId, billId: d.billId });
      return approveBill(trx, { companyId: f.companyId, billId: d.billId });
    });
    const v = await f.inTenant((trx) =>
      billJournalView(trx, { companyId: f.companyId, billId: d.billId }),
    );
    expect(v).toMatchObject({
      posted: true,
      entryDate: '2026-11-08',
      requestedDate: '2026-11-08',
      redirected: false,
      baseCurrency: 'AUD',
      total: '2750.0000',
    });
    expect(posted.entryId).not.toBeNull();
    expect(v.lines.map((l) => [l.accountCode, l.debit, l.credit])).toEqual([
      ['6230', '500.0000', '0.0000'],
      ['1500', '2000.0000', '0.0000'],
      ['1820', '250.0000', '0.0000'],
      ['2000', '0.0000', '2750.0000'],
    ]);
    expect(v.lines.map((l) => l.accountType)).toEqual(['expense', 'asset', 'asset', 'liability']);
  });

  it('refuses a bill that is not in the company with INVALID_BILL', async () => {
    const e = await refusal(
      f.inTenant((trx) => billJournalView(trx, { companyId: f.companyId, billId: randomUUID() })),
    );
    expect(e?.code).toBe('INVALID_BILL');
  });
});
