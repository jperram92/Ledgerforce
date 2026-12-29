/**
 * Payment-batch read models (T-0153 behaviour, tested at module level by T-0128) against a real
 * PostgreSQL as lf_app: the list carries counts, exclusions and the releases needed, and the
 * names a batch view shows mask each payee account to its last 3 characters (design §6.6).
 */
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listPaymentBatches, paymentBatchNames } from './payment-batch-read.ts';
import {
  createPaymentBatch,
  getPaymentBatch,
  releasePaymentBatch,
  type PaymentBatchView,
} from './payment-batches.ts';
import { seedPayablesCompany, type PayablesFixture } from './testing/payables-fixture.ts';

let f: LedgerFixture;
let p: PayablesFixture;
let clerk = '';
let releaserA = '';

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000012802');
  p = await seedPayablesCompany(f);
  clerk = await f.addUser('ap_clerk');
  releaserA = await f.addUser('approver');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

const build = (dueBy: string) =>
  f.inTenant((trx) =>
    createPaymentBatch(trx, {
      companyId: f.companyId,
      id: randomUUID(),
      paymentDate: dueBy,
      dueBy,
      accountId: f.acct['1010'] ?? '',
      createdBy: clerk,
    }),
  );

describe('listPaymentBatches [T-0128]', () => {
  it('is empty for a company without batches', async () => {
    expect(await f.inTenant((trx) => listPaymentBatches(trx, f.companyId))).toEqual([]);
  });

  it('lists batches newest first with payment, exclusion and release counts', async () => {
    const paid = await p.addSupplier('Paid Supplier Pty Ltd', 48);
    const cooling = await p.addSupplier('Cooling Supplier Pty Ltd', 2);
    await p.postBill(paid, 'L-1', '120.50', '2026-11-06');
    await p.postBill(cooling, 'L-2', '80.00', '2026-11-06');
    const small = await build('2026-11-06');

    const big = await p.addSupplier('Big Supplier Pty Ltd', 48);
    await p.postBill(big, 'L-3', '25000.00', '2026-11-13');
    const large = await build('2026-11-13');
    await f.inTenant((trx) =>
      releasePaymentBatch(trx, {
        companyId: f.companyId,
        batchId: large.batchId,
        releasedBy: releaserA,
      }),
    );

    const rows = await f.inTenant((trx) => listPaymentBatches(trx, f.companyId.toUpperCase()));
    expect(rows.map((r) => r.batchId)).toEqual([large.batchId, small.batchId]);
    expect(rows[1]).toMatchObject({
      batchNo: small.batchNo,
      status: 'draft',
      paymentDate: '2026-11-06',
      total: '120.5000',
      paymentCount: 1,
      excludedCount: 1,
      releasesRequired: 1,
      releaseCount: 0,
      createdByName: expect.stringMatching(/^ap_clerk /),
    });
    expect(rows[0]).toMatchObject({
      status: 'partially_released',
      total: '25000.0000',
      paymentCount: 1,
      // The cooling-off bill L-2 is still due, so the later batch excludes it again.
      excludedCount: 1,
      releasesRequired: 2,
      releaseCount: 1,
    });
    expect(rows[0]?.createdAt).toBeInstanceOf(Date);
  });
});

