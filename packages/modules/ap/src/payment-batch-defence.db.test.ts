/**
 * Payment batch defence in depth (T-0266, UC-06, ADR-0116, security review r14 of T-0241 L1 and
 * I1), against a real PostgreSQL as lf_app. Statements go straight at the tables so only the
 * database's guards decide:
 * - a cancellation row commits only together with its batch moving to `cancelled` (a deferred
 *   constraint trigger), and while one exists the batch is never released, given a bank file or
 *   confirmed;
 * - a payment batch row is inserted as `draft` only (release SoD and the cancellation record are
 *   never skipped by inserting a later status).
 */
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cancelPaymentBatch, createPaymentBatch, getPaymentBatch } from './payment-batches.ts';
import { seedPayablesCompany, type PayablesFixture } from './testing/payables-fixture.ts';

let f: LedgerFixture;
let p: PayablesFixture;
let apClerk = '';

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000026601');
  p = await seedPayablesCompany(f);
  apClerk = await f.addUser('ap_clerk');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

const build = async (ref: string, amount: string, day: string) => {
  const s = await p.addSupplier(`Defence ${ref} Pty Ltd`, 72);
  await p.postBill(s, ref, amount, day);
  return f.inTenant((trx) =>
    createPaymentBatch(trx, {
      companyId: f.companyId,
      id: randomUUID(),
      paymentDate: day,
      dueBy: day,
      accountId: f.acct['1010'] ?? '',
      createdBy: apClerk,
    }),
  );
};

const status = async (batchId: string) =>
  (await f.inTenant((trx) => getPaymentBatch(trx, f.companyId, batchId))).status;

const count = async (table: string, batchId: string) =>
  (
    await f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE batch_id = $1`,
      [batchId],
    )
  ).rows[0]?.n;

/** Statements in one lf_app transaction; 'ok' once it commits, else the error text. */
const raw = (...qs: ReturnType<typeof sql>[]) =>
  f
    .inTenant(async (trx) => {
      for (const q of qs) await q.execute(trx);
    })
    .then(
      () => 'ok',
      (e: unknown) => String(e),
    );

const cancellationRow = (batchId: string, before = 'draft', releases = 0) =>
  sql`INSERT INTO app.payment_batch_cancellation
        (company_id, batch_id, reason, status_before, release_count)
      VALUES (${f.companyId}::uuid, ${batchId}::uuid, 'raw', ${before}, ${releases})`;

/** Superuser, guards off: a state only a future bug could reach (a released batch with a cancellation row). */
async function forceCancellationRow(batchId: string, batchStatus: string) {
  const admin = await f.admin.connect();
  try {
    await admin.query('BEGIN');
    await admin.query(`SET LOCAL session_replication_role = replica`);
    await admin.query(`UPDATE app.payment_batch SET status = $2 WHERE id = $1`, [
      batchId,
      batchStatus,
    ]);
    await admin.query(
      `INSERT INTO app.payment_batch_cancellation
         (tenant_id, company_id, batch_id, reason, status_before, release_count)
       VALUES ($1, $2, $3, 'forced', 'draft', 0)`,
      [f.tenantId, f.companyId, batchId],
    );
    await admin.query('COMMIT');
  } finally {
    admin.release();
  }
}

describe('SS-UC06-16: a cancellation row commits only with its batch cancelled, and blocks release, bank file and confirmation', () => {
  it('SS-UC06-16 a cancellation row whose batch is still live at commit is refused; nothing is written', async () => {
    const b = await build('DF-1', '120.00', '2026-11-16');
    expect(await raw(cancellationRow(b.batchId))).toMatch(
      /must be cancelled in the same transaction as its cancellation/,
    );
    expect(await count('app.payment_batch_cancellation', b.batchId)).toBe(0);
    expect(await status(b.batchId)).toBe('draft');

    // The module's path (row, then status, one transaction) still commits.
    const c = await f.inTenant((trx) =>
      cancelPaymentBatch(trx, {
        companyId: f.companyId,
        batchId: b.batchId,
        reason: 'Supplier asked to hold the payment',
        cancelledBy: apClerk,
      }),
    );
    expect(c.status).toBe('cancelled');
    expect(await count('app.payment_batch_cancellation', b.batchId)).toBe(1);
  });

  it('SS-UC06-16 while a cancellation row exists the batch is not released (status or release row)', async () => {
    const b = await build('DF-2', '130.00', '2026-11-17');
    expect(
      await raw(
        cancellationRow(b.batchId),
        sql`UPDATE app.payment_batch SET status = 'released' WHERE id = ${b.batchId}::uuid`,
      ),
    ).toMatch(/has a recorded cancellation and cannot be released/);
    expect(
      await raw(
        cancellationRow(b.batchId),
        sql`UPDATE app.payment_batch SET status = 'partially_released' WHERE id = ${b.batchId}::uuid`,
      ),
    ).toMatch(/has a recorded cancellation and cannot be released/);
    expect(
      await raw(
        cancellationRow(b.batchId),
        sql`INSERT INTO app.payment_batch_release (company_id, batch_id) VALUES (${f.companyId}::uuid, ${b.batchId}::uuid)`,
      ),
    ).toMatch(/has a recorded cancellation and cannot be released/);
    expect(await count('app.payment_batch_release', b.batchId)).toBe(0);
    expect(await count('app.payment_batch_cancellation', b.batchId)).toBe(0);
    expect(await status(b.batchId)).toBe('draft');
  });

  it('SS-UC06-16 a released batch that (by a bug) has a cancellation row gets no bank file and no confirmation', async () => {
    const b = await build('DF-3', '140.00', '2026-11-18');
    await forceCancellationRow(b.batchId, 'released');
    expect(
      await raw(sql`INSERT INTO app.payment_batch_bank_file
                      (company_id, batch_id, format, file_name, payment_count, total)
                    VALUES (${f.companyId}::uuid, ${b.batchId}::uuid, 'aba', 'X.aba', 1, 140)`),
    ).toMatch(/has a recorded cancellation and gets no bank file/);
    expect(
      await raw(sql`INSERT INTO app.payment_batch_confirmation
                      (company_id, batch_id, entry_id, confirmed_on)
                    VALUES (${f.companyId}::uuid, ${b.batchId}::uuid, ${randomUUID()}::uuid, '2026-11-19')`),
    ).toMatch(/has a recorded cancellation and cannot be confirmed/);
    expect(await count('app.payment_batch_bank_file', b.batchId)).toBe(0);
    expect(await count('app.payment_batch_confirmation', b.batchId)).toBe(0);
  });
});

describe('SS-UC06-17: a payment batch is inserted as draft only', () => {
  it('SS-UC06-17 inserting a batch as partially released, released or cancelled is refused; draft is accepted', async () => {
    const insert = (id: string, st: string) =>
      sql`INSERT INTO app.payment_batch
            (id, company_id, batch_no, payment_date, due_by, account_id, currency, total, payment_count, status)
          VALUES (${id}::uuid, ${f.companyId}::uuid, ${`RAW-${id.slice(-8)}`}, '2026-11-20', '2026-11-20',
                  ${f.acct['1010'] ?? ''}::uuid, 'AUD', 10, 1, ${st})`;
    for (const st of ['partially_released', 'released', 'cancelled']) {
      const id = randomUUID();
      expect(await raw(insert(id, st))).toMatch(/a payment batch starts as draft, not /);
      expect(
        (
          await f.admin.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM app.payment_batch WHERE id = $1`,
            [id],
          )
        ).rows[0]?.n,
      ).toBe(0);
    }
    const id = randomUUID();
    expect(await raw(insert(id, 'draft'))).toBe('ok');
    expect(await status(id)).toBe('draft');
  });
});

