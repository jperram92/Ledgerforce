/**
 * SS-PLAT-575: one active company per tenant, held by the database (T-0516, ADR-0150 decision 5,
 * DL-1821, migration platform_company_limit). Checked as lf_app inside tenant transactions; the
 * limit table is written by the admin role only, as Phase 2 and fixtures would.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type Kysely, type Transaction } from 'kysely';
import { createDb } from './index.ts';
import type { Database } from './schema.ts';
import { withTenant } from './tenant.ts';
import { createTestDatabase, type TestDatabase } from './testing/index.ts';

const A = '01900000-0000-7000-8000-00000000c1a1';
const B = '01900000-0000-7000-8000-00000000c1b2';
const C = '01900000-0000-7000-8000-00000000c1c3';
let tdb: TestDatabase;
let db: Kysely<Database>;
let db2: Kysely<Database>;
const inTenant = <R>(t: string, fn: (trx: Transaction<Database>) => Promise<R>, on = db) =>
  withTenant(on, t, fn);
const addCompany = (t: string, name: string, on = db) =>
  inTenant(
    t,
    (trx) =>
      trx
        .insertInto('app.company')
        .values({ name, base_currency: 'AUD' })
        .returning('id')
        .executeTakeFirstOrThrow()
        .then((r) => r.id),
    on,
  );

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  db = createDb(tdb.url('lf_app'), 2);
  db2 = createDb(tdb.url('lf_app'), 2);
  for (const [t, name] of [
    [A, 'Alpha Pty Ltd'],
    [B, 'Beta Pty Ltd'],
    [C, 'Gamma Pty Ltd'],
  ] as const) {
    await inTenant(t, (trx) => trx.insertInto('app.tenant').values({ id: t, name }).execute());
  }
});

afterAll(async () => {
  await db.destroy();
  await db2.destroy();
  await tdb.close();
});

describe('SS-PLAT-575: one active company per tenant [T-0516]', () => {
  it('refuses a second active company, in the same and in a later transaction', async () => {
    await addCompany(A, 'Alpha Pty Ltd');
    await expect(addCompany(A, 'Alpha Two Pty Ltd')).rejects.toMatchObject({
      code: '23514',
      message: expect.stringContaining('COMPANY_LIMIT') as unknown,
    });
    await expect(
      inTenant(A, (trx) =>
        trx
          .insertInto('app.company')
          .values([
            { name: 'X Pty Ltd', base_currency: 'AUD' },
            { name: 'Y Pty Ltd', base_currency: 'AUD' },
          ])
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    // Another tenant is not counted: B still gets its first.
    await addCompany(B, 'Beta Pty Ltd');
  });

  it('an archived company does not count, and re-activating it over the limit is refused', async () => {
    const first = await addCompany(C, 'Gamma Pty Ltd');
    await inTenant(C, (trx) =>
      trx.updateTable('app.company').set({ status: 'archived' }).where('id', '=', first).execute(),
    );
    await addCompany(C, 'Gamma Two Pty Ltd');
    await expect(
      inTenant(C, (trx) =>
        trx.updateTable('app.company').set({ status: 'active' }).where('id', '=', first).execute(),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('two concurrent first companies: exactly one commits', async () => {
    const T = '01900000-0000-7000-8000-00000000c1d4';
    await inTenant(T, (trx) =>
      trx.insertInto('app.tenant').values({ id: T, name: 'Delta Pty Ltd' }).execute(),
    );
    const results = await Promise.allSettled([
      addCompany(T, 'Delta One Pty Ltd', db),
      addCompany(T, 'Delta Two Pty Ltd', db2),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const n = await tdb.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.company WHERE tenant_id = $1`,
      [T],
    );
    expect(n.rows[0]?.n).toBe(1);
  });

  it('lf_app cannot raise its own limit; the admin role can, and the next company is then allowed', async () => {
    await expect(
      inTenant(A, (trx) =>
        sql`INSERT INTO app.tenant_company_limit (max_companies) VALUES (5)`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await tdb.admin.query(
      `INSERT INTO app.tenant_company_limit (tenant_id, max_companies) VALUES ($1, 2)`,
      [A],
    );
    await expect(
      inTenant(A, (trx) =>
        sql`UPDATE app.tenant_company_limit SET max_companies = 9`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    const seen = await inTenant(A, (trx) =>
      sql<{ max_companies: number }>`SELECT max_companies FROM app.tenant_company_limit`.execute(
        trx,
      ),
    );
    expect(seen.rows).toEqual([{ max_companies: 2 }]);
    await addCompany(A, 'Alpha Two Pty Ltd');
    await expect(addCompany(A, 'Alpha Three Pty Ltd')).rejects.toMatchObject({ code: '23514' });
  });

  it('the creation record: one per company and per key, insert-only for lf_app', async () => {
    const owner = await inTenant(B, async (trx) => {
      const u = await sql<{ id: string }>`
        INSERT INTO app.app_user (email, display_name, status)
        VALUES ('owner@beta.example', 'Beta Owner', 'active') RETURNING id`.execute(trx);
      return u.rows[0]?.id ?? '';
    });
    const company = (
      await tdb.admin.query<{ id: string }>(`SELECT id FROM app.company WHERE tenant_id = $1`, [B])
    ).rows[0]?.id;
    const insert = (key: string) =>
      inTenant(B, (trx) =>
        sql`INSERT INTO app.company_creation (company_id, idempotency_key, request_hash, created_by)
            VALUES (${company}, ${key}, ${'a'.repeat(64)}, ${owner})`.execute(trx),
      );
    await insert('key-1');
    await expect(insert('key-2')).rejects.toMatchObject({ code: '23505' });
    await expect(
      inTenant(B, (trx) =>
        sql`UPDATE app.company_creation SET request_hash = ${'b'.repeat(64)}`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    const rows = await inTenant(A, (trx) =>
      sql`SELECT 1 FROM app.company_creation`.execute(trx),
    );
    expect(rows.rows).toHaveLength(0);
  });
});