describe('paymentBatchNames [T-0128]', () => {
  it('names parties, bills and people and masks payee accounts to the last 3 characters', async () => {
    const s = await p.addSupplier('Named Supplier Pty Ltd', 48);
    const none = await p.addSupplier('No Bank Pty Ltd', null);
    const billPaid = await p.postBill(s, 'N-1', '10.00', '2026-11-20');
    const billExcluded = await p.postBill(none, 'N-2', '20.00', '2026-11-20');
    const b = await build('2026-11-20');
    await f.inTenant((trx) =>
      releasePaymentBatch(trx, {
        companyId: f.companyId,
        batchId: b.batchId,
        releasedBy: releaserA,
      }),
    );
    const view = await f.inTenant((trx) => getPaymentBatch(trx, f.companyId, b.batchId));
    const n = await f.inTenant((trx) => paymentBatchNames(trx, view));

    expect(n.parties.get(s)).toBe('Named Supplier Pty Ltd');
    expect(n.parties.get(none)).toBe('No Bank Pty Ltd');
    expect(n.bills.get(billPaid)).toMatch(/^BILL-/);
    expect(n.bills.get(billExcluded)).toMatch(/^BILL-/);
    const acct = n.accounts.get(view.payments[0]?.bankAccountId ?? '');
    expect(acct?.bsb).toBe('062-000');
    expect(acct?.accountNumber).toMatch(/^\*\*\*\d{3}$/);
    expect(n.users.get(clerk)).toMatch(/^ap_clerk /);
    expect(n.users.get(releaserA)).toMatch(/^approver /);
  });

  it('a view that refers to nothing names nothing', async () => {
    const empty: PaymentBatchView = {
      batchId: randomUUID(),
      batchNo: 'PB-X',
      status: 'draft',
      paymentDate: '2026-11-30',
      accountId: f.acct['1010'] ?? '',
      total: '0.0000',
      paymentCount: 0,
      releasesRequired: 1,
      releases: [],
      payments: [],
      excluded: [],
      openingItems: [],
      excludedOpeningItems: [],
      refunds: [],
      excludedRefunds: [],
      createdBy: null,
      confirmation: null,
      cancellation: null,
      bankFileCount: 0,
      replayed: false,
    };
    const n = await f.inTenant((trx) => paymentBatchNames(trx, empty));
    expect([n.parties.size, n.bills.size, n.accounts.size, n.users.size]).toEqual([0, 0, 0, 0]);
  });

  it('names customer-refund payees, masks their accounts and names who cancelled the batch', async () => {
    const paidCustomer = await p.addSupplier('Refunded Customer Pty Ltd', 48, 'customer');
    const coolingCustomer = await p.addSupplier('Cooling Customer Pty Ltd', 2, 'customer');
    const canceller = await f.addUser('finance_admin');
    const account = await f.inTenant((trx) =>
      trx
        .selectFrom('app.party_bank_account')
        .select(['id', 'account_number_last3'])
        .where('party_id', '=', paidCustomer)
        .executeTakeFirstOrThrow(),
    );
    const view: PaymentBatchView = {
      batchId: randomUUID(),
      batchNo: 'PB-R',
      status: 'cancelled',
      paymentDate: '2026-11-30',
      accountId: f.acct['1010'] ?? '',
      total: '15.0000',
      paymentCount: 1,
      releasesRequired: 1,
      releases: [],
      payments: [],
      excluded: [],
      openingItems: [],
      excludedOpeningItems: [],
      refunds: [
        {
          refundId: randomUUID(),
          refundNo: 'RF-1',
          partyId: paidCustomer,
          amount: '15.0000',
          bankAccountId: account.id,
        },
      ],
      excludedRefunds: [
        {
          refundId: randomUUID(),
          refundNo: 'RF-2',
          partyId: coolingCustomer,
          amount: '9.0000',
          reason: 'BANK_DETAILS_COOLING_OFF',
          payableFrom: new Date(),
        },
      ],
      createdBy: null,
      confirmation: null,
      cancellation: {
        reason: 'Wrong payment date',
        statusBefore: 'draft',
        releaseCount: 0,
        cancelledBy: canceller,
        cancelledAt: new Date(),
      },
      bankFileCount: 0,
      replayed: false,
    };
    const n = await f.inTenant((trx) => paymentBatchNames(trx, view));
    expect(Object.fromEntries(n.parties)).toEqual({
      [paidCustomer]: 'Refunded Customer Pty Ltd',
      [coolingCustomer]: 'Cooling Customer Pty Ltd',
    });
    expect(n.bills.size).toBe(0);
    expect(Object.fromEntries(n.accounts)).toEqual({
      [account.id]: { bsb: '062-000', accountNumber: `***${account.account_number_last3}` },
    });
    expect([...n.users.keys()]).toEqual([canceller]);
    expect(n.users.get(canceller)).toMatch(/^finance_admin /);
  });
});
