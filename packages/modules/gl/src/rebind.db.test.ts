/**
 * Re-binding a system role (T-0146, design §3.2: roles are re-bound, never unbound; ADR-0061)
 * against a real PostgreSQL as lf_app. A core role (app.account_system_role) and a period-end role
 * (app.account_system_role_ext) each move to another account, and app.account_role_binding shows the
 * new account. A disallowed type, an archived account or a non-postable account is refused with
 * the database's own message, and the binding is unchanged.
 *
 * SS-PLAT-537 (T-0482, T-0457 security re-review 2 L-B, DL-1746): a re-bind changes the accounts
 * the BAS reads (GST_COLLECTED, GST_PAID …), so it holds the BAS recording fence in SHARE mode. It
 * waits while a lodged BAS is being recorded, and it takes the fence as its first statement, so it
 * holds no other lock (no relation, row or advisory lock) while it waits.
 *
 * T-0482 security review 1 (DL-1769): L1 — the fence key includes the caller's tenant, so a
 * re-bind naming another tenant's company never waits for that tenant's recording: it is refused
 * at once, as a random id is. L3 — the wait is bounded: past it the re-bind is refused
 * BAS_RECORDING_IN_PROGRESS ("A BAS is being recorded; try again in a moment.").
 */
import {
  BasRecordingBusyError,
  closeBasRecordingFence,
  createDb,
  holdBasRecordingFenceWithin,
  withTenant,
  type Database,
} from '@ledgerforce/db';
import { allowCompanies, createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadChartTemplate } from './chart.ts';
import { rebindSystemRole, RebindError } from './rebind.ts';
import { auServicesSmb } from './templates.ts';

const T = '01900000-0000-7000-8000-000000014601';

let tdb: TestDatabase;
let db: Kysely<Database>;
let companyId = '';
let otherCompanyId = '';
let spareExpense = '';
let archivedExpense = '';
let headerExpense = '';
let assetAccount = '';
let otherCompanyExpense = '';

const inTenant = <R>(fn: Parameters<typeof withTenant<Database, R>>[2]) => withTenant(db, T, fn);
const boundTo = (role: string) =>
  inTenant(
    async (trx) =>
      (
        await sql<{ account_id: string }>`
          SELECT account_id::text FROM app.account_role_binding
           WHERE company_id = ${companyId} AND role = ${role}`.execute(trx)
      ).rows[0]?.account_id,
  );
const rebind = (role: string, accountId: string) =>
  inTenant((trx) => rebindSystemRole(trx, { companyId, role, accountId }));

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  db = createDb(tdb.url('lf_app'), 3);
  await inTenant((trx) =>
    trx.insertInto('app.tenant').values({ id: T, name: 'Rebind Pty Ltd' }).execute(),
  );
  await allowCompanies(tdb.admin, T); // two companies in one tenant (ADR-0150)
  await inTenant(async (trx) => {
    for (const name of ['Rebind Pty Ltd', 'Sister Pty Ltd']) {
      const c = await trx
        .insertInto('app.company')
        .values({ name, base_currency: 'AUD' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await loadChartTemplate(trx, c.id, auServicesSmb);
      if (!companyId) companyId = c.id;
      else otherCompanyId = c.id;
    }
  });
  const add = async (company: string, code: string, cols: string, vals: string) =>
    (
      await tdb.admin.query<{ id: string }>(
        `INSERT INTO app.account (tenant_id, company_id, code, name, type, subtype, normal_balance${cols})
         VALUES ($1, $2, $3, $4, 'expense', 'operating_expense', 'debit'${vals}) RETURNING id`,
        [T, company, code, `Spare ${code}`],
      )
    ).rows[0]?.id ?? '';
  spareExpense = await add(companyId, '6990', '', '');
  archivedExpense = await add(companyId, '6991', ', status', ", 'archived'");
  headerExpense = await add(companyId, '6992', ', postable', ', false');
  otherCompanyExpense = await add(otherCompanyId, '6990', '', '');
  assetAccount =
    (
      await tdb.admin.query<{ id: string }>(
        `SELECT id FROM app.account WHERE company_id = $1 AND code = '1500'`,
        [companyId],
      )
    ).rows[0]?.id ?? '';
}, 120_000);

