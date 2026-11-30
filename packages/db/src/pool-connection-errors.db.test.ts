/**
 * SS-PLAT-228 — a long-running process survives a connection the server drops (T-0275, RQ-0204).
 *
 * pg-pool emits an idle connection's error on the pool and throws when nobody listens; it removes
 * its own listener while a connection is checked out, and Kysely adds none, so a checked-out
 * connection the server terminates (failover, restart, pg_terminate_backend, an
 * idle_in_transaction_session_timeout) throws from the socket handler: an uncaught exception.
 * With `connectionErrors: 'log'` (createDb, the API, the scheduler) both are logged at warn, the
 * query on the dead connection rejects (the request fails), release() discards the connection and
 * the next checkout opens a new one. The server really terminates the backends here.
 */
import { sql } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, type PoolLogger } from './pool.ts';
import { createDb } from './tenant.ts';
import { createTestDatabase, type TestDatabase } from './testing/test-db.ts';

let tdb: TestDatabase;

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: false });
});

afterAll(async () => {
  await tdb?.close();
});

interface Logged {
  level: 'debug' | 'warn';
  message: string;
  fields: Record<string, unknown>;
}

/** A logger that records every line and lets a test await the next warn line. */
function recordingLogger(): {
  logger: PoolLogger;
  logged: Logged[];
  nextWarn: () => Promise<Logged>;
} {
  const logged: Logged[] = [];
  let waiters: ((l: Logged) => void)[] = [];
  const push = (l: Logged): void => {
    logged.push(l);
    if (l.level !== 'warn') return;
    const w = waiters;
    waiters = [];
    for (const resolve of w) resolve(l);
  };
  return {
    logged,
    logger: {
      debug: (message, fields) => push({ level: 'debug', message, fields }),
      warn: (message, fields) => push({ level: 'warn', message, fields }),
    },
    nextWarn: () => new Promise<Logged>((resolve) => waiters.push(resolve)),
  };
}

async function terminate(pid: number): Promise<void> {
  const { rows } = await tdb.admin.query<{ ok: boolean }>('SELECT pg_terminate_backend($1) AS ok', [
    pid,
  ]);
  expect(rows[0]?.ok).toBe(true);
}

async function pidOf(q: pg.Pool | pg.PoolClient): Promise<number> {
  const { rows } = await q.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  return rows[0]?.pid ?? -1;
}

const terminated = {
  code: '57P01',
  severity: 'FATAL',
  message: 'terminating connection due to administrator command',
};

describe('SS-PLAT-228 a connection the server terminates is logged and replaced, not an uncaught exception', () => {
  it('SS-PLAT-228 idle: the pool logs it at warn and the next query runs on a new connection', async () => {
    const { logger, nextWarn } = recordingLogger();
    const pool = createPool(
      { connectionString: tdb.url('lf_app'), max: 1 },
      { connectionErrors: 'log', logger },
    );
    const before = await pidOf(pool);
    const warned = nextWarn();

    await terminate(before);

    expect(await warned).toEqual({
      level: 'warn',
      message: 'idle pool connection lost',
      fields: terminated,
    });
    const after = await pidOf(pool);
    expect(after).not.toBe(before);
    await pool.end();
  });

  it('SS-PLAT-228 checked out with no query running: logged, the next query on it rejects, release() discards it', async () => {
    const { logger, nextWarn } = recordingLogger();
    const pool = createPool(
      { connectionString: tdb.url('lf_app'), max: 1 },
      { connectionErrors: 'log', logger },
    );
    const client = await pool.connect();
    await client.query('BEGIN');
    const before = await pidOf(client);
    const warned = nextWarn();

    await terminate(before);

    expect(await warned).toEqual({
      level: 'warn',
      message: 'checked-out pool connection lost',
      fields: terminated,
    });
    await expect(client.query('SELECT 1')).rejects.toThrow(/not queryable/);
    client.release();
    expect(await pidOf(pool)).not.toBe(before);
    await pool.end();
  });

  it('SS-PLAT-228 checked out with a query running: the query rejects with 57P01, the lost socket is logged, nothing is thrown', async () => {
    const { logger, nextWarn } = recordingLogger();
    const pool = createPool(
      { connectionString: tdb.url('lf_app'), max: 1 },
      { connectionErrors: 'log', logger },
    );
    const client = await pool.connect();
    const before = await pidOf(client);
    const running = client.query('SELECT pg_sleep(30)');
    const outcome = running.then(
      () => null,
      (e: unknown) => e,
    );
    await waitUntilActive(before);
    const warned = nextWarn();

    await terminate(before);

    expect(await outcome).toMatchObject({ code: '57P01' });
    expect(await warned).toEqual({
      level: 'warn',
      message: 'checked-out pool connection lost',
      fields: { code: null, severity: null, message: 'Connection terminated unexpectedly' },
    });
    client.release();
    expect(await pidOf(pool)).not.toBe(before);
    await pool.end();
  });

  it('SS-PLAT-228 createDb (the worker, the restore drill) logs instead of throwing, idle and checked out', async () => {
    const { logger, nextWarn } = recordingLogger();
    const db = createDb(tdb.url('lf_app'), 1, { logger });
    const pidQuery = sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
    const idlePid = (await pidQuery.execute(db)).rows[0]?.pid ?? -1;
    let warned = nextWarn();
    await terminate(idlePid);
    expect((await warned).message).toBe('idle pool connection lost');

    await db.connection().execute(async (conn) => {
      const pid = (await pidQuery.execute(conn)).rows[0]?.pid ?? -1;
      expect(pid).not.toBe(idlePid);
      warned = nextWarn();
      await terminate(pid);
      expect((await warned).message).toBe('checked-out pool connection lost');
      await expect(sql`SELECT 1`.execute(conn)).rejects.toThrow(/not queryable/);
    });
    expect((await sql`SELECT 1 AS one`.execute(db)).rows).toEqual([{ one: 1 }]);
    await db.destroy();
  });

  it("SS-PLAT-228 in 'log' mode the in-use listener is attached only while a connection is checked out", async () => {
    const pool = createPool(
      { connectionString: tdb.url('lf_app'), max: 1 },
      { connectionErrors: 'log', logger: recordingLogger().logger },
    );
    const client = await pool.connect();
    const checkedOut = client.listenerCount('error');
    client.release();
    const idle = client.listenerCount('error');
    // checked out: our listener only; idle: pg-pool's idle listener only.
    expect([checkedOut, idle]).toEqual([1, 1]);
    await pool.end();
  });
});

async function waitUntilActive(pid: number): Promise<void> {
  for (;;) {
    const { rows } = await tdb.admin.query<{ state: string | null }>(
      'SELECT state FROM pg_stat_activity WHERE pid = $1',
      [pid],
    );
    if (rows[0]?.state === 'active') return;
  }
}
