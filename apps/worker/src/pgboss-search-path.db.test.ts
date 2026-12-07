/**
 * SS-PLAT-291 (T-0330, RQ-0220; T-0323 security review LOW-2, DL-1326) — the functions pg-boss
 * installs into schema pgboss pin `search_path = pg_catalog, pg_temp` like every LedgerForce
 * function (packages/db/AGENTS.md), and stay pinned across restarts and pg-boss upgrades.
 *
 * pg-boss 12.37.1 creates job_now, job_table_format, job_table_run, job_table_run_async,
 * create_queue and delete_queue with no SET clause, and its upgrade migrations re-create them
 * with CREATE OR REPLACE (which resets proconfig). installQueue, the only migrate: true entry
 * point in production, pins every pgboss function after pg-boss has installed or upgraded.
 * The one exception is the clock `pgboss.job_now()` while its body is exactly the shipped
 * `SELECT pg_catalog.now();` (nothing to resolve; pinning would stop inlining, DL-1341).
 * This test runs the real pg-boss install into a throw-away database.
 */
import {
  createTestDatabase,
  PINNED_SEARCH_PATH_SQL,
  type TestDatabase,
  unsafeSearchPath,
} from '@ledgerforce/db/testing';
import { ownerBossOptions, runtimeBossOptions } from '@ledgerforce/outbox';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installQueue, PGBOSS_CLOCK_BODY } from './queue-admin.ts';

let tdb: TestDatabase;

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
});
afterAll(async () => {
  await tdb?.close();
});

/**
 * Every pgboss function whose pinned path is not exactly pg_catalog, pg_temp, with its stored
 * path, apart from the clock while it is the shipped, unpinned, inlinable SQL body.
 */
async function unpinned(): Promise<string[]> {
  const { rows } = await tdb.admin.query<{ fn: string; path: string | null }>(
    `SELECT p.oid::regprocedure::text AS fn, ${PINNED_SEARCH_PATH_SQL} AS path
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'pgboss'
        AND NOT (p.oid = 'pgboss.job_now()'::regprocedure AND p.proconfig IS NULL
                 AND NOT p.prosecdef AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'sql')
                 AND btrim(regexp_replace(p.prosrc, '\\s+', ' ', 'g')) = 'SELECT pg_catalog.now();')
      ORDER BY 1`,
  );
  return rows
    .filter((r) => unsafeSearchPath(r.path, []))
    .map((r) => `${r.fn} search_path=${r.path ?? '(caller)'}`);
}

