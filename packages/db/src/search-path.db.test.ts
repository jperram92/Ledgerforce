/**
 * SS-PLAT-280, SS-PLAT-281 (T-0323; T-0315 security review INFO-3, DL-1302, RQ-0217) — function
 * name resolution cannot be redirected through the session's temporary schema.
 *
 * PostgreSQL searches the session temp schema (pg_temp) for relations and data types BEFORE
 * pg_catalog unless pg_temp is named in search_path. A session that may create temp objects could
 * shadow `pg_roles` and make `app.sod_is_superuser()` true, which turns off the database clock
 * stamping of every SoD and receipt guard, or shadow `pg_timezone_names` and slip an unknown time
 * zone past `app.sod_settings_check()`. Two independent layers stop it:
 *   1. lf_app (and lf_backup) hold no TEMPORARY privilege (bootstrap/02_database_grants.sql);
 *   2. every function in a LedgerForce schema pins `search_path` with pg_catalog first and
 *      pg_temp last (migration 0102), so even a session with TEMP is not fooled.
 * Layer 2 is tested by granting TEMPORARY to lf_app in this throw-away database only.
 *
 * SS-PLAT-290 (T-0330, RQ-0220): only app and audit may stand between pg_catalog and pg_temp.
 * The pgboss functions are not in this database (pg-boss is installed by apps/worker after the
 * migrations); apps/worker/src/pgboss-search-path.db.test.ts checks them after a real install.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PINNED_SEARCH_PATH_SQL,
  SEARCH_PATH_MIDDLE_SCHEMAS,
  unsafeSearchPath,
} from './testing/search-path.ts';
import { createTestDatabase, type TestDatabase } from './testing/test-db.ts';

let tdb: TestDatabase;

/** The single row of a result; fails the test when there is none. */
function only<R>(rows: R[]): R {
  const [row] = rows;
  if (rows.length !== 1 || row === undefined)
    throw new Error(`expected 1 row, got ${String(rows.length)}`);
  return row;
}
const T = randomUUID();
let company = '';

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  await tdb.admin.query(`INSERT INTO app.tenant (id, name) VALUES ($1, 'Search path')`, [T]);
  company = only(
    (
      await tdb.admin.query<{ id: string }>(
        `INSERT INTO app.company (tenant_id, name, base_currency) VALUES ($1, 'Search path Pty Ltd', 'AUD')
       RETURNING id`,
        [T],
      )
    ).rows,
  ).id;
});
afterAll(async () => {
  await tdb.close();
});

async function asLfApp<R>(fn: (c: pg.Client) => Promise<R>): Promise<R> {
  const c = new pg.Client({ connectionString: tdb.url('lf_app') });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function sqlState(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code ?? 'no-code';
  }
}

/** Shadows pg_roles (lf_app looks like a superuser) and pg_timezone_names (a made-up zone). */
async function plantShadows(c: pg.Client): Promise<void> {
  await c.query(
    `CREATE TEMP VIEW pg_roles AS SELECT current_user::name AS rolname, true AS rolsuper`,
  );
  await c.query(`CREATE TEMP VIEW pg_timezone_names AS SELECT 'Mars/Olympus_Mons'::text AS name`);
}

