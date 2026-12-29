/**
 * T-0538 AC-3 (SS-PLAT-588, ADR-0153 point 3, RQ-0273 Q4, DL-1854), against a real PostgreSQL as
 * lf_app: with the date check the API always asks for, a batch is confirmed on a date that is not
 * before its final release and not after today, both in the report time zone. The batch list shows
 * when a batch was released and confirmed, and marks one released and unconfirmed for 5 days or
 * more.
 */
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { latestToday } from '@ledgerforce/shared/guards';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listPaymentBatches } from './payment-batch-read.ts';
import {
  createPaymentBatch,
  releasePaymentBatch,
  type PaymentBatchError,
} from './payment-batches.ts';
import { confirmPaymentBatch } from './payment-confirmation.ts';
import { seedPayablesCompany, type PayablesFixture } from './testing/payables-fixture.ts';

let f: LedgerFixture;
let p: PayablesFixture;
let clerk = '';
let releaser = '';
let today = '';
const shift = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000058801');
  p = await seedPayablesCompany(f);
  clerk = await f.addUser('ap_clerk');
  releaser = await f.addUser('approver');
  today =
    (
      await f.inTenant((trx) =>
        sql<{ d: string }>`
          SELECT to_char(now() AT TIME ZONE app.sod_report_timezone(), 'YYYY-MM-DD') AS d`.execute(
          trx,
        ),
      )
    ).rows[0]?.d ?? '';
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

async function releasedBatch(ref: string): Promise<string> {
  const supplier = await p.addSupplier(`Supplier ${ref}`, 72);
  await p.postBill(supplier, ref, '100.00', '2026-11-05');
  const id = randomUUID();
  await f.inTenant(async (trx) => {
    await createPaymentBatch(trx, {
      companyId: f.companyId,
      id,
      paymentDate: '2026-11-06',
      dueBy: '2026-11-06',
      accountId: f.acct['1010'] ?? '',
      createdBy: clerk,
    });
    await releasePaymentBatch(trx, { companyId: f.companyId, batchId: id, releasedBy: releaser });
  });
  return id;
}

const confirm = (batchId: string, confirmedOn: string, now?: Date) =>
  f.inTenant((trx) =>
    confirmPaymentBatch(trx, {
      companyId: f.companyId,
      batchId,
      confirmedOn,
      confirmedBy: releaser,
      checkDates: true,
      ...(now ? { now } : {}),
    }),
  );
const refused = (pr: Promise<unknown>) =>
  pr.then(
    () => null,
    (e: unknown) => e as PaymentBatchError,
  );

describe('SS-PLAT-588 confirming a batch on a real date, and batches waiting for confirmation', () => {
  it('SS-PLAT-588 a date before the release, or after today, is refused in plain words; today is accepted', async () => {
    const id = await releasedBatch('DATE-1');
    const before = await refused(confirm(id, shift(today, -1)));
    expect(before?.code).toBe('NOT_CONFIRMABLE');
    expect(before?.message).toMatch(/before it was released/);
    // "After today" is after today everywhere (UTC+14, DL-1856 / DL-1864).
    const after = await refused(confirm(id, shift(latestToday(new Date()), 1)));
    expect(after?.code).toBe('NOT_CONFIRMABLE');
    expect(after?.message).toMatch(/in the future/);
    const c = await confirm(id, today);
    expect(c).toMatchObject({ confirmedOn: today, replayed: false });
  });

  it('SS-PLAT-588 today is judged at UTC+14, so a real Australian today is never refused', async () => {
    const id = await releasedBatch('DATE-14');
    // A clock 30 days ahead at 12:00 UTC: its UTC+14 day is a day after its Sydney day.
    const now = new Date(Date.parse(`${shift(today, 30)}T12:00:00Z`));
    const latest = latestToday(now);
    expect(latest).toBe(shift(today, 31));
    const after = await refused(confirm(id, shift(latest, 1), now));
    expect(after?.message).toMatch(/in the future/);
    const c = await confirm(id, latest, now);
    expect(c).toMatchObject({ confirmedOn: latest, replayed: false });
  });

  it('SS-PLAT-588 the list shows the release and confirmation dates and marks a batch released and unconfirmed for 5 days', async () => {
    const stale = await releasedBatch('DATE-2');
    const fresh = await releasedBatch('DATE-3');
    // Backdate the stale batch's release by six days (admin, triggers off: a test-only step).
    const client = await f.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(
        `UPDATE app.payment_batch_release SET released_at = released_at - interval '6 days' WHERE batch_id = $1`,
        [stale],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const rows = await f.inTenant((trx) => listPaymentBatches(trx, f.companyId));
    const by = (id: string) => rows.find((r) => r.batchId === id);
    expect(by(stale)).toMatchObject({
      releasedAt: expect.any(Date) as Date,
      confirmedOn: null,
      daysAwaitingConfirmation: 6,
      awaitingConfirmationTooLong: true,
    });
    expect(by(fresh)).toMatchObject({
      daysAwaitingConfirmation: 0,
      awaitingConfirmationTooLong: false,
    });
    const confirmed = rows.find((r) => r.confirmedOn === today);
    expect(confirmed).toMatchObject({
      confirmedOn: today,
      daysAwaitingConfirmation: null,
      awaitingConfirmationTooLong: false,
    });
  });
});
