/**
 * SS-PLAT-04 — tenant context with pooled connections (T-0010, RQ-0013, design §6.7).
 * The generated per-table suite lives in rls.db.test.ts; these tests prove the context itself
 * can never outlive its transaction on a reused pool connection, and fails closed if it does.
 */
import { sql, type Kysely, type KyselyPlugin } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commitAndContinue, createDb, withTenant } from './tenant.ts';
import type { Database } from './schema.ts';
import { allowCompanies } from './testing/company-limit.ts';
import { createTestDatabase, type TestDatabase } from './testing/test-db.ts';

let tdb: TestDatabase;
let db: Kysely<Database>;
let tenantA: string;
let tenantB: string;

async function currentTenant(k: Kysely<Database>): Promise<string | null> {
  const r = await sql<{
    t: string | null;
  }>`SELECT nullif(current_setting('app.tenant_id', true), '') AS t`.execute(k);
  return r.rows[0]?.t ?? null;
}

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  // One connection, so every call below reuses the same server session.
  db = createDb(tdb.url('lf_app'), 1);
  tenantA = '01900000-0000-7000-8000-00000000000a';
  tenantB = '01900000-0000-7000-8000-00000000000b';
  for (const [id, name] of [
    [tenantA, 'Harbour & Co'],
    [tenantB, 'Other Pty Ltd'],
  ] as const) {
    await withTenant(db, id, (trx) => trx.insertInto('app.tenant').values({ id, name }).execute());
    // These tests add companies to a tenant that has one (ADR-0150: raise the limit as the admin).
    await allowCompanies(tdb.admin, id);
    await withTenant(db, id, (trx) =>
      trx.insertInto('app.company').values({ name, base_currency: 'AUD' }).execute(),
    );
  }
});

afterAll(async () => {
  await db.destroy();
  await tdb.close();
});

