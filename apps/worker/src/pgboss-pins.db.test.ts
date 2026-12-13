/**
 * SS-PLAT-310 and SS-PLAT-311 (T-0331; T-0330 security review LOW-1, INFO-1, INFO-3, INFO-4;
 * DL-1381, DL-1382).
 *
 * SS-PLAT-310: a pg-boss repair, an upgrade outside installQueue or a harness that runs
 * CREATE OR REPLACE clears the search_path pins until the next install-queue. The worker (lf_app)
 * and the scheduler (lf_migrator) run a read-only check at start that reports every pgboss
 * function installQueue would pin (same rule, same job_now exception).
 *
 * SS-PLAT-311: the pin loop runs in one transaction (all or nothing), names functions
 * `schema.name(identity args)` whatever the session search_path, and installQueue pins on a
 * best-effort basis when the install itself fails after pg-boss has re-created functions.
 *
 * SS-PLAT-322 (T-0359; T-0331 security review LOW 2 and INFO 4, DL-1425, DL-1426): the check's
 * client really carries statement_timeout on a real server, and functions whose names or argument
 * names need quoting (mixed case, spaces, double quotes) are found, reported and pinned, quoted.
 * The timeout behaviour against servers that never answer is in pgboss-pins.test.ts.
 *
 * The oracle `unpinned()` is independent of the code under test (the T-0330 query with
 * unsafeSearchPath from @ledgerforce/db/testing).
 */
import { readFileSync } from 'node:fs';
import {
  createTestDatabase,
  PINNED_SEARCH_PATH_SQL,
  type TestDatabase,
  unsafeSearchPath,
} from '@ledgerforce/db/testing';
import { ownerBossOptions } from '@ledgerforce/outbox';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BATCH_RUN_QUEUE } from './batch-jobs.ts';
import {
  checkPgBossPins,
  findUnpinnedPgBossFunctions,
  pinCheckClientConfig,
} from './pgboss-pins.ts';
import { installQueue, pinPgBossSearchPath } from './queue-admin.ts';

let tdb: TestDatabase;

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  await installQueue(tdb.url('lf_migrator'));
});
afterAll(async () => {
  await tdb?.close();
});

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

async function asMigrator(sql: string): Promise<void> {
  const c = new pg.Client({ connectionString: tdb.url('lf_migrator') });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

/** What pg-boss's upgrade migrations do to job_table_format: CREATE OR REPLACE, no SET clause. */
const CLEAR_JOB_TABLE_FORMAT_PIN = `CREATE OR REPLACE FUNCTION pgboss.job_table_format(command text, table_name text)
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
  LANGUAGE sql IMMUTABLE`;

describe('SS-PLAT-310 lost pg-boss pins are detected at worker and scheduler start [T-0331]', () => {
  it('SS-PLAT-310 the check reports nothing after installQueue, as lf_app and as lf_migrator [T-0331]', async () => {
    for (const role of ['lf_app', 'lf_migrator'] as const) {
      const lines: string[] = [];
      expect(await checkPgBossPins(tdb.url(role), (l) => lines.push(l))).toEqual([]);
      expect(lines).toEqual([]);
    }
  });

  it('SS-PLAT-310 a cleared pin, a wrong pin and a changed clock body are reported, read-only, until installQueue pins them again [T-0331]', async () => {
    await asMigrator(CLEAR_JOB_TABLE_FORMAT_PIN);
    await asMigrator(
      `ALTER FUNCTION pgboss.delete_queue(text) SET search_path = pgboss, pg_catalog, pg_temp`,
    );
    await asMigrator(
      `CREATE OR REPLACE FUNCTION pgboss.job_now() RETURNS timestamp with time zone AS
         $$ SELECT COALESCE(NULL::timestamptz, pg_catalog.now()); $$ LANGUAGE sql STABLE`,
    );
    const before = await unpinned();
    expect(before).toEqual([
      'pgboss.delete_queue(text) search_path=pgboss, pg_catalog, pg_temp',
      'pgboss.job_now() search_path=(caller)',
      'pgboss.job_table_format(text,text) search_path=(caller)',
    ]);

    const lines: string[] = [];
    const found = await checkPgBossPins(tdb.url('lf_app'), (l) => lines.push(l));
    expect(found).toEqual([
      { name: 'pgboss.delete_queue(queue_name text)', searchPath: 'pgboss, pg_catalog, pg_temp' },
      { name: 'pgboss.job_now()', searchPath: null },
      { name: 'pgboss.job_table_format(command text, table_name text)', searchPath: null },
    ]);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe(
      'pg-boss function pgboss.job_table_format(command text, table_name text) has search_path=(caller), not pg_catalog, pg_temp: run install-queue as lf_migrator to pin it again (T-0331, RQ-0220)',
    );
    expect(lines[0]).toContain('search_path=pgboss, pg_catalog, pg_temp');
    // Read-only: the check changed nothing, also when run as the owner.
    expect(await checkPgBossPins(tdb.url('lf_migrator'), () => undefined)).toHaveLength(3);
    expect(await unpinned()).toEqual(before);

    await installQueue(tdb.url('lf_migrator'));
    expect(await unpinned()).toEqual([]);
    expect(await checkPgBossPins(tdb.url('lf_app'), () => undefined)).toEqual([]);
  });

  it('SS-PLAT-310 a check that cannot run is logged and does not throw [T-0331]', async () => {
    const lines: string[] = [];
    const url = tdb.url('lf_app').replace(/\/[^/]+$/, '/t0331_no_such_database');
    expect(await checkPgBossPins(url, (l) => lines.push(l))).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^pg-boss search_path check failed: /);
  });

  it('SS-PLAT-310 the worker and the scheduler run the check at start [T-0331]', () => {
    for (const file of ['./main.ts', './cli/scheduler.ts']) {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(src, file).toMatch(/await checkPgBossPins\(url\);/);
    }
  });
});

