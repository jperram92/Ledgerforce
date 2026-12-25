/**
 * T-0496 (RQ-0263, DL-1752..DL-1754): the migration that dates payout failures in the bank's time
 * zone, applied to a database that already holds bank accounts. Migrations run up to the one before
 * it, a bank account is stored the way the code of that time stored it, then the migration is
 * applied as lf_migrator: the row keeps every value, reads the default statement zone
 * Australia/Sydney, every constraint is validated, failures get a nullable `failed_at` (so a
 * failure recorded before keeps its stored date) and the shared function is callable by lf_app.
 *
 * SS-PLAT-542 (upgrade) — existing bank accounts and failures survive unchanged.
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, migrate } from './migrate.ts';
import { createTestDatabase, type TestDatabase } from './testing/test-db.ts';

let tdb: TestDatabase;
let partial = '';
/** The migration under test: the first one that defines the shared bank-date function. */
let target = '';
const T = '01900000-0000-7000-8000-000000049611';
const C = '01900000-0000-7000-8000-000000049612';
const A = '01900000-0000-7000-8000-000000049613';
const B = '01900000-0000-7000-8000-000000049614';

async function migrateWith(dir: string): Promise<string[]> {
  const m = new pg.Client({ connectionString: tdb.url('lf_migrator') });
  await m.connect();
  try {
    return (await migrate(m, { dir })).applied;
  } finally {
    await m.end();
  }
}

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: false });
  partial = mkdtempSync(join(tmpdir(), 'lf-bank-date-upgrade-'));
  const files = readdirSync(DEFAULT_MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  target = files.find((f) => f.endsWith('_bank_payout_failure_bank_date.sql')) ?? '';
  for (const f of files) {
    if (target && f < target) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(partial, f));
  }
}, 120_000);

afterAll(async () => {
  if (partial) rmSync(partial, { recursive: true, force: true });
  await tdb.close();
});

describe('SS-PLAT-542 the bank-date migration on a database with bank accounts [T-0496]', () => {
  it('SS-PLAT-542 a bank account stored before is unchanged and dates in Australia/Sydney; failures get a nullable instant', async () => {
    expect(target).not.toBe('');
    await migrateWith(partial);
    await tdb.admin.query(`INSERT INTO app.tenant (id, name) VALUES ($1, 'Upgrade')`, [T]);
    await tdb.admin.query(
      `INSERT INTO app.company (id, tenant_id, name, base_currency) VALUES ($1, $2, 'Upgrade Co', 'AUD')`,
      [C, T],
    );
    await tdb.admin.query(
      `INSERT INTO app.account (id, tenant_id, company_id, code, name, type, subtype, normal_balance)
       VALUES ($1, $2, $3, '1010', 'Operating', 'asset', 'bank', 'debit')`,
      [A, T, C],
    );
    await tdb.admin.query(
      `INSERT INTO app.bank_account
         (id, tenant_id, company_id, gl_account_id, name, currency, bsb, account_name,
          account_number_last3, account_number_ct, account_number_iv, account_number_tag,
          dek_wrapped, kek_id, enc_version)
       VALUES ($1, $2, $3, $4, 'Operating', 'AUD', '062-000', 'Upgrade Co', '678', $5, $6, $7, $8,
               'k1', 1)`,
      [B, T, C, A, randomBytes(8), randomBytes(12), randomBytes(16), randomBytes(60)],
    );
    const snapshot = async () =>
      (
        await tdb.admin.query<Record<string, unknown>>(
          `SELECT id, name, bsb, account_number_ct, created_at FROM app.bank_account`,
        )
      ).rows;
    const before = await snapshot();

    expect(await migrateWith(DEFAULT_MIGRATIONS_DIR)).toContain(target);
    expect(await snapshot()).toEqual(before);
    const zone = await tdb.admin.query<{ statement_timezone: string }>(
      `SELECT statement_timezone FROM app.bank_account WHERE id = $1`,
      [B],
    );
    expect(zone.rows).toEqual([{ statement_timezone: 'Australia/Sydney' }]);
    // T-0500 (0121, SS-PLAT-558): an existing account keeps Sydney and is not confirmed; nothing
    // changes by itself.
    const confirmed = await tdb.admin.query(
      `SELECT statement_timezone_set_by, statement_timezone_confirmed_at FROM app.bank_account
        WHERE id = $1`,
      [B],
    );
    expect(confirmed.rows).toEqual([
      { statement_timezone_set_by: null, statement_timezone_confirmed_at: null },
    ]);
    const col = await tdb.admin.query<{ data_type: string; is_nullable: string }>(
      `SELECT data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'app' AND table_name = 'stripe_payout_failure' AND column_name = 'failed_at'`,
    );
    expect(col.rows).toEqual([{ data_type: 'timestamp with time zone', is_nullable: 'YES' }]);
    const notValid = await tdb.admin.query(
      `SELECT conname FROM pg_constraint
        WHERE conrelid IN ('app.bank_account'::regclass, 'app.stripe_payout_failure'::regclass)
          AND NOT convalidated`,
    );
    expect(notValid.rows).toEqual([]);
    const can = await tdb.admin.query<{ ok: boolean }>(
      `SELECT has_function_privilege('lf_app',
         'app.payout_failure_bank_date(date, timestamptz, date, uuid)', 'EXECUTE') AS ok`,
    );
    expect(can.rows).toEqual([{ ok: true }]);
  }, 120_000);
});
