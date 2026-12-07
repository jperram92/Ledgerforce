/**
 * A payment batch confirmation moved by the redirect lock policy allocates on the entry's date
 * (T-0374, DL-1455; follows T-0360 / DL-1431), against a real PostgreSQL as lf_app.
 *
 * Under `post_to_first_open_date_with_note` a GP-009 payment entry confirmed on a date in an
 * AP-locked period posts on the first open date and its open items carry that date; each payment
 * is allocated to its bill on that date (the ledger refuses an allocation dated before either open
 * item, DATE_BEFORE_DOCUMENT). The batch keeps its confirmation date.
 *
 * SS-PLAT-343 — a payment batch confirmed on a date in an AP-locked October posts on 1 November
 * and pays its bill by an allocation on 1 November.
 */
import { randomUUID } from 'node:crypto';
import {
  findPeriod,
  setPeriodSettings,
  setPeriodStatus,
  subledgerEntriesOf,
} from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approveBill, createBill, submitBill } from './bills.ts';
import { confirmPaymentBatch } from './payment-confirmation.ts';
import { createPaymentBatch, releasePaymentBatch } from './payment-batches.ts';
import { seedPayablesCompany, type PayablesFixture } from './testing/payables-fixture.ts';

let f: LedgerFixture;
let p: PayablesFixture;
let clerk = '';
let releaser = '';
let treasurer = '';
let owner = '';
let admin = '';
let billEntry = '';
let batchId = '';

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000037402');
  p = await seedPayablesCompany(f);
  clerk = await f.addUser('ap_clerk');
  releaser = await f.addUser('approver');
  treasurer = await f.addUser('approver');
  owner = await f.addUser('owner');
  admin = await f.addUser('finance_admin');
  await f.inTenant((trx) =>
    setPeriodSettings(trx, {
      settings: {
        lockDatePolicy: 'post_to_first_open_date_with_note',
        payoutUnderArLock: 'override',
      },
      setBy: owner,
      reason: 'T-0374: payment confirmation under the redirect policy',
    }),
  );
  // While October is open: a 1,100.00 bill and a released batch paying it on 20 October.
  const supplier = await p.addSupplier('Moved Supplies Pty Ltd', 74);
  const bill = await f.inTenant(async (trx) => {
    const d = await createBill(trx, {
      companyId: f.companyId,
      partyId: supplier,
      supplierRef: 'MOVED-1',
      billDate: '2026-10-03',
      dueDate: '2026-10-20',
      lines: [
        {
          accountId: f.acct['6230'] ?? '',
          description: 'Stationery',
          amount: '1000.00',
          taxCode: 'GST',
        },
      ],
    });
    await submitBill(trx, { companyId: f.companyId, billId: d.billId });
    return approveBill(trx, { companyId: f.companyId, billId: d.billId });
  });
  billEntry = bill.entryId ?? '';
  batchId = randomUUID();
  await f.inTenant((trx) =>
    createPaymentBatch(trx, {
      companyId: f.companyId,
      id: batchId,
      paymentDate: '2026-10-20',
      dueBy: '2026-10-20',
      accountId: f.acct['1010'] ?? '',
      createdBy: clerk,
    }),
  );
  await f.inTenant((trx) =>
    releasePaymentBatch(trx, { companyId: f.companyId, batchId, releasedBy: releaser }),
  );
  // October is AP-locked: an October-dated payment now posts on 2026-11-01.
  await f.inTenant(async (trx) => {
    const october = await findPeriod(trx, f.companyId, '2026-10-15');
    await setPeriodStatus(trx, {
      periodId: october?.id ?? '',
      status: 'ap_locked',
      actorId: admin,
    });
  });
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-343: a payment confirmation moved by the redirect policy allocates on the entry date', () => {
  it('SS-PLAT-343 a batch confirmed on a date in an AP-locked October posts GP-009 on 1 November and pays the bill by an allocation on 1 November; the batch keeps its confirmation date [T-0374]', async () => {
    const c = await f.inTenant((trx) =>
      confirmPaymentBatch(trx, {
        companyId: f.companyId,
        batchId,
        confirmedOn: '2026-10-21',
        confirmedBy: treasurer,
      }),
    );
    expect(c.confirmedOn).toBe('2026-10-21');
    const rows = await f.inTenant(
      async (trx) =>
        (
          await sql<{ entry_date: string; amount: string; allocation_date: string }>`
            SELECT to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date, a.amount::text,
                   to_char(a.allocation_date, 'YYYY-MM-DD') AS allocation_date
              FROM app.journal_entry e
              JOIN app.subledger_entry s ON s.entry_id = e.id
              JOIN app.allocation a ON a.from_entry_id = s.id
             WHERE e.id = ${c.entryId ?? ''}::uuid`.execute(trx)
        ).rows,
    );
    expect(rows).toEqual([
      { entry_date: '2026-11-01', amount: '1100.0000', allocation_date: '2026-11-01' },
    ]);
    const [billItem] = await f.inTenant((trx) => subledgerEntriesOf(trx, billEntry));
    expect(billItem?.openAmount).toBe('0.0000');
  });
});
