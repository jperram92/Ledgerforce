/**
 * SS-PLAT-229 — the API keeps serving when the database drops one of its connections, and its
 * pool drains on close (T-0275, RQ-0204, security review r15 F4).
 *
 * The server really terminates the API's backends: an idle one, and one checked out with no query
 * running (as the bills-mailbox Test connection's idle_in_transaction_session_timeout would). Each
 * is logged at warn, the work on the dead connection fails, and /health answers 200 again on a
 * new connection. Before T-0275 each was an uncaught exception that would exit the API.
 */
import 'reflect-metadata';
import type { PoolLogger } from '@ledgerforce/db';
import { createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let tdb: TestDatabase;
let api: Api;
let closed = false;
const warns: { message: string; fields: Record<string, unknown> }[] = [];
let waiters: (() => void)[] = [];
const logger: PoolLogger = {
  debug: () => undefined,
  warn: (message, fields) => {
    warns.push({ message, fields });
    const w = waiters;
    waiters = [];
    for (const resolve of w) resolve();
  },
};
const nextWarn = (): Promise<void> => new Promise((resolve) => waiters.push(resolve));

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  api = await createApi({ databaseUrl: tdb.url('lf_app'), poolLogger: logger });
});
afterAll(async () => {
  if (!closed) await api.close();
  await tdb.close();
});

const pidQuery = sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`;

async function terminate(pid: number): Promise<void> {
  const { rows } = await tdb.admin.query<{ ok: boolean }>('SELECT pg_terminate_backend($1) AS ok', [
    pid,
  ]);
  expect(rows[0]?.ok).toBe(true);
}

async function health(): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${api.url}/health`);
  return { status: res.status, body: await res.json() };
}

async function appBackends(): Promise<number> {
  const { rows } = await tdb.admin.query<{ n: string }>(
    `SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND usename = 'lf_app'`,
  );
  return Number(rows[0]?.n);
}

describe('SS-PLAT-229 the API survives a terminated connection and drains its pool on close', () => {
  it('SS-PLAT-229 an idle API connection terminated by the server is logged and /health recovers', async () => {
    expect(await health()).toEqual({ status: 200, body: { status: 'ok', db: 'ok' } });
    const pid = (await pidQuery.execute(api.db)).rows[0]?.pid ?? -1;
    const warned = nextWarn();

    await terminate(pid);
    await warned;

    expect(warns.at(-1)).toEqual({
      message: 'idle pool connection lost',
      fields: {
        code: '57P01',
        severity: 'FATAL',
        message: 'terminating connection due to administrator command',
      },
    });
    expect(await health()).toEqual({ status: 200, body: { status: 'ok', db: 'ok' } });
  });

  it('SS-PLAT-229 a checked-out API connection terminated with no query running fails its work only', async () => {
    await api.db.connection().execute(async (conn) => {
      await sql`BEGIN`.execute(conn);
      const pid = (await pidQuery.execute(conn)).rows[0]?.pid ?? -1;
      const warned = nextWarn();
      await terminate(pid);
      await warned;
      expect(warns.at(-1)?.message).toBe('checked-out pool connection lost');
      await expect(sql`SELECT 1`.execute(conn)).rejects.toThrow(/not queryable/);
    });
    expect(await health()).toEqual({ status: 200, body: { status: 'ok', db: 'ok' } });
  });

  it('SS-PLAT-229 close() resolves only after the API pool connections are gone', async () => {
    await Promise.all([health(), health(), health()]);
    expect(await appBackends()).toBeGreaterThan(0);
    await api.close();
    closed = true;
    expect(await appBackends()).toBe(0);
  });
});
