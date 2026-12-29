/**
 * T-0124 AC-2 / T-0538 (SS-PLAT-595, RQ-0273 Q8, DL-1862), against a real PostgreSQL as lf_app:
 * a payment batch pays the bills brought over at conversion (GP-037 opening AP items) next to app
 * bills, and confirmation posts the batch's one GP-009 entry with one AP_CONTROL line per old bill,
 * memo its old number, allocated to the opening open item. The bank file and the remittance
 * advice name the item by its old bill number.
 *
 * The test lives in @ledgerforce/setup because setup already depends on @ledgerforce/ap (an AP
 * test posting an opening balance would make a package cycle).
 *
 * Data (conversion 2026-11-01, balance date 2026-10-31): Bluegum (bank details verified 48 hours
 * ago) owes B-77 $660.00 due 2026-11-07 and B-90 $440.00 due 2026-12-20, and has a debit balance
 * CN-3 $110.00 (money owed to us, never paid); Riverbend (no bank details) owes R-12 $550.00 due
 * 2026-11-10. Bluegum also has an app bill of $1,000.00 due 2026-11-20.
 */
import { randomUUID } from 'node:crypto';
import {
  batchPayments,
  confirmPaymentBatch,
  createPaymentBatch,
  exportPaymentBatchAba,
  getPaymentBatch,
  paymentProposal,
  releasePaymentBatch,
  type PaymentBatchError,
} from '@ledgerforce/ap';
import { payablesKms, seedPayablesCompany, type PayablesFixture } from '@ledgerforce/ap/testing';
import { createCompanyBankAccount } from '@ledgerforce/bank';
import { entrySeriesFor, SOURCE_TYPES } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseOpenItemsCsv, parseTrialBalanceCsv } from './opening-csv.ts';
import { postOpeningBalance, type OpeningBalanceView } from './opening-balances.ts';

const TB_CSV = [
  'account_code,account_name,debit,credit',
  '1010,Operating account,2000.00,',
  '2000,Trade creditors,,1540.00',
  '3200,Retained earnings,,460.00',
].join('\n');
const AP_CSV = [
  'party,document_no,document_date,due_date,amount,gst_amount',
  'Bluegum Supplies Pty Ltd,B-77,2026-10-08,2026-11-07,-660.00,-60.00',
  'Bluegum Supplies Pty Ltd,B-90,2026-10-20,2026-12-20,-440.00,-40.00',
  'Bluegum Supplies Pty Ltd,CN-3,2026-10-01,2026-10-20,110.00,10.00',
  'Riverbend Freight,R-12,2026-10-10,2026-11-10,-550.00,-50.00',
].join('\n');