afterAll(async () => {
  await db.destroy();
  await tdb.close();
});

describe('T-0146: re-bind a system role', () => {
  it('AC-1 a core role (ROUNDING) moves to another account; the view shows it', async () => {
    const before = await boundTo('ROUNDING');
    const r = await rebind('ROUNDING', spareExpense);
    expect(r).toMatchObject({
      role: 'ROUNDING',
      previousAccountId: before,
      accountId: spareExpense,
      changed: true,
    });
    expect(await boundTo('ROUNDING')).toBe(spareExpense);
  });

  it('AC-1 a period-end role (DEPRECIATION_EXPENSE) moves too (extended binding table)', async () => {
    const r = await rebind('DEPRECIATION_EXPENSE', spareExpense);
    expect(r.changed).toBe(true);
    expect(await boundTo('DEPRECIATION_EXPENSE')).toBe(spareExpense);
    const ext = await tdb.admin.query<{ account_id: string }>(
      `SELECT account_id::text FROM app.account_system_role_ext
        WHERE company_id = $1 AND role = 'DEPRECIATION_EXPENSE'`,
      [companyId],
    );
    expect(ext.rows[0]?.account_id).toBe(spareExpense);
  });

  it('re-binding to the account it already has changes nothing and says so', async () => {
    const r = await rebind('ROUNDING', spareExpense);
    expect(r.changed).toBe(false);
  });

  it('AC-2 a disallowed type, an archived or a non-postable account is refused; nothing changes', async () => {
    for (const [account, msg] of [
      [assetAccount, /type asset is not allowed/],
      [archivedExpense, /must stay active/],
      [headerExpense, /must be/],
    ] as const) {
      await expect(rebind('ROUNDING', account)).rejects.toMatchObject({
        code: 'REBIND_REFUSED',
        message: expect.stringMatching(msg),
      });
      expect(await boundTo('ROUNDING')).toBe(spareExpense);
    }
  });

  it('an unknown role, or an account of another company, is refused', async () => {
    await expect(rebind('NOT_A_ROLE', spareExpense)).rejects.toMatchObject({
      code: 'UNKNOWN_ROLE',
    });
    await expect(rebind('ROUNDING', otherCompanyExpense)).rejects.toBeInstanceOf(RebindError);
    await expect(rebind('ROUNDING', otherCompanyExpense)).rejects.toMatchObject({
      code: 'UNKNOWN_ACCOUNT',
    });
  });
});