describe('SS-PLAT-280 lf_app cannot create temporary objects [T-0323]', () => {
  it('SS-PLAT-280 lf_app and lf_backup hold no TEMPORARY privilege on the database; lf_migrator does [T-0323]', async () => {
    const { rows } = await tdb.admin.query<{ role: string; temp: boolean }>(
      `SELECT r AS role, has_database_privilege(r, current_database(), 'TEMPORARY') AS temp
         FROM unnest(ARRAY['lf_app', 'lf_backup', 'lf_migrator']) AS r ORDER BY r`,
    );
    expect(rows).toEqual([
      { role: 'lf_app', temp: false },
      { role: 'lf_backup', temp: false },
      { role: 'lf_migrator', temp: true },
    ]);
  });

  it('SS-PLAT-280 as lf_app, CREATE TEMP VIEW pg_roles is refused (42501) and sod_is_superuser() stays false [T-0323]', async () => {
    await asLfApp(async (c) => {
      expect(
        await sqlState(
          c.query(
            `CREATE TEMP VIEW pg_roles AS SELECT current_user::name AS rolname, true AS rolsuper`,
          ),
        ),
      ).toBe('42501');
      expect(await sqlState(c.query(`CREATE TEMP TABLE pg_timezone_names (name text)`))).toBe(
        '42501',
      );
      const { rows } = await c.query<{ su: boolean }>(`SELECT app.sod_is_superuser() AS su`);
      expect(rows).toEqual([{ su: false }]);
    });
  });
});