describe('SS-PLAT-311 the pin loop is atomic, schema-qualified and runs after a failed install [T-0331]', () => {
  it('SS-PLAT-311 one ALTER failing pins nothing (one transaction) [T-0331]', async () => {
    await asMigrator(CLEAR_JOB_TABLE_FORMAT_PIN);
    // A function lf_migrator does not own (a manual repair as a superuser): its ALTER fails 42501,
    // and it sorts after job_table_format.
    await tdb.admin.query(
      `CREATE FUNCTION pgboss.zz_t0331_foreign() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
    );
    try {
      await expect(pinPgBossSearchPath(tdb.url('lf_migrator'))).rejects.toThrow(
        /must be owner of (function|routine) pgboss\.zz_t0331_foreign/,
      );
      expect(await unpinned()).toEqual([
        'pgboss.job_table_format(text,text) search_path=(caller)',
        'pgboss.zz_t0331_foreign() search_path=(caller)',
      ]);
    } finally {
      await tdb.admin.query(`DROP FUNCTION pgboss.zz_t0331_foreign()`);
    }
    await installQueue(tdb.url('lf_migrator'));
    expect(await unpinned()).toEqual([]);
  });

  it('SS-PLAT-311 names are schema-qualified with identity arguments even when pgboss is on the owner session search_path [T-0331]', async () => {
    await asMigrator(CLEAR_JOB_TABLE_FORMAT_PIN);
    const url = `${tdb.url('lf_migrator')}?options=${encodeURIComponent('-c search_path=pgboss,pg_catalog')}`;
    const probe = new pg.Client({ connectionString: url });
    await probe.connect();
    try {
      const { rows } = await probe.query<{ fn: string }>(
        `SELECT 'pgboss.job_table_format(text,text)'::regprocedure::text AS fn`,
      );
      // The T-0330 spelling loses the schema on such a session.
      expect(rows).toEqual([{ fn: 'job_table_format(text,text)' }]);
    } finally {
      await probe.end();
    }
    expect(await pinPgBossSearchPath(url)).toEqual([
      'pgboss.job_table_format(command text, table_name text)',
    ]);
    expect(await unpinned()).toEqual([]);
  });

  it('SS-PLAT-311 an install that fails after pg-boss re-created functions still pins them, and the install error is the one thrown [T-0331]', async () => {
    const owner = new PgBoss(ownerBossOptions(tdb.url('lf_migrator'), { migrate: false }));
    await owner.start();
    try {
      await owner.deleteQueue(BATCH_RUN_QUEUE);
    } finally {
      await owner.stop({ graceful: false });
    }
    await tdb.admin.query(
      `CREATE FUNCTION public.t0331_refuse_queue() RETURNS trigger LANGUAGE plpgsql
         SET search_path = pg_catalog, pg_temp
         AS $$ BEGIN RAISE EXCEPTION 't0331 queue install refused'; END $$;
       CREATE TRIGGER t0331_refuse_queue BEFORE INSERT ON pgboss.queue
         FOR EACH ROW WHEN (NEW.name = '${BATCH_RUN_QUEUE}')
         EXECUTE FUNCTION public.t0331_refuse_queue()`,
    );
    try {
      await asMigrator(CLEAR_JOB_TABLE_FORMAT_PIN);
      await expect(installQueue(tdb.url('lf_migrator'))).rejects.toThrow(
        /t0331 queue install refused/,
      );
      expect(await unpinned()).toEqual([]);
    } finally {
      await tdb.admin.query(`DROP TRIGGER t0331_refuse_queue ON pgboss.queue;
        DROP FUNCTION public.t0331_refuse_queue()`);
    }
    await installQueue(tdb.url('lf_migrator'));
    const { rows } = await tdb.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pgboss.queue WHERE name = $1`,
      [BATCH_RUN_QUEUE],
    );
    expect(rows).toEqual([{ n: 1 }]);
  });
});

