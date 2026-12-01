/**
 * Cancelling an unreleased payment batch (T-0241, UC-06, UC-11, RQ-0198, ADR-0116), against a
 * real PostgreSQL as lf_app. A draft or partially released batch is cancelled once with a reason;
 * its bills and refunds go into the next batch and a refund it held can then be cancelled
 * (T-0207). A released or confirmed batch, or one whose bank file was recorded or whose money was
 * recorded as gone, is never cancelled — by the module (NOT_CANCELLABLE) and by the database
 * (migration 0089, reserved 0092: payment_batch_guard v3, cancellation and bank-file guards).
 */
import { randomUUID } from 'node:crypto';
import {
  approveCreditNote,
  approveCustomerRefund,
  approveInvoice,
  cancelCustomerRefund,
  createCreditNote,
  createCustomerRefund,
  createDraftInvoice,
  getCustomerRefund,
  recordReceipt,
  type DocumentOutbox,
} from '@ledgerforce/ar';
import { createCompanyBankAccount } from '@ledgerforce/bank';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportPaymentBatchAba } from './aba-export.ts';
import { confirmPaymentBatch } from './payment-confirmation.ts';
import {
  cancelPaymentBatch,
  createPaymentBatch,
  getPaymentBatch,
  releasePaymentBatch,
  type PaymentBatchError,
} from './payment-batches.ts';
import {
  payablesKms,
  seedPayablesCompany,
  type PayablesFixture,
} from './testing/payables-fixture.ts';

