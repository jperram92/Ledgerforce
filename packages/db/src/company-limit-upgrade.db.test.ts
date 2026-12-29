/**
 * T-0516 security review I-3: the company-limit migration applied to a database in which a tenant
 * already holds several active companies. Migrations run up to the one before it, the companies are
 * stored the way the code of that time could, then the migration is applied as lf_migrator: the
 * tenant gets a limit row with its present number, a tenant with one company gets none, and as
 * lf_app an UPDATE naming status still works while a further company is still refused.
 */
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from './index.ts';
import { DEFAULT_MIGRATIONS_DIR, migrate } from './migrate.ts';
import { withTenant } from './tenant.ts';
import { createTestDatabase, type TestDatabase } from './testing/test-db.ts';

let tdb: TestDatabase;
let partial = '';
let target = '';
const MANY = '01900000-0000-7000-8000-0000000c1a01';
const ONE = '01900000-0000-7000-8000-0000000c1a02';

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
  partial = mkdtempSync(join(tmpdir(), 'lf-company-limit-upgrade-'));
  const files = readdirSync(DEFAULT_MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  target = files.find((f) => f.endsWith('_platform_company_limit.sql')) ?? '';
  for (const f of files) {
    if (target && f < target) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(partial, f));
  }
}, 120_000);

afterAll(async () => {
  if (partial) rmSync(partial, { recursive: true, force: true });
  await tdb.close();
});

describe('I-3 the company-limit migration on a tenant with several companies [T-0516]', () => {
  it('backfills the present number for such a tenant only; status updates keep working', async () => {
    expect(target).not.toBe('');
    await migrateWith(partial);
    await tdb.admin.query(`INSERT INTO app.tenant (id, name) VALUES ($1, 'Many'), ($2, 'One')`, [
      MANY,
      ONE,
    ]);
    await tdb.admin.query(
      `INSERT INTO app.company (tenant_id, name, base_currency, status) VALUES
         ($1, 'M1', 'AUD', 'active'), ($1, 'M2', 'AUD', 'active'), ($1, 'M3', 'AUD', 'archived'),
         ($2, 'O1', 'AUD', 'active')`,
      [MANY, ONE],
    );

    expect(await migrateWith(DEFAULT_MIGRATIONS_DIR)).toContain(target);
    const limits = await tdb.admin.query(
      `SELECT tenant_id, max_companies FROM app.tenant_company_limit ORDER BY tenant_id`,
    );
    expect(limits.rows).toEqual([{ tenant_id: MANY, max_companies: 2 }]);
    // The migration left no tenant context behind for the migrator's session.
    const app = createDb(tdb.url('lf_app'), 1);
    try {
      await withTenant(app, MANY, (trx) =>
        sql`UPDATE app.company SET status = 'active' WHERE status = 'active'`.execute(trx),
      );
      await expect(
        withTenant(app, MANY, (trx) =>
          sql`UPDATE app.company SET status = 'active' WHERE name = 'M3'`.execute(trx),
        ),
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await app.destroy();
    }
  }, 120_000);
});