let f: LedgerFixture;
let p: PayablesFixture;
let bluegum = '';
let riverbend = '';
let clerk = '';
let releaser = '';
let opening: OpeningBalanceView & { entryId: string };
let batchId = '';
const item = (no: string) => opening.items.find((i) => i.documentNo === no)?.id ?? `no ${no}`;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000059501');
  p = await seedPayablesCompany(f);
  clerk = await f.addUser('ap_clerk');
  releaser = await f.addUser('approver');
  await f.inTenant(async (trx) => {
    const series = [...new Set(Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)))];
    for (const [i, code] of series.entries()) {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: f.companyId, code, prefix: `O${String(i)}-` })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
  });
  bluegum = await p.addSupplier('Bluegum Supplies Pty Ltd', 48);
  riverbend = await p.addSupplier('Riverbend Freight', null);
  const r = await f.inTenant((trx) =>
    postOpeningBalance(trx, {
      companyId: f.companyId,
      conversionDate: '2026-11-01',
      trialBalance: parseTrialBalanceCsv(TB_CSV),
      items: parseOpenItemsCsv(AP_CSV, 'ap'),
      idempotencyKey: 'opening-ap-payment',
    }),
  );
  opening = { ...r, id: r.openingBalanceId };
  await p.postBill(bluegum, 'INV-500', '1000.00', '2026-11-20');
  await f.inTenant((trx) =>
    createCompanyBankAccount(trx, payablesKms, f.companyId, {
      glAccountId: f.acct['1010'] ?? '',
      name: 'Operating',
      bsb: '062000',
      accountNumber: '987654321',
      accountName: 'Northwind Operating',
      currency: 'AUD',
      apcaUserId: '654321',
      abaUserName: 'NORTHWIND OPERATING',
      abaFiMnemonic: 'WBC',
    }),
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

const create = (id: string) =>
  f.inTenant((trx) =>
    createPaymentBatch(trx, {
      companyId: f.companyId,
      id,
      paymentDate: '2026-11-30',
      dueBy: '2026-11-30',
      accountId: f.acct['1010'] ?? '',
      createdBy: clerk,
    }),
  );

describe('SS-PLAT-595 payment batches pay the bills brought over at conversion (T-0124 AC-2)', () => {
  it('SS-PLAT-595 the proposal lists the old bills by their old number, with the reason for each one that cannot be paid', async () => {
    const pr = await f.inTenant((trx) =>
      paymentProposal(trx, { companyId: f.companyId, dueBy: '2026-11-30', includeNotDue: true }),
    );
    expect(
      pr.items.filter((i) => i.kind === 'opening').map((i) => [i.number, i.payable, i.reason]),
    ).toEqual([
      ['B-77', true, null],
      ['R-12', false, 'NO_VERIFIED_BANK_DETAILS'],
      ['B-90', false, 'NOT_DUE'],
    ]);
    expect(pr).toMatchObject({ payableCount: 2, payableTotal: '1660.0000' });
  });

  it('SS-PLAT-595 the batch pays the due old bill next to the app bill, names it by its old number, and excludes the one without bank details', async () => {
    batchId = randomUUID();
    const b = await create(batchId);
    expect(b.openingItems).toEqual([
      {
        openingItemId: item('B-77'),
        documentNo: 'B-77',
        partyId: bluegum,
        amount: '660.0000',
        bankAccountId: expect.any(String) as string,
      },
    ]);
    expect(b.excludedOpeningItems).toEqual([
      {
        openingItemId: item('R-12'),
        documentNo: 'R-12',
        partyId: riverbend,
        amount: '550.0000',
        reason: 'NO_VERIFIED_BANK_DETAILS',
        payableFrom: null,
      },
    ]);
    // B-90 is not due by 2026-11-30; CN-3 is a debit balance (owed to us): neither is listed.
    expect(b.payments).toHaveLength(1);
    expect(b).toMatchObject({ total: '1660.0000', paymentCount: 2 });
  });

  it('SS-PLAT-595 the database refuses a paid line for a debit balance or another supplier, and any line once released', async () => {
    const bank = (await f.inTenant((trx) => getPaymentBatch(trx, f.companyId, batchId)))
      .openingItems[0]?.bankAccountId;
    const line = (opening_item_id: string, party_id: string, excluded = false) =>
      f.inTenant((trx) =>
        trx
          .insertInto('app.payment_batch_opening_item')
          .values({
            company_id: f.companyId,
            batch_id: batchId,
            line_no: 9,
            opening_item_id,
            party_id,
            amount: '1.00',
            bank_account_id: excluded ? null : (bank ?? null),
            excluded_reason: excluded ? 'NO_VERIFIED_BANK_DETAILS' : null,
          })
          .execute(),
      );
    await expect(line(item('CN-3'), bluegum)).rejects.toThrow(/not a bill owed to this supplier/);
    await expect(line(item('R-12'), bluegum)).rejects.toThrow(/not a bill owed to this supplier/);
    await f.inTenant((trx) =>
      releasePaymentBatch(trx, { companyId: f.companyId, batchId, releasedBy: releaser }),
    );
    await expect(line(item('B-90'), bluegum, true)).rejects.toThrow(/only while it is a draft/);
  });

  it('SS-PLAT-595 an old bill in a live batch is not paid again by the next batch', async () => {
    const err = await create(randomUUID()).then(
      () => null,
      (e: unknown) => e as PaymentBatchError,
    );
    expect(err?.code).toBe('NOTHING_DUE');
  });

  it('SS-PLAT-595 the bank file pays the old bill with its old number as the lodgement reference', async () => {
    const out = await f.inTenant((trx) =>
      exportPaymentBatchAba(trx, payablesKms, { companyId: f.companyId, batchId }),
    );
    expect(out).toMatchObject({ paymentCount: 2, total: '1660.0000' });
    const details = out.content.split('\r\n').filter((l) => l.startsWith('1'));
    expect(details).toHaveLength(2);
    // ABA detail record: amount in cents at 21–30, lodgement reference at 63–80 (1-based).
    expect(details[1]?.slice(20, 30)).toBe('0000066000');
    expect(details[1]?.slice(62, 80).trim()).toBe('B-77');
  });

  it('SS-PLAT-595 confirmation posts GP-009 with one AP_CONTROL line for the old bill, memo its number, and settles its opening open item', async () => {
    const c = await f.inTenant((trx) =>
      confirmPaymentBatch(trx, {
        companyId: f.companyId,
        batchId,
        confirmedOn: '2026-11-30',
        confirmedBy: releaser,
      }),
    );
    expect(c.openingItems).toEqual([
      { openingItemId: item('B-77'), documentNo: 'B-77', partyId: bluegum, amount: '660.0000' },
    ]);
    const lines = await f.inTenant(
      async (trx) =>
        (
          await sql<{
            code: string;
            debit: string;
            credit: string;
            party_id: string | null;
            memo: string | null;
          }>`
          SELECT a.code, l.debit::text, l.credit::text, l.party_id::text, l.memo
            FROM app.journal_line l JOIN app.account a ON a.id = l.account_id
           WHERE l.entry_id = ${c.entryId} ORDER BY l.line_no`.execute(trx)
        ).rows,
    );
    expect(lines).toEqual([
      expect.objectContaining({ code: '2000', debit: '1000.0000', party_id: bluegum }),
      { code: '2000', debit: '660.0000', credit: '0.0000', party_id: bluegum, memo: 'B-77' },
      expect.objectContaining({ code: '1010', debit: '0.0000', credit: '1660.0000' }),
    ]);
    const open = await f.inTenant(
      async (trx) =>
        (
          await sql<{ line_no: number; open: string }>`
          SELECT line_no, open_amount::text AS open FROM app.subledger_entry
           WHERE entry_id = ${opening.entryId} AND control_role = 'AP_CONTROL' ORDER BY line_no`.execute(
            trx,
          )
        ).rows,
    );
    const lineOf = (no: string) => opening.items.find((i) => i.documentNo === no)?.lineNo;
    expect(open.find((o) => o.line_no === lineOf('B-77'))?.open).toBe('0.0000');
    expect(open.find((o) => o.line_no === lineOf('B-90'))?.open).toBe('-440.0000');
    expect(open.find((o) => o.line_no === lineOf('R-12'))?.open).toBe('-550.0000');
  });

  it('SS-PLAT-595 the remittance advice lists the old bill by its old number', async () => {
    const payments = await f.inTenant(async (trx) =>
      batchPayments(trx, await getPaymentBatch(trx, f.companyId, batchId)),
    );
    expect(payments.filter((x) => x.partyId === bluegum)).toEqual([
      expect.objectContaining({ billNo: expect.stringMatching(/^BILL-/) as string }),
      expect.objectContaining({ billNo: 'B-77', supplierRef: 'B-77', amount: '660.0000' }),
    ]);
  });
});
