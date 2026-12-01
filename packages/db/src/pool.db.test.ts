/**
 * SS-PLAT-224 / SS-PLAT-225 — closing a pool really closes its connections (T-0247, RQ-0203).
 *
 * pg-pool's end() calls client.end() on every idle client and resolves in the same tick, before a
 * single socket has closed. A caller that stops a cluster or drops a database right after
 * `await db.destroy()` then has sessions the server terminates with 57P01; the pool's idle
 * listener re-emits that as a pool 'error' and, with no listener, it becomes an uncaught
 * exception (the intermittent restore-drill failure). createPool's end() resolves only after every
 * connection has closed, and an error on a connection it is closing is expected, not fatal.
 * Errors on idle connections outside end() still reach the pool's 'error' event unchanged.
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from './pool.ts';
import { createTestDatabase, type TestDatabase } from './testing/test-db.ts';

let tdb: TestDatabase;

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: false });
});

afterAll(async () => {
  await tdb?.close();
});

/** Opens `n` connections at once (so the pool really has `n` clients) and returns them idle. */
async function openClients(pool: pg.Pool, n: number): Promise<pg.PoolClient[]> {
  const clients = await Promise.all(Array.from({ length: n }, () => pool.connect()));
  await Promise.all(clients.map((c) => c.query('SELECT 1')));
  for (const c of clients) c.release();
  return clients;
}

/** The server's goodbye on fast shutdown / pg_terminate_backend, as pg's Client emits it. */
function adminTermination(): Error {
  return Object.assign(new Error('terminating connection due to administrator command'), {
    code: '57P01',
    severity: 'FATAL',
  });
}

const socketClosed = (c: pg.PoolClient): boolean =>
  (c as unknown as { connection: { stream: { destroyed: boolean } } }).connection.stream.destroyed;

describe('SS-PLAT-224 a pool closed with end() has no open connection left when end() resolves', () => {
  it('SS-PLAT-224 every pooled socket is closed by the time end() resolves', async () => {
    const pool = createPool({ connectionString: tdb.url('superuser'), max: 3 });
    const clients = await openClients(pool, 3);
    expect(clients.map(socketClosed)).toEqual([false, false, false]);

    await pool.end();

    expect(clients.map(socketClosed)).toEqual([true, true, true]);
  });

  it('SS-PLAT-224 end() with a callback calls it once every socket is closed', async () => {
    const pool = createPool({ connectionString: tdb.url('superuser'), max: 2 });
    const clients = await openClients(pool, 2);
    const seen = await new Promise<boolean[]>((resolve) => {
      pool.end(() => resolve(clients.map(socketClosed)));
    });
    expect(seen).toEqual([true, true]);
  });
});

describe('SS-PLAT-225 a connection the server terminates while end() closes it is not an unhandled error', () => {
  it('SS-PLAT-225 a 57P01 on a connection being closed by end() does not throw and end() still resolves', async () => {
    const pool = createPool({ connectionString: tdb.url('superuser'), max: 1 });
    const [client] = await openClients(pool, 1);
    const ending = pool.end();
    expect(() => client?.emit('error', adminTermination())).not.toThrow();
    await expect(ending).resolves.toBeUndefined();
  });

  it('SS-PLAT-225 outside end(), an idle-connection error still reaches the pool error event (nothing is swallowed)', async () => {
    const pool = createPool({ connectionString: tdb.url('superuser'), max: 1 });
    const [client] = await openClients(pool, 1);
    const seen: unknown[] = [];
    pool.on('error', (e) => seen.push(e));
    const err = adminTermination();
    client?.emit('error', err);
    expect(seen).toEqual([err]);
    await pool.end();
  });

  it('SS-PLAT-225 outside end(), with no pool error listener the idle-connection error is still thrown', async () => {
    const pool = createPool({ connectionString: tdb.url('superuser'), max: 1 });
    const [client] = await openClients(pool, 1);
    expect(() => client?.emit('error', adminTermination())).toThrow(/administrator command/);
    await pool.end();
  });
});