describe('SS-PLAT-281 every function pins search_path; temp shadows do not fool the guards [T-0323]', () => {
  it('SS-PLAT-281 every function in a LedgerForce schema sets search_path with pg_catalog first and pg_temp last [T-0323]', async () => {
    const { rows } = await tdb.admin.query<{ fn: string; path: string | null }>(
      `SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS fn,
              ${PINNED_SEARCH_PATH_SQL} AS path
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
        ORDER BY 1`,
    );
    // The audit covers the whole migrated schema (154 functions after 0102), not a sample.
    expect(rows.length).toBeGreaterThan(150);
    const unsafe = rows
      .filter((r) => unsafeSearchPath(r.path))
      .map((r) => `${r.fn} search_path=${r.path ?? '(caller)'}`);
    expect(unsafe).toEqual([]);
  });

  it('SS-PLAT-290 the catalog check refuses any schema other than app and audit between pg_catalog and pg_temp [T-0330]', async () => {
    // Temporary functions in this session's pg_temp schema: real pg_proc rows with a stored
    // proconfig, gone when the session ends, and outside the schemas the scan above covers.
    const probes: { path: string; unsafe: boolean }[] = [
      { path: 'pg_catalog, pg_temp', unsafe: false },
      { path: 'pg_catalog, app, pg_temp', unsafe: false },
      { path: 'pg_catalog, app, audit, pg_temp', unsafe: false },
      { path: 'pg_catalog, public, pg_temp', unsafe: true },
      { path: 'pg_catalog, "$user", pg_temp', unsafe: true },
      { path: 'pg_catalog, app, public, pg_temp', unsafe: true },
      { path: 'pg_catalog, pgboss, pg_temp', unsafe: true },
      { path: 'pg_catalog, pg_temp, app', unsafe: true },
      { path: 'app, pg_catalog, pg_temp', unsafe: true },
      { path: 'pg_catalog', unsafe: true },
    ];
    const c = await tdb.admin.connect();
    try {
      const seen: { path: string; unsafe: boolean }[] = [];
      for (const [i, probe] of probes.entries()) {
        await c.query(
          `CREATE FUNCTION pg_temp.t0330_probe_${String(i)}() RETURNS int LANGUAGE sql
             SET search_path = ${probe.path} AS 'SELECT 1'`,
        );
        const stored = only(
          (
            await c.query<{ path: string }>(
              `SELECT ${PINNED_SEARCH_PATH_SQL} AS path FROM pg_proc p WHERE p.oid = $1::regprocedure`,
              [`pg_temp.t0330_probe_${String(i)}()`],
            )
          ).rows,
        ).path;
        seen.push({ path: probe.path, unsafe: unsafeSearchPath(stored) });
      }
      expect(seen).toEqual(probes);
      expect(unsafeSearchPath(null)).toBe(true);
    } finally {
      c.release(true);
    }
  });

  it('SS-PLAT-290 lf_app cannot create objects in any schema a pinned search_path may list [T-0330]', async () => {
    const { rows } = await tdb.admin.query<{ schema: string; create: boolean }>(
      `SELECT s AS schema, has_schema_privilege('lf_app', s, 'CREATE') AS create
         FROM unnest($1::text[]) AS s ORDER BY s`,
      [['pg_catalog', ...SEARCH_PATH_MIDDLE_SCHEMAS]],
    );
    expect(rows).toEqual(
      ['app', 'audit', 'pg_catalog'].map((schema) => ({ schema, create: false })),
    );
  });

  it('SS-PLAT-281 app.sod_is_superuser() names pg_catalog.pg_roles [T-0323]', async () => {
    const { rows } = await tdb.admin.query<{ src: string }>(
      `SELECT p.prosrc AS src FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'app' AND p.proname = 'sod_is_superuser'`,
    );
    expect(rows).toHaveLength(1);
    expect(only(rows).src).toMatch(/pg_catalog\.pg_roles/);
  });

  describe('with TEMPORARY granted to lf_app in this database only', () => {
    beforeAll(async () => {
      await tdb.admin.query(`GRANT TEMPORARY ON DATABASE ${tdb.name} TO lf_app`);
    });
    afterAll(async () => {
      await tdb.admin.query(`REVOKE TEMPORARY ON DATABASE ${tdb.name} FROM lf_app`);
    });

    it('SS-PLAT-281 a temp view named pg_roles does not make sod_is_superuser() true, even with an unsafe session search_path [T-0323]', async () => {
      await asLfApp(async (c) => {
        await plantShadows(c);
        // The shadow works for an unqualified query in the session: the attack is real.
        const shadow = await c.query<{ su: boolean }>(
          `SELECT rolsuper AS su FROM pg_roles WHERE rolname = current_user`,
        );
        expect(shadow.rows).toEqual([{ su: true }]);
        expect((await c.query(`SELECT app.sod_is_superuser() AS su`)).rows).toEqual([
          { su: false },
        ]);
        await c.query(`SET search_path = pg_temp, pg_catalog, app, public`);
        expect((await c.query(`SELECT app.sod_is_superuser() AS su`)).rows).toEqual([
          { su: false },
        ]);
      });
    });

    it('SS-PLAT-281 a receipt inserted by lf_app with a shadowed pg_roles is still stamped by the database clock [T-0323]', async () => {
      await asLfApp(async (c) => {
        await plantShadows(c);
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T]);
        const before = only((await c.query<{ t: Date }>(`SELECT clock_timestamp() AS t`)).rows).t;
        await c.query(
          `INSERT INTO app.inbound_delivery_receipt (company_id, provider, replay_sha256, received_at)
           VALUES ($1, 'sendgrid', $2, '2001-02-03T00:00:00Z')`,
          [company, Buffer.alloc(32, 0x81)],
        );
        const after = only((await c.query<{ t: Date }>(`SELECT clock_timestamp() AS t`)).rows).t;
        await c.query('COMMIT');
        const { rows } = await tdb.admin.query<{ at: Date }>(
          `SELECT received_at AS at FROM app.inbound_delivery_receipt WHERE replay_sha256 = $1`,
          [Buffer.alloc(32, 0x81)],
        );
        expect(rows).toHaveLength(1);
        expect(only(rows).at.getTime()).toBeGreaterThanOrEqual(before.getTime());
        expect(only(rows).at.getTime()).toBeLessThanOrEqual(after.getTime());
      });
    });

    it('SS-PLAT-281 a shadowed pg_timezone_names does not let an unknown time zone into sod_settings (23514) [T-0323]', async () => {
      await asLfApp(async (c) => {
        await plantShadows(c);
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T]);
        const state = await sqlState(
          c.query(
            `INSERT INTO app.sod_settings (report_timezone, set_by, reason)
             VALUES ('Mars/Olympus_Mons', $1, 'shadowed zone list')`,
            [randomUUID()],
          ),
        );
        await c.query('ROLLBACK');
        expect(state).toBe('23514');
      });
    });
  });
});