async function pgbossFunctions(): Promise<string[]> {
  const { rows } = await tdb.admin.query<{ name: string }>(
    `SELECT DISTINCT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'pgboss' ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

async function asMigrator(sql: string): Promise<void> {
  const c = new pg.Client({ connectionString: tdb.url('lf_migrator') });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

describe('SS-PLAT-291 pg-boss functions pin search_path [T-0330]', () => {
  it('SS-PLAT-291 after installQueue every pgboss function sets search_path = pg_catalog, pg_temp [T-0330]', async () => {
    await installQueue(tdb.url('lf_migrator'));
    expect(await pgbossFunctions()).toEqual(
      expect.arrayContaining([
        'create_queue',
        'delete_queue',
        'job_now',
        'job_table_format',
        'job_table_run',
        'job_table_run_async',
      ]),
    );
    expect(await unpinned()).toEqual([]);
  });

  it('SS-PLAT-291 the shipped clock pgboss.job_now() stays unpinned and is inlined to pg_catalog.now() [T-0330]', async () => {
    const { rows } = await tdb.admin.query<{
      src: string;
      config: string[] | null;
      definer: boolean;
    }>(
      `SELECT btrim(regexp_replace(prosrc, '\\s+', ' ', 'g')) AS src, proconfig AS config, prosecdef AS definer
         FROM pg_proc WHERE oid = 'pgboss.job_now()'::regprocedure`,
    );
    expect(rows).toEqual([{ src: PGBOSS_CLOCK_BODY, config: null, definer: false }]);
    const plan = await tdb.admin.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (VERBOSE, COSTS OFF) SELECT pgboss.job_now()`,
    );
    expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toMatch(/Output: now\(\)/);
  });

  it('SS-PLAT-291 the pinned functions still work: partitioned queues of every policy, send, fetch, complete, delete [T-0330]', async () => {
    const owner = new PgBoss(ownerBossOptions(tdb.url('lf_migrator'), { migrate: false }));
    await owner.start();
    const app = new PgBoss(runtimeBossOptions(tdb.url('lf_app')));
    await app.start();
    try {
      const policies = ['standard', 'short', 'singleton', 'stately', 'exclusive'] as const;
      for (const policy of policies) {
        const name = `t0330-${policy}`;
        await owner.createQueue(name, { policy, partition: true });
        const id = await app.send(name, { n: 1 });
        expect(id).toBeTruthy();
        const [job] = await app.fetch(name);
        expect(job?.id).toBe(id);
        await app.complete(name, id as string);
      }
      await owner.createQueue('t0330-fifo', { policy: 'key_strict_fifo', partition: true });
      const { rows } = await tdb.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pgboss.queue WHERE name LIKE 't0330-%' AND partition`,
      );
      expect(rows).toEqual([{ n: policies.length + 1 }]);
      for (const policy of policies) await owner.deleteQueue(`t0330-${policy}`);
      await owner.deleteQueue('t0330-fifo');
      expect(
        (await tdb.admin.query(`SELECT name FROM pgboss.queue WHERE name LIKE 't0330-%'`)).rows,
      ).toEqual([]);
      expect(await unpinned()).toEqual([]);
    } finally {
      await app.stop({ graceful: false });
      await owner.stop({ graceful: false });
    }
  });
  it('SS-PLAT-291 the pinned functions still work for non-partitioned queues (production shape): every policy, send, fetch, complete, delete [T-0331]', async () => {
    // T-0330 review INFO-2: production queues are partition: false and created by create_queue's
    // non-partitioned branch; here they are created after installQueue has pinned it.
    expect(await unpinned()).toEqual([]);
    const owner = new PgBoss(ownerBossOptions(tdb.url('lf_migrator'), { migrate: false }));
    await owner.start();
    const app = new PgBoss(runtimeBossOptions(tdb.url('lf_app')));
    await app.start();
    try {
      const policies = ['standard', 'short', 'singleton', 'stately', 'exclusive'] as const;
      for (const policy of policies) {
        const name = `t0331-np-${policy}`;
        await owner.createQueue(name, { policy, partition: false });
        const id = await app.send(name, { n: 1 });
        expect(id).toBeTruthy();
        const [job] = await app.fetch(name);
        expect(job?.id).toBe(id);
        await app.complete(name, id as string);
        const done = await tdb.admin.query<{ state: string }>(
          `SELECT state::text AS state FROM pgboss.job WHERE name = $1 AND id = $2`,
          [name, id],
        );
        expect(done.rows).toEqual([{ state: 'completed' }]);
      }
      await owner.createQueue('t0331-np-fifo', { policy: 'key_strict_fifo', partition: false });
      const { rows } = await tdb.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pgboss.queue WHERE name LIKE 't0331-np-%' AND NOT partition`,
      );
      expect(rows).toEqual([{ n: policies.length + 1 }]);
      for (const policy of policies) await owner.deleteQueue(`t0331-np-${policy}`);
      await owner.deleteQueue('t0331-np-fifo');
      expect(
        (await tdb.admin.query(`SELECT name FROM pgboss.queue WHERE name LIKE 't0331-np-%'`)).rows,
      ).toEqual([]);
      expect(await unpinned()).toEqual([]);
    } finally {
      await app.stop({ graceful: false });
      await owner.stop({ graceful: false });
    }
  });

  it('SS-PLAT-291 a restart of an owner instance (migrate: true, schema current) leaves the pins in place [T-0330]', async () => {
    const boss = new PgBoss(ownerBossOptions(tdb.url('lf_migrator')));
    await boss.start();
    await boss.stop({ graceful: false });
    expect(await unpinned()).toEqual([]);
  });

  it('SS-PLAT-291 a pg-boss upgrade that re-creates functions with CREATE OR REPLACE is pinned again by the next installQueue [T-0330]', async () => {
    // What pg-boss's own migrations do (migrationStore.js: CREATE OR REPLACE FUNCTION ...): the
    // shipped job_table_format body, and a clock body other than the shipped one (a TestClock).
    await asMigrator(
      `CREATE OR REPLACE FUNCTION pgboss.job_table_format(command text, table_name text)
       RETURNS text AS
       $$
         SELECT format(
           regexp_replace(
             regexp_replace(command, '\\.job\\y', '.%1$I', 'g'),
             '\\yjob_i(\\d+)', '%1$s_i\\1', 'g'
           ),
           table_name
         );
       $$
       LANGUAGE sql IMMUTABLE`,
    );
    await asMigrator(
      `CREATE OR REPLACE FUNCTION pgboss.job_now() RETURNS timestamp with time zone AS
         $$ SELECT COALESCE(NULL::timestamptz, pg_catalog.now()); $$ LANGUAGE sql STABLE`,
    );
    expect(await unpinned()).toEqual([
      'pgboss.job_now() search_path=(caller)',
      'pgboss.job_table_format(text,text) search_path=(caller)',
    ]);
    await installQueue(tdb.url('lf_migrator'));
    expect(await unpinned()).toEqual([]);
    const { rows } = await tdb.admin.query<{ out: string }>(
      `SELECT pgboss.job_table_format('CREATE INDEX job_i1 ON pgboss.job (id)', 'jx') AS out`,
    );
    expect(rows).toEqual([{ out: 'CREATE INDEX jx_i1 ON pgboss.jx (id)' }]);
  });
});