let f: LedgerFixture;
let p: PayablesFixture;
let apClerk = '';
let arClerk = '';
let releaser = '';
let secondReleaser = '';
let refundApprover = '';
const outbox: DocumentOutbox = { publish: async () => {} };

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000024101');
  p = await seedPayablesCompany(f);
  apClerk = await f.addUser('ap_clerk');
  arClerk = await f.addUser('ar_clerk');
  releaser = await f.addUser('approver');
  secondReleaser = await f.addUser('approver');
  refundApprover = await f.addUser('approver');
  await f.inTenant((trx) =>
    createCompanyBankAccount(trx, payablesKms, f.companyId, {
      glAccountId: f.acct['1010'] ?? '',
      name: 'Operating',
      bsb: '062000',
      accountNumber: '987654321',
      accountName: 'LedgerForce Operating',
      currency: 'AUD',
      apcaUserId: '654321',
      abaUserName: 'LEDGERFORCE OPERATING',
      abaFiMnemonic: 'WBC',
    }),
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

/** A paid 1,375.00 invoice and a 220.00 credit note on `day`: the party holds a 220.00 credit. */
async function customerWithCredit(name: string, day: string) {
  const party = await p.addSupplier(name, 72, 'customer');
  const inv = await f.inTenant(async (trx) => {
    const d = await createDraftInvoice(
      trx,
      {
        companyId: f.companyId,
        partyId: party,
        issueDate: day,
        lines: [
          {
            productProfileId: p.profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
            description: 'Professional services',
            quantity: '1',
            unitPrice: '1250.00',
          },
        ],
      },
      { outbox },
    );
    return approveInvoice(trx, { companyId: f.companyId, invoiceId: d.invoiceId }, { outbox });
  });
  await f.inTenant((trx) =>
    recordReceipt(trx, {
      companyId: f.companyId,
      partyId: party,
      receiptDate: day,
      amount: '1375.00',
      method: 'eft',
      depositTo: { accountId: f.acct['1010'] ?? '' },
      idempotencyKey: `receipt-${inv.invoiceId}`,
      allocations: [{ invoiceId: inv.invoiceId, amount: '1375.00' }],
    }),
  );
  await f.inTenant(async (trx) => {
    const d = await createCreditNote(trx, {
      companyId: f.companyId,
      invoiceId: inv.invoiceId,
      issueDate: day,
      reasonCode: 'scope_reduction',
      lines: [{ invoiceLineNo: 1, amount: '200.00' }],
    });
    return approveCreditNote(trx, { companyId: f.companyId, creditNoteId: d.creditNoteId });
  });
  return party;
}

/** An approved 220.00 bank refund for a new customer with a 220.00 credit. */
async function approvedRefund(name: string, day: string) {
  const party = await customerWithCredit(name, day);
  const r = await f.inTenant((trx) =>
    createCustomerRefund(trx, {
      companyId: f.companyId,
      id: randomUUID(),
      partyId: party,
      refundDate: day,
      amount: '220.00',
      method: 'bank_batch',
      createdBy: arClerk,
    }),
  );
  await f.inTenant((trx) =>
    approveCustomerRefund(trx, {
      companyId: f.companyId,
      refundId: r.refundId,
      approvedBy: refundApprover,
    }),
  );
  return r.refundId;
}

const build = (day: string) =>
  f.inTenant((trx) =>
    createPaymentBatch(trx, {
      companyId: f.companyId,
      id: randomUUID(),
      paymentDate: day,
      dueBy: day,
      accountId: f.acct['1010'] ?? '',
      createdBy: apClerk,
    }),
  );

const release = (batchId: string, by: string) =>
  f.inTenant((trx) =>
    releasePaymentBatch(trx, { companyId: f.companyId, batchId, releasedBy: by }),
  );

const cancel = (batchId: string, reason = 'Supplier asked to hold the payment', by = apClerk) =>
  f.inTenant((trx) =>
    cancelPaymentBatch(trx, { companyId: f.companyId, batchId, reason, cancelledBy: by }),
  );

const read = (batchId: string) => f.inTenant((trx) => getPaymentBatch(trx, f.companyId, batchId));

const refusal = (pr: Promise<unknown>) =>
  pr.then(
    () => undefined,
    (e: unknown) => e as PaymentBatchError,
  );

/** A statement straight at the tables as lf_app: only the database's guards decide. */
const raw = (q: ReturnType<typeof sql>) =>
  f
    .inTenant((trx) => q.execute(trx))
    .then(
      () => 'ok',
      (e: unknown) => String(e),
    );

const cancellationRows = async (batchId: string) =>
  (
    await f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.payment_batch_cancellation WHERE batch_id = $1`,
      [batchId],
    )
  ).rows[0]?.n;

describe('SS-UC06-12: an unreleased payment batch is cancelled once and frees its bills and refunds', () => {
  it('SS-UC06-12 a draft batch is cancelled with a reason; a repeat replays; its bill goes into the next batch and its refund can be cancelled', async () => {
    const s = await p.addSupplier('Cancel Draft Freight Pty Ltd', 72);
    const bill = await p.postBill(s, 'CD-1', '300.00', '2026-11-02');
    const refundId = await approvedRefund('Cancel Draft Customer Pty Ltd', '2026-11-02');
    const b = await build('2026-11-02');
    expect(b.status).toBe('draft');
    expect(b.payments.map((x) => x.billId)).toEqual([bill]);
    expect(b.refunds.map((x) => x.refundId)).toEqual([refundId]);
    expect(b.cancellation).toBeNull();
    // While the draft batch pays it, the refund cannot be cancelled (T-0207).
    const held = await refusal(
      f.inTenant((trx) => cancelCustomerRefund(trx, { companyId: f.companyId, refundId })),
    );
    expect(held?.code).toBe('NOT_CANCELLABLE');

    const done = await cancel(b.batchId, '  Wrong payment date  ');
    expect(done).toMatchObject({
      batchId: b.batchId,
      status: 'cancelled',
      replayed: false,
      cancellation: {
        reason: 'Wrong payment date',
        statusBefore: 'draft',
        releaseCount: 0,
        cancelledBy: apClerk,
      },
    });
    expect(done.cancellation?.cancelledAt).toBeInstanceOf(Date);
    // Once: a repeat (even with another reason or by someone else) returns the stored cancel.
    const again = await cancel(b.batchId, 'Another reason', releaser);
    expect(again).toMatchObject({
      status: 'cancelled',
      replayed: true,
      cancellation: { reason: 'Wrong payment date', cancelledBy: apClerk },
    });
    expect(await cancellationRows(b.batchId)).toBe(1);
    // A cancelled batch is never released.
    expect((await refusal(release(b.batchId, releaser)))?.code).toBe('NOT_RELEASABLE');

    // The refund it held is free again: its view names no batch and it can be cancelled.
    expect(
      (await f.inTenant((trx) => getCustomerRefund(trx, f.companyId, refundId))).paymentBatch,
    ).toBeNull();
    expect(
      await f.inTenant((trx) => cancelCustomerRefund(trx, { companyId: f.companyId, refundId })),
    ).toMatchObject({ status: 'cancelled', replayed: false });

    // The bill goes into the next batch; the cancelled refund does not.
    const next = await build('2026-11-02');
    expect(next.batchId).not.toBe(b.batchId);
    expect(next.payments.map((x) => x.billId)).toEqual([bill]);
    expect(next.refunds).toEqual([]);
    expect(next.releases).toEqual([]);
  });

  it('SS-UC06-12 a partially released batch is cancelled by a releaser; the release stays as history and does not carry over; its refund goes into the next batch', async () => {
    const s = await p.addSupplier('Cancel Partial Plant Hire Pty Ltd', 72);
    const bill = await p.postBill(s, 'CP-1', '12000.00', '2026-11-04');
    const refundId = await approvedRefund('Cancel Partial Customer Pty Ltd', '2026-11-04');
    const b = await build('2026-11-04');
    expect(b.releasesRequired).toBe(2);
    const partial = await release(b.batchId, releaser);
    expect(partial.status).toBe('partially_released');

    const done = await cancel(
      b.batchId,
      'Second releaser rejected: duplicate invoice',
      secondReleaser,
    );
    expect(done).toMatchObject({
      status: 'cancelled',
      cancellation: {
        statusBefore: 'partially_released',
        releaseCount: 1,
        cancelledBy: secondReleaser,
      },
    });
    expect(done.releases.map((r) => r.releasedBy)).toEqual([releaser]);
    expect((await refusal(release(b.batchId, secondReleaser)))?.code).toBe('NOT_RELEASABLE');

    const next = await build('2026-11-04');
    expect(next.payments.map((x) => x.billId)).toEqual([bill]);
    expect(next.refunds.map((x) => x.refundId)).toEqual([refundId]);
    expect(next.status).toBe('draft');
    expect(next.releases).toEqual([]);
  });

  it('SS-UC06-12 a blank or over-long reason, or a batch of another company, is refused with nothing written', async () => {
    const s = await p.addSupplier('Cancel Reason Couriers Pty Ltd', 72);
    await p.postBill(s, 'CR-1', '40.00', '2026-11-06');
    const b = await build('2026-11-06');
    expect((await refusal(cancel(b.batchId, '   ')))?.code).toBe('INVALID_BATCH');
    expect((await refusal(cancel(b.batchId, 'x'.repeat(501))))?.code).toBe('INVALID_BATCH');
    expect((await refusal(cancel(randomUUID())))?.code).toBe('INVALID_BATCH');
    expect(await cancellationRows(b.batchId)).toBe(0);
    expect((await read(b.batchId)).status).toBe('draft');
    // 500 characters is allowed.
    expect((await cancel(b.batchId, 'y'.repeat(500))).status).toBe('cancelled');
    // Leave the bill in a live batch for the later tests.
    await build('2026-11-06');
  });
});

describe('SS-UC06-13: a batch money can still leave from, or has left from, is never cancelled', () => {
  it('SS-UC06-13 a released batch (and its bank file) and a confirmed batch are refused NOT_CANCELLABLE; the database refuses the raw moves', async () => {
    const s = await p.addSupplier('Released Office Supplies Pty Ltd', 72);
    await p.postBill(s, 'RO-1', '90.00', '2026-11-08');
    const b = await build('2026-11-08');
    await release(b.batchId, releaser);
    const e = await refusal(cancel(b.batchId));
    expect(e?.code).toBe('NOT_CANCELLABLE');
    expect(e?.message).toContain(b.batchNo);
    expect(e?.message).toMatch(/released/);

    // The ABA file is recorded (one row per file produced).
    await f.inTenant((trx) =>
      exportPaymentBatchAba(trx, payablesKms, {
        companyId: f.companyId,
        batchId: b.batchId,
        exportedBy: releaser,
      }),
    );
    const files = await f.admin.query<{ format: string; file_name: string; exported_by: string }>(
      `SELECT format, file_name, exported_by::text FROM app.payment_batch_bank_file WHERE batch_id = $1`,
      [b.batchId],
    );
    expect(files.rows).toEqual([
      { format: 'aba', file_name: `${b.batchNo}-20261108.aba`, exported_by: releaser },
    ]);
    expect((await read(b.batchId)).bankFileCount).toBe(1);

    expect(
      await raw(sql`INSERT INTO app.payment_batch_cancellation
                      (company_id, batch_id, reason, status_before, release_count)
                    VALUES (${f.companyId}::uuid, ${b.batchId}::uuid, 'raw', 'draft', 0)`),
    ).toMatch(/only a draft or partially released batch can be cancelled/);
    expect(
      await raw(
        sql`UPDATE app.payment_batch SET status = 'cancelled' WHERE id = ${b.batchId}::uuid`,
      ),
    ).toMatch(/cannot (be cancelled|move from released)/);

    await f.inTenant((trx) =>
      confirmPaymentBatch(trx, {
        companyId: f.companyId,
        batchId: b.batchId,
        confirmedOn: '2026-11-09',
        confirmedBy: releaser,
      }),
    );
    expect((await refusal(cancel(b.batchId)))?.code).toBe('NOT_CANCELLABLE');
    expect(await cancellationRows(b.batchId)).toBe(0);
  });

  it('SS-UC06-13 a bank file is recorded only for a released batch; an unreleased batch with a recorded bank file (a widened export path) is never cancelled', async () => {
    const s = await p.addSupplier('Bank File Cleaning Pty Ltd', 72);
    await p.postBill(s, 'BF-1', '12500.00', '2026-11-10');
    const b = await build('2026-11-10');
    await release(b.batchId, releaser);
    expect((await read(b.batchId)).status).toBe('partially_released');
    // The application cannot record a bank file for a batch that is not released.
    expect(
      await raw(sql`INSERT INTO app.payment_batch_bank_file
                      (company_id, batch_id, format, file_name, payment_count, total)
                    VALUES (${f.companyId}::uuid, ${b.batchId}::uuid, 'aba', 'X.aba', 1, 12500)`),
    ).toMatch(/only a released payment batch has a bank file/);
    // Simulate a file produced by a future path that bypassed that rule (superuser, guards off).
    const admin = await f.admin.connect();
    try {
      await admin.query('BEGIN');
      await admin.query(`SET LOCAL session_replication_role = replica`);
      await admin.query(
        `INSERT INTO app.payment_batch_bank_file
           (tenant_id, company_id, batch_id, format, file_name, payment_count, total)
         VALUES ($1, $2, $3, 'aba', 'PARTIAL.aba', 1, 12500)`,
        [f.tenantId, f.companyId, b.batchId],
      );
      await admin.query('COMMIT');
    } finally {
      admin.release();
    }

    const e = await refusal(cancel(b.batchId, 'Try to cancel after a file left'));
    expect(e?.code).toBe('NOT_CANCELLABLE');
    expect(e?.message).toMatch(/bank file/);
    expect(
      await raw(sql`INSERT INTO app.payment_batch_cancellation
                      (company_id, batch_id, reason, status_before, release_count)
                    VALUES (${f.companyId}::uuid, ${b.batchId}::uuid, 'raw', 'partially_released', 1)`),
    ).toMatch(/has a bank file and cannot be cancelled/);
    expect((await read(b.batchId)).status).toBe('partially_released');
    expect(await cancellationRows(b.batchId)).toBe(0);
  });

  it('SS-UC06-13 the database refuses a cancel without its cancellation row', async () => {
    const s = await p.addSupplier('Raw Cancel Signs Pty Ltd', 72);
    await p.postBill(s, 'RC-1', '55.00', '2026-11-12');
    const b = await build('2026-11-12');
    expect(
      await raw(
        sql`UPDATE app.payment_batch SET status = 'cancelled' WHERE id = ${b.batchId}::uuid`,
      ),
    ).toMatch(/needs a recorded cancellation/);
    expect((await read(b.batchId)).status).toBe('draft');
  });

  it('SS-UC06-13 a release and a cancel racing: the cancel waits for the release and is then refused', async () => {
    const s = await p.addSupplier('Race Release Joinery Pty Ltd', 72);
    await p.postBill(s, 'RR-1', '75.00', '2026-11-14');
    const b = await build('2026-11-14');
    let released!: () => void;
    let commit!: () => void;
    const releaseDone = new Promise<void>((res) => (released = res));
    const mayCommit = new Promise<void>((res) => (commit = res));
    const releasing = f.inTenant(async (trx) => {
      const v = await releasePaymentBatch(trx, {
        companyId: f.companyId,
        batchId: b.batchId,
        releasedBy: releaser,
      });
      released();
      await mayCommit;
      return v;
    });
    await releaseDone;
    const cancelling = refusal(cancel(b.batchId));
    await new Promise((res) => setTimeout(res, 300));
    commit();
    expect((await releasing).status).toBe('released');
    expect((await cancelling)?.code).toBe('NOT_CANCELLABLE');
    expect(await cancellationRows(b.batchId)).toBe(0);
  });
});