describe('SS-PLAT-537: a re-bind waits for a BAS being recorded and takes the fence first [T-0482]', () => {
  it('SS-PLAT-537 the re-bind waits for the recorder, holding no other lock while it waits', async () => {
    const target =
      (
        await tdb.admin.query<{ id: string }>(
          `INSERT INTO app.account (tenant_id, company_id, code, name, type, subtype, normal_balance)
           VALUES ($1, $2, '6993', 'Spare 6993', 'expense', 'operating_expense', 'debit') RETURNING id`,
          [T, companyId],
        )
      ).rows[0]?.id ?? '';
    let release = () => {};
    let closed = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const fenced = new Promise<void>((r) => (closed = r));
    const recorder = inTenant(async (trx) => {
      await closeBasRecordingFence(trx, companyId);
      closed();
      await gate;
    });
    await fenced;
    let done = false;
    const change = rebind('ROUNDING', target).then((r) => {
      done = true;
      return r;
    });
    // Wait until the re-bind is blocked on an advisory lock (polling the catalogue, no fixed sleep
    // decides the result; the bound only stops a broken test).
    let waiter: number | undefined;
    for (let i = 0; i < 200 && waiter === undefined && !done; i++) {
      waiter = (
        await tdb.admin.query<{ pid: number }>(
          `SELECT pid FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        )
      ).rows[0]?.pid;
      if (waiter === undefined) await new Promise((r) => setTimeout(r, 25));
    }
    expect(done).toBe(false);
    expect(waiter).toBeDefined();
    // While it waits, the re-bind's session holds nothing but its own transaction id.
    const held = (
      await tdb.admin.query<{ locktype: string; relation: string | null; mode: string }>(
        `SELECT locktype, relation::regclass::text AS relation, mode FROM pg_locks
          WHERE pid = $1 AND granted AND locktype NOT IN ('virtualxid', 'transactionid')
          ORDER BY 1, 2, 3`,
        [waiter],
      )
    ).rows;
    expect(held).toEqual([]);
    expect(await boundTo('ROUNDING')).not.toBe(target);
    release();
    await recorder;
    expect(await change).toMatchObject({ role: 'ROUNDING', accountId: target, changed: true });
    expect(await boundTo('ROUNDING')).toBe(target);
  }, 60_000);
});

describe('SS-PLAT-537 security review 1: tenant-scoped fence and a bounded wait [T-0482]', () => {
  const holdRecorder = async (tenant: string, company: string) => {
    let release = () => {};
    let closed = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const fenced = new Promise<void>((r) => (closed = r));
    const recorder = withTenant(db, tenant, async (trx) => {
      await closeBasRecordingFence(trx, company);
      closed();
      await gate;
    });
    await fenced;
    return async () => {
      release();
      await recorder;
    };
  };
  const waiters = async () =>
    (
      await tdb.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      )
    ).rows[0]?.n ?? 0;

  it('SS-PLAT-537 L1: a re-bind naming a company another tenant is recording is refused at once, as a random id is', async () => {
    const T2 = '01900000-0000-7000-8000-000000014602';
    await tdb.admin.query('INSERT INTO app.tenant (id, name) VALUES ($1, $2)', [
      T2,
      'Other Pty Ltd',
    ]);
    const foreign =
      (
        await tdb.admin.query<{ id: string }>(
          `INSERT INTO app.company (tenant_id, name, base_currency) VALUES ($1, 'Other Pty Ltd', 'AUD') RETURNING id`,
          [T2],
        )
      ).rows[0]?.id ?? '';
    const release = await holdRecorder(T2, foreign);
    try {
      const outcome = await Promise.race([
        inTenant((trx) =>
          rebindSystemRole(trx, { companyId: foreign, role: 'ROUNDING', accountId: spareExpense }),
        ).then(
          () => 'bound',
          (e: unknown) => (e instanceof RebindError ? e.code : String(e)),
        ),
        // Long enough to see a wait (the refusal takes milliseconds); not a sleep deciding success.
        new Promise<string>((r) => setTimeout(() => r('waited'), 2_000)),
      ]);
      expect(outcome).toBe('UNKNOWN_ACCOUNT');
      expect(await waiters()).toBe(0);
    } finally {
      await release();
    }
  }, 60_000);

  it('SS-PLAT-537: the tenant is lower-cased in the key: an upper-case spelling meets the same fence', async () => {
    // A tenant id with hex letters, so that its two spellings differ; the fence reads no table.
    const lettered = '01900000-0000-7000-8000-0000000146ab';
    const company = '01900000-0000-7000-8000-0000000146cd';
    const release = await holdRecorder(lettered, company);
    try {
      const e = await withTenant(db, lettered, async (trx) => {
        await sql`SELECT set_config('app.tenant_id', ${lettered.toUpperCase()}, true)`.execute(trx);
        await holdBasRecordingFenceWithin(trx, company.toUpperCase(), 300);
      }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(BasRecordingBusyError);
    } finally {
      await release();
    }
  }, 60_000);

  it('SS-PLAT-537 L3: past the bounded wait the re-bind is refused BAS_RECORDING_IN_PROGRESS and nothing changes', async () => {
    const before = await boundTo('ROUNDING');
    const target = before === spareExpense ? assetAccount : spareExpense;
    const release = await holdRecorder(T, companyId);
    try {
      const e = await inTenant((trx) =>
        rebindSystemRole(trx, { companyId, role: 'ROUNDING', accountId: target, fenceWaitMs: 300 }),
      ).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RebindError);
      expect(e).toMatchObject({
        code: 'BAS_RECORDING_IN_PROGRESS',
        message: 'A BAS is being recorded; try again in a moment.',
      });
    } finally {
      await release();
    }
    expect(await boundTo('ROUNDING')).toBe(before);
  }, 60_000);
});