describe('SS-UC06-18: a release waiting on an uncommitted cancel then sees the cancellation and is refused (two connections)', () => {
  it('SS-UC06-18 the release insert blocks on the open cancel (observed in pg_blocking_pids), then fails with "has a recorded cancellation"; no release row exists and the batch stays cancelled', async () => {
    const b = await build('DF-4', '150.00', '2026-11-19');
    let held!: (pid: number) => void;
    let commit!: () => void;
    const cancelHeld = new Promise<number>((res) => (held = res));
    const mayCommit = new Promise<void>((res) => (commit = res));
    // Session 1 (lf_app): the raw cancel (cancellation row, then status), held open.
    const cancelling = f.inTenant(async (trx) => {
      const pid = (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx)).rows[0]
        ?.pid;
      await cancellationRow(b.batchId).execute(trx);
      await sql`UPDATE app.payment_batch SET status = 'cancelled' WHERE id = ${b.batchId}::uuid`.execute(
        trx,
      );
      held(pid ?? 0);
      await mayCommit;
    });
    const cancelPid = await cancelHeld;
    // Session 2 (lf_app, a second connection): a release row for the same batch.
    let releasePid = 0;
    let settled = false;
    const releasing = f
      .inTenant(async (trx) => {
        releasePid =
          (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx)).rows[0]?.pid ??
          0;
        await sql`INSERT INTO app.payment_batch_release (company_id, batch_id)
                  VALUES (${f.companyId}::uuid, ${b.batchId}::uuid)`.execute(trx);
      })
      .then(
        () => 'ok',
        (e: unknown) => String(e),
      )
      .finally(() => {
        settled = true;
      });
    // Observed in the server: the release guard's FOR SHARE on the batch waits for the cancel.
    let blockedBy: number[] = [];
    for (let i = 0; i < 200 && !settled; i++) {
      if (releasePid) {
        blockedBy =
          (await f.admin.query<{ b: number[] }>(`SELECT pg_blocking_pids($1) AS b`, [releasePid]))
            .rows[0]?.b ?? [];
        if (blockedBy.length > 0) break;
      }
      await new Promise((res) => setTimeout(res, 25));
    }
    expect(settled).toBe(false);
    expect(blockedBy).toEqual([cancelPid]);
    commit();
    await cancelling;
    expect(await releasing).toMatch(/has a recorded cancellation and cannot be released/);
    expect(await count('app.payment_batch_release', b.batchId)).toBe(0);
    expect(await count('app.payment_batch_cancellation', b.batchId)).toBe(1);
    expect(await status(b.batchId)).toBe('cancelled');
  });
});
