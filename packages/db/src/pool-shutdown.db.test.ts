/**
 * SS-PLAT-226 / SS-PLAT-227 — createPool's end() is bounded and its shutdown errors leave a trace
 * (T-0278, security review r15 F1-F3, RQ-0203).
 *
 * end() waits for every connection to close (T-0247), but a peer that never answers the FIN (a
 * partition, a half-open session after failover, a hung proxy) would keep it waiting until the
 * kernel gives up (~15 min). It now waits at most `endTimeoutMs` (default 5 s), then destroys the
 * remaining sockets and logs how many. Errors on connections it is closing are logged at debug
 * (SQLSTATE, no connection string) by one listener that end() adds once and removes afterwards;
 * the callback form receives errors and a second end() is the same drain, not a second one.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPool, DEFAULT_END_TIMEOUT_MS, type PoolLogger } from './pool.ts';
import { startTcpProxy, type TcpProxy } from './testing/tcp-proxy.ts';
import { createTestDatabase, type TestDatabase } from './testing/test-db.ts';

let tdb: TestDatabase;
const proxies: TcpProxy[] = [];

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: false });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(proxies.splice(0).map((p) => p.close()));
});

afterAll(async () => {
  await tdb?.close();
});

interface Logged {
  level: 'debug' | 'warn';
  message: string;
  fields: Record<string, unknown>;
}

function recordingLogger(): { logger: PoolLogger; logged: Logged[] } {
  const logged: Logged[] = [];
  return {
    logged,
    logger: {
      debug: (message, fields) => logged.push({ level: 'debug', message, fields }),
      warn: (message, fields) => logged.push({ level: 'warn', message, fields }),
    },
  };
}

async function proxy(): Promise<TcpProxy> {
  const p = await startTcpProxy(tdb.url('superuser'));
  proxies.push(p);
  return p;
}

async function openClients(pool: pg.Pool, n: number): Promise<pg.PoolClient[]> {
  const clients = await Promise.all(Array.from({ length: n }, () => pool.connect()));
  await Promise.all(clients.map((c) => c.query('SELECT 1')));
  for (const c of clients) c.release();
  return clients;
}

const socketClosed = (c: pg.PoolClient): boolean =>
  (c as unknown as { connection: { stream: { destroyed: boolean } } }).connection.stream.destroyed;

function adminTermination(): Error {
  return Object.assign(new Error('terminating connection due to administrator command'), {
    code: '57P01',
    severity: 'FATAL',
  });
}

describe('SS-PLAT-226 end() is bounded when the server never closes the connection', () => {
  it('SS-PLAT-226 after the bound, end() destroys the half-open sockets, logs how many and resolves', async () => {
    const p = await proxy();
    const { logger, logged } = recordingLogger();
    const pool = createPool({ connectionString: p.url, max: 2 }, { endTimeoutMs: 300, logger });
    const clients = await openClients(pool, 2);
    p.freeze();

    const started = performance.now();
    await pool.end();
    const elapsed = performance.now() - started;

    expect(clients.map(socketClosed)).toEqual([true, true]);
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(3_000);
    expect(logged.filter((l) => l.level === 'warn')).toEqual([
      {
        level: 'warn',
        message: 'pool end() timed out; destroyed the remaining connections',
        fields: { destroyed: 2, endTimeoutMs: 300 },
      },
    ]);
  });

  it('SS-PLAT-226 the default bound is 5 s', async () => {
    expect(DEFAULT_END_TIMEOUT_MS).toBe(5_000);
    const p = await proxy();
    const { logger, logged } = recordingLogger();
    const pool = createPool({ connectionString: p.url, max: 1 }, { logger });
    const clients = await openClients(pool, 1);
    p.freeze();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    let resolved = false;
    const ending = pool.end().then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_END_TIMEOUT_MS - 1);
    expect(resolved).toBe(false);
    expect(clients.map(socketClosed)).toEqual([false]);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await ending;

    expect(clients.map(socketClosed)).toEqual([true]);
    expect(logged.find((l) => l.level === 'warn')?.fields).toEqual({
      destroyed: 1,
      endTimeoutMs: DEFAULT_END_TIMEOUT_MS,
    });
  });

  it('SS-PLAT-226 a server that answers closes within the bound: nothing is destroyed or logged', async () => {
    const p = await proxy();
    const { logger, logged } = recordingLogger();
    const pool = createPool({ connectionString: p.url, max: 2 }, { endTimeoutMs: 30_000, logger });
    const clients = await openClients(pool, 2);

    await pool.end();

    expect(clients.map(socketClosed)).toEqual([true, true]);
    expect(logged).toEqual([]);
  });

  it('SS-PLAT-226 a client still checked out when the bound expires is destroyed too, without an unhandled error', async () => {
    const p = await proxy();
    const { logger, logged } = recordingLogger();
    const pool = createPool({ connectionString: p.url, max: 1 }, { endTimeoutMs: 200, logger });
    const leaked = await pool.connect();
    await leaked.query('SELECT 1');

    await pool.end();

    expect(socketClosed(leaked)).toBe(true);
    expect(logged.find((l) => l.level === 'warn')?.fields).toEqual({
      destroyed: 1,
      endTimeoutMs: 200,
    });
  });
});

describe('SS-PLAT-227 shutdown errors are logged at debug by one listener that end() removes', () => {
  it('SS-PLAT-227 an error on a connection end() is closing is logged at debug with its SQLSTATE and no connection string', async () => {
    const { logger, logged } = recordingLogger();
    const pool = createPool({ connectionString: tdb.url('superuser'), max: 1 }, { logger });
    const [client] = await openClients(pool, 1);
    const ending = pool.end();
    expect(() => client?.emit('error', adminTermination())).not.toThrow();
    await ending;

    const debug = logged.filter((l) => l.level === 'debug');
    expect(debug).toEqual([
      {
        level: 'debug',
        message: 'pool connection error during end()',
        fields: {
          code: '57P01',
          severity: 'FATAL',
          message: 'terminating connection due to administrator command',
        },
      },
    ]);
    expect(JSON.stringify(debug)).not.toContain(tdb.url('superuser'));
  });

  it('SS-PLAT-227 end() adds exactly one pool error listener while it runs and removes it when it resolves', async () => {
    const pool = createPool({ connectionString: tdb.url('superuser'), max: 1 });
    await openClients(pool, 1);
    expect(pool.listenerCount('error')).toBe(0);
    const first = pool.end();
    const second = pool.end();
    expect(pool.listenerCount('error')).toBe(1);
    await Promise.all([first, second]);
    expect(pool.listenerCount('error')).toBe(0);
  });

  it('SS-PLAT-227 a second end() is a no-op that resolves with the first, not a pg-pool rejection', async () => {
    const pool = createPool({ connectionString: tdb.url('superuser'), max: 1 });
    const [client] = await openClients(pool, 1);
    await pool.end();
    await expect(pool.end()).resolves.toBeUndefined();
    const viaCallback = await new Promise<unknown>((resolve) => {
      pool.end((err) => resolve(err));
    });
    expect(viaCallback).toBeUndefined();
    expect(client && socketClosed(client)).toBe(true);
  });

  it('SS-PLAT-227 the callback form receives an error that ends the drain', async () => {
    const boom = new Error('pg-pool end failed');
    vi.spyOn(pg.Pool.prototype, 'end').mockRejectedValueOnce(boom);
    const pool = createPool({ connectionString: tdb.url('superuser'), max: 1 });
    const received = await new Promise<unknown>((resolve) => {
      pool.end((err) => resolve(err));
    });
    expect(received).toBe(boom);
  });
});
