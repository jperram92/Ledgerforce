/**
 * Allocations of AR documents moved by the redirect lock policy use the entry's date (T-0374,
 * DL-1455; follows T-0360 / DL-1431), against a real PostgreSQL as lf_app.
 *
 * Under the lock-date policy `post_to_first_open_date_with_note` the posting engine moves an entry
 * dated in a locked period to the first open date, and its open item (subledger_entry) carries
 * that date. A document that then allocates its open item on its own (earlier) date fails the
 * ledger's DATE_BEFORE_DOCUMENT check, so it could not be recorded at all. Every caller allocates
 * on the posted entry's date instead; the document keeps its own date. Allocations are not journal
 * lines, so no golden posting changes.
 *
 * Tenant: redirect policy. Every invoice, prepayment, customer credit and refund request is made
 * while October is open; October is then AR-locked and each document below is dated in October,
 * so its entry posts on 2026-11-01.
 *
 * SS-PLAT-342 — a customer receipt, a prepayment application, a bad-debt write-off and a customer
 * refund payment dated in a locked October post on 1 November and allocate on 1 November.
 * SS-PLAT-344 — an unmoved receipt in an open period allocates on its own date, as before.
 */
import { randomUUID } from 'node:crypto';
import { findPeriod, setPeriodSettings, setPeriodStatus } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import type { SeededProfiles } from '@ledgerforce/products';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  approveInvoice,
  createDraftInvoice,
  setArSettings,
  type DocumentOutbox,
} from './invoices.ts';
import { applyPrepayment, recordPrepayment } from './prepayments.ts';
import { recordReceipt } from './receipts.ts';
import { approveCustomerRefund, createCustomerRefund, payCustomerRefund } from './refunds.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';
import { writeOffInvoice } from './write-off.ts';

const outbox: DocumentOutbox = { publish: async () => {} };

let f: LedgerFixture;
let profiles: SeededProfiles;
let customers: string[] = [];
let owner = '';
let approver = '';
let admin = '';
let bank = '';

/** October invoices (issued while October is open), one per scenario. */
const inv: Record<'receipt' | 'prepayment' | 'writeOff' | 'unmoved', string> = {
  receipt: '',
  prepayment: '',
  writeOff: '',
  unmoved: '',
};
let prepaymentId = '';
let refundId = '';

async function invoice(partyId: string, issueDate: string): Promise<string> {
  return f.inTenant(async (trx) => {
    const d = await createDraftInvoice(
      trx,
      {
        companyId: f.companyId,
        partyId,
        issueDate,
        lines: [
          {
            productProfileId: profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
            description: 'Professional services',
            quantity: '1',
            unitPrice: '1000.00',
          },
        ],
      },
      { outbox },
    );
    return (
      await approveInvoice(trx, { companyId: f.companyId, invoiceId: d.invoiceId }, { outbox })
    ).invoiceId;
  });
}

const entryDateOf = (entryId: string) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{ d: string }>`
          SELECT to_char(entry_date, 'YYYY-MM-DD') AS d FROM app.journal_entry
           WHERE id = ${entryId}::uuid`.execute(trx)
      ).rows[0]?.d,
  );

/** Every allocation touching an open item of `entryId`: [amount, allocation date]. */
const allocationsOf = (entryId: string) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{ amount: string; d: string }>`
          SELECT a.amount::text, to_char(a.allocation_date, 'YYYY-MM-DD') AS d
            FROM app.allocation a
           WHERE EXISTS (SELECT 1 FROM app.subledger_entry s
                          WHERE s.entry_id = ${entryId}::uuid
                            AND s.id IN (a.from_entry_id, a.to_entry_id))
           ORDER BY a.created_at, a.id`.execute(trx)
      ).rows.map((r) => [r.amount, r.d]),
  );

const openOf = (entryId: string) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{ o: string }>`
          SELECT open_amount::text AS o FROM app.subledger_entry
           WHERE entry_id = ${entryId}::uuid ORDER BY line_no LIMIT 1`.execute(trx)
      ).rows[0]?.o,
  );