describe('SS-PLAT-04: RLS isolates tenants on every tenant table — tenant context', () => {
  it('sets the context inside the transaction and clears it on COMMIT for the next user of the connection', async () => {
    const inside = await withTenant(db, tenantA, (trx) =>
      currentTenant(trx as unknown as Kysely<Database>),
    );
    expect(inside).toBe(tenantA);
    expect(await currentTenant(db)).toBeNull();
    const visible = await db.selectFrom('app.company').select('name').execute();
    expect(visible).toEqual([]);
  });

  it('clears the context on ROLLBACK and re-throws the error', async () => {
    await expect(
      withTenant(db, tenantA, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await currentTenant(db)).toBeNull();
  });

  it('a tenant sees only its own company on the same reused connection', async () => {
    const a = await withTenant(db, tenantA, (trx) =>
      trx.selectFrom('app.company').select('name').execute(),
    );
    const b = await withTenant(db, tenantB, (trx) =>
      trx.selectFrom('app.company').select('name').execute(),
    );
    expect(a).toEqual([{ name: 'Harbour & Co' }]);
    expect(b).toEqual([{ name: 'Other Pty Ltd' }]);
  });

  it('without a context nothing is visible and inserts are rejected', async () => {
    expect(await db.selectFrom('app.tenant').selectAll().execute()).toEqual([]);
    await expect(
      db.insertInto('app.company').values({ name: 'Sneaky', base_currency: 'AUD' }).execute(),
    ).rejects.toThrow();
  });

  it('fails closed when a session-level app.tenant_id has leaked onto the connection', async () => {
    await sql`SELECT set_config('app.tenant_id', ${tenantB}, false)`.execute(db);
    try {
      await expect(withTenant(db, tenantA, async () => 'ran')).rejects.toThrow(
        /session-level app\.tenant_id/,
      );
    } finally {
      await sql`RESET app.tenant_id`.execute(db);
    }
    expect(await currentTenant(db)).toBeNull();
  });

  it('rejects a tenant id that is not a UUID before touching the database', async () => {
    await expect(withTenant(db, "x' OR '1'='1", async () => 'ran')).rejects.toThrow(TypeError);
  });
});

describe('SS-PLAT-222: commitAndContinue (T-0265, ADR-0119)', () => {
  const names = async (tenant: string) =>
    withTenant(db, tenant, async (trx) =>
      (await trx.selectFrom('app.company').select('name').orderBy('name').execute()).map(
        (r) => r.name,
      ),
    );

  it('SS-PLAT-222 keeps the work before it when the rest throws, on the same connection, in the same tenant context', async () => {
    const seen: { pid?: number; after?: string | null | undefined } = {};
    await expect(
      withTenant(db, tenantA, async (trx) => {
        const pid = async () =>
          Number((await sql<{ p: number }>`SELECT pg_backend_pid() AS p`.execute(trx)).rows[0]?.p);
        const before = await pid();
        await trx
          .insertInto('app.company')
          .values({ name: 'CP kept', base_currency: 'AUD' })
          .execute();
        await commitAndContinue(trx, tenantA);
        seen.pid = (await pid()) - before;
        seen.after = (
          await sql<{
            t: string | null;
          }>`SELECT current_setting('app.tenant_id', true) AS t`.execute(trx)
        ).rows[0]?.t;
        await trx
          .insertInto('app.company')
          .values({ name: 'CP lost', base_currency: 'AUD' })
          .execute();
        throw new Error('after the commit point');
      }),
    ).rejects.toThrow('after the commit point');
    expect(seen).toEqual({ pid: 0, after: tenantA });
    const a = await names(tenantA);
    expect(a).toContain('CP kept');
    expect(a).not.toContain('CP lost');
    expect(await names(tenantB)).not.toContain('CP kept');
    // The context still ends with the transaction: nothing leaks to the next user.
    expect(await currentTenant(db)).toBeNull();
  });

  it('SS-PLAT-222 refuses on an aborted transaction and commits nothing', async () => {
    await expect(
      withTenant(db, tenantA, async (trx) => {
        await trx
          .insertInto('app.company')
          .values({ name: 'CP aborted', base_currency: 'AUD' })
          .execute();
        await sql`SELECT 1 / 0`.execute(trx).catch(() => undefined);
        await commitAndContinue(trx, tenantA);
      }),
    ).rejects.toThrow(/aborted/);
    expect(await names(tenantA)).not.toContain('CP aborted');
    await expect(
      withTenant(db, tenantA, (trx) => commitAndContinue(trx, 'not-a-uuid')),
    ).rejects.toThrow(TypeError);
  });
});

describe('SS-PLAT-222 r15 L1: commitAndContinue is one round trip', () => {
  /** Counts the statements sent through a transaction (Kysely plugin). */
  const counting = () => {
    const sent: string[] = [];
    const plugin: KyselyPlugin = {
      transformQuery: (a) => {
        sent.push(a.node.kind);
        return a.node;
      },
      transformResult: async (a) => a.result,
    };
    return { sent, plugin };
  };

  it('SS-PLAT-222 L1 COMMIT, BEGIN, the leak guard and the tenant go in one statement batch, so nothing can run between them', async () => {
    const c = counting();
    await withTenant(db, tenantA, async (trx) => {
      await commitAndContinue(trx.withPlugin(c.plugin), tenantA);
      expect(
        (
          await sql<{
            t: string;
          }>`SELECT current_setting('app.tenant_id', true) AS t`.execute(trx)
        ).rows[0]?.t,
      ).toBe(tenantA);
    });
    expect(c.sent).toHaveLength(1);
  });

  it('SS-PLAT-222 L1 a session-level tenant found after the commit fails closed and the new transaction rolls back', async () => {
    await expect(
      withTenant(db, tenantA, async (trx) => {
        await sql`SELECT set_config('app.tenant_id', ${tenantB}, false)`.execute(trx);
        await commitAndContinue(trx, tenantA);
        await trx
          .insertInto('app.company')
          .values({ name: 'CP after leak', base_currency: 'AUD' })
          .execute();
      }),
    ).rejects.toThrow(/session-level app\.tenant_id/);
    await sql`RESET app.tenant_id`.execute(db);
    expect(await currentTenant(db)).toBeNull();
    expect(await names2(tenantA)).not.toContain('CP after leak');
  });
});

const names2 = async (tenant: string) =>
  withTenant(db, tenant, async (trx) =>
    (await trx.selectFrom('app.company').select('name').execute()).map((r) => r.name),
  );