describe('SS-PLAT-322 the bounded check on a real server, and names that need quoting [T-0359]', () => {
  it('SS-PLAT-322 the check client runs with statement_timeout 5s on a real server [T-0359]', async () => {
    const c = new pg.Client(pinCheckClientConfig(tdb.url('lf_app')));
    await c.connect();
    try {
      const { rows } = await c.query<{ statement_timeout: string }>('SHOW statement_timeout');
      expect(rows).toEqual([{ statement_timeout: '5s' }]);
    } finally {
      await c.end();
    }
  });

  it('SS-PLAT-322 functions and arguments named with mixed case, spaces and double quotes are reported quoted and pinned by the pin loop [T-0359]', async () => {
    await asMigrator(`
      CREATE FUNCTION pgboss."T0359 Mixed Case"("Arg One" text, "it""s" integer)
        RETURNS int LANGUAGE sql AS 'SELECT 1';
      CREATE FUNCTION pgboss."t0359""quote"() RETURNS int LANGUAGE sql AS 'SELECT 2';
      CREATE PROCEDURE pgboss."T0359Proc"("x Y" text) LANGUAGE sql AS 'SELECT 3'`);
    const expected = [
      'pgboss."T0359 Mixed Case"("Arg One" text, "it""s" integer)',
      'pgboss."T0359Proc"(IN "x Y" text)',
      'pgboss."t0359""quote"()',
    ];
    try {
      const probe = new pg.Client({ connectionString: tdb.url('lf_app') });
      await probe.connect();
      try {
        const found = (await findUnpinnedPgBossFunctions(probe)).map((f) => f.name).sort();
        expect(found).toEqual(expected);
        // The names are usable as written: the pin loop below runs ALTER ROUTINE <name> on each,
        // and exactly these three routines end up pinned.
      } finally {
        await probe.end();
      }
      const lines: string[] = [];
      expect(
        (await checkPgBossPins(tdb.url('lf_app'), (l) => lines.push(l)))?.map((f) => f.name).sort(),
      ).toEqual(expected);
      expect(lines).toHaveLength(3);
      expect(lines).toContain(
        'pg-boss function pgboss."t0359""quote"() has search_path=(caller), not pg_catalog, pg_temp: run install-queue as lf_migrator to pin it again (T-0331, RQ-0220)',
      );

      expect((await pinPgBossSearchPath(tdb.url('lf_migrator'))).sort()).toEqual(expected);
      expect(await unpinned()).toEqual([]);
      expect(await checkPgBossPins(tdb.url('lf_app'), () => undefined)).toEqual([]);
      const { rows } = await tdb.admin.query<{ fn: string; cfg: string[] }>(
        `SELECT p.oid::regprocedure::text AS fn, p.proconfig AS cfg
           FROM pg_proc p WHERE p.pronamespace = 'pgboss'::regnamespace
            AND p.proname IN ('T0359 Mixed Case', 't0359"quote', 'T0359Proc') ORDER BY 1`,
      );
      expect(rows.map((r) => r.cfg)).toEqual([
        ['search_path=pg_catalog, pg_temp'],
        ['search_path=pg_catalog, pg_temp'],
        ['search_path=pg_catalog, pg_temp'],
      ]);
    } finally {
      await tdb.admin.query(`DROP FUNCTION IF EXISTS pgboss."T0359 Mixed Case"(text, integer);
        DROP FUNCTION IF EXISTS pgboss."t0359""quote"();
        DROP PROCEDURE IF EXISTS pgboss."T0359Proc"(text)`);
    }
  });
});