const invoiceEntry = (invoiceId: string) =>
  f.inTenant(
    async (trx) =>
      (
        await trx
          .selectFrom('app.sales_invoice')
          .select('entry_id')
          .where('id', '=', invoiceId)
          .executeTakeFirstOrThrow()
      ).entry_id ?? '',
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000037401');
  profiles = await seedBillingCompany(f);
  customers = await seedBillableCustomers(f, profiles, {
    count: 5,
    prefix: 'Moved',
    billDate: '2026-07-01',
  });
  owner = await f.addUser('owner');
  approver = await f.addUser('approver');
  admin = await f.addUser('finance_admin');
  bank = f.acct['1010'] ?? '';
  await f.inTenant(async (trx) => {
    await setArSettings(trx, f.companyId, {
      autoApprove: false,
      eclAllowanceAccountId: f.acct['1220'] ?? '',
      badDebtAccountId: f.acct['6500'] ?? '',
    });
    await setPeriodSettings(trx, {
      settings: {
        lockDatePolicy: 'post_to_first_open_date_with_note',
        payoutUnderArLock: 'override',
      },
      setBy: owner,
      reason: 'T-0374: allocations of documents moved by the redirect policy',
    });
  });

  // While October is open: the invoices, a prepayment, and a customer credit with its refund.
  inv.receipt = await invoice(customers[0] ?? '', '2026-10-05');
  inv.prepayment = await invoice(customers[1] ?? '', '2026-10-05');
  inv.writeOff = await invoice(customers[2] ?? '', '2026-10-05');
  inv.unmoved = await invoice(customers[4] ?? '', '2026-10-05');
  prepaymentId = (
    await f.inTenant((trx) =>
      recordPrepayment(trx, {
        companyId: f.companyId,
        partyId: customers[1] ?? '',
        receiptDate: '2026-10-02',
        gross: '1100.00',
        supplyType: 'progressive_periodic',
        depositTo: { accountId: bank },
        idempotencyKey: 'moved-prepayment',
      }),
    )
  ).prepaymentId;
  // An unallocated receipt: the customer holds a 220.00 credit, refunded by bank batch.
  await f.inTenant((trx) =>
    recordReceipt(trx, {
      companyId: f.companyId,
      partyId: customers[3] ?? '',
      receiptDate: '2026-10-08',
      amount: '220.00',
      method: 'eft',
      depositTo: { accountId: bank },
      idempotencyKey: 'moved-credit',
      allocations: [],
    }),
  );
  refundId = randomUUID();
  await f.inTenant((trx) =>
    createCustomerRefund(trx, {
      companyId: f.companyId,
      id: refundId,
      partyId: customers[3] ?? '',
      refundDate: '2026-10-15',
      amount: '220.00',
      method: 'bank_batch',
    }),
  );
  await f.inTenant((trx) =>
    approveCustomerRefund(trx, { companyId: f.companyId, refundId, approvedBy: approver }),
  );

  // October is AR-locked: every October-dated AR document now posts on 2026-11-01.
  await f.inTenant(async (trx) => {
    const october = await findPeriod(trx, f.companyId, '2026-10-15');
    await setPeriodStatus(trx, {
      periodId: october?.id ?? '',
      status: 'ar_locked',
      actorId: admin,
    });
  });
}, 240_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-342: AR documents moved by the redirect policy allocate on the entry date', () => {
  it('SS-PLAT-342 a receipt dated in a locked October posts on 1 November and is allocated to its invoice on 1 November; the receipt keeps its own date [T-0374]', async () => {
    const r = await f.inTenant((trx) =>
      recordReceipt(trx, {
        companyId: f.companyId,
        partyId: customers[0] ?? '',
        receiptDate: '2026-10-20',
        amount: '1100.00',
        method: 'eft',
        depositTo: { accountId: bank },
        idempotencyKey: 'moved-receipt',
        allocations: [{ invoiceId: inv.receipt, amount: '1100.00' }],
      }),
    );
    const stored = await f.inTenant(
      async (trx) =>
        (
          await sql<{ d: string }>`
            SELECT to_char(receipt_date, 'YYYY-MM-DD') AS d FROM app.customer_receipt
             WHERE id = ${r.receiptId}::uuid`.execute(trx)
        ).rows[0]?.d,
    );
    expect(stored).toBe('2026-10-20');
    expect(await entryDateOf(r.entryId)).toBe('2026-11-01');
    expect(await allocationsOf(r.entryId)).toEqual([['1100.0000', '2026-11-01']]);
    expect(await openOf(await invoiceEntry(inv.receipt))).toBe('0.0000');
  });

  it('SS-PLAT-342 a prepayment applied on a date in a locked October posts on 1 November and is allocated to the invoice on 1 November [T-0374]', async () => {
    const applied = await f.inTenant((trx) =>
      applyPrepayment(trx, {
        companyId: f.companyId,
        prepaymentId,
        invoiceId: inv.prepayment,
        applicationDate: '2026-10-20',
      }),
    );
    expect(applied.unappliedNet).toBe('0.0000');
    const entry = await f.inTenant(
      async (trx) =>
        (
          await sql<{ id: string }>`
            SELECT id::text FROM app.journal_entry
             WHERE company_id = ${f.companyId} AND source_type = 'ar_prepayment_application'
               AND source_id = ${prepaymentId}`.execute(trx)
        ).rows[0]?.id ?? '',
    );
    expect(await entryDateOf(entry)).toBe('2026-11-01');
    expect(await allocationsOf(entry)).toEqual([['1100.0000', '2026-11-01']]);
    expect(await openOf(await invoiceEntry(inv.prepayment))).toBe('0.0000');
  });

  it('SS-PLAT-342 a bad-debt write-off dated in a locked October posts on 1 November and closes the invoice by an allocation on 1 November [T-0374]', async () => {
    const w = await f.inTenant((trx) =>
      writeOffInvoice(trx, {
        companyId: f.companyId,
        invoiceId: inv.writeOff,
        writeOffDate: '2026-10-20',
        reason: 'Customer in liquidation',
      }),
    );
    expect(w.gross).toBe('1100.0000');
    expect(await entryDateOf(w.entryId)).toBe('2026-11-01');
    expect(await allocationsOf(w.entryId)).toEqual([['1100.0000', '2026-11-01']]);
    expect(await openOf(await invoiceEntry(inv.writeOff))).toBe('0.0000');
  });

  it('SS-PLAT-342 a customer refund paid on a date in a locked October posts on 1 November and clears the credit by an allocation on 1 November [T-0374]', async () => {
    const paid = await f.inTenant((trx) =>
      payCustomerRefund(trx, {
        companyId: f.companyId,
        refundId,
        paidOn: '2026-10-20',
        bankAccountId: bank,
      }),
    );
    expect(paid.status).toBe('paid');
    const entryId = paid.entryId ?? '';
    expect(await entryDateOf(entryId)).toBe('2026-11-01');
    expect(await allocationsOf(entryId)).toEqual([['220.0000', '2026-11-01']]);
    expect(await openOf(entryId)).toBe('0.0000');
  });
});

describe('SS-PLAT-344: unmoved documents allocate on their own date', () => {
  it('SS-PLAT-344 a receipt dated in an open November allocates on its own date, as before [T-0374]', async () => {
    const r = await f.inTenant((trx) =>
      recordReceipt(trx, {
        companyId: f.companyId,
        partyId: customers[4] ?? '',
        receiptDate: '2026-11-10',
        amount: '1100.00',
        method: 'eft',
        depositTo: { accountId: bank },
        idempotencyKey: 'unmoved-receipt',
        allocations: [{ invoiceId: inv.unmoved, amount: '1100.00' }],
      }),
    );
    expect(await entryDateOf(r.entryId)).toBe('2026-11-10');
    expect(await allocationsOf(r.entryId)).toEqual([['1100.0000', '2026-11-10']]);
  });
});
