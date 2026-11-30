/**
 * SS-PLAT-229 — the scheduler's heartbeat pool survives a connection the server drops and keeps
 * reporting health (T-0275, RQ-0204, security review r15 F4).
 *
 * The scheduler (lf_migrator) checks the database every 10 s with `SELECT 1` and touches its
 * heartbeat file on success. Before T-0275 its pool was a bare pg.Pool: a terminated idle
 * connection, or one terminated during the check, was an uncaught exception that exited the
 * process. Now it is logged at warn, the check that hit it fails (no heartbeat), and the next
 * check runs on a new connection.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PoolLogger } from '@ledgerforce/db';
import { createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { beat, heartbeatPool } from './heartbeat.ts';

let tdb: TestDatabase;
let dir: string;

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  dir = mkdtempSync(join(tmpdir(), 'lf-heartbeat-'));
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await tdb?.close();
});

function recordingLogger(): { logger: PoolLogger; warns: string[]; nextWarn: () => Promise<void> } {
  const warns: string[] = [];
  let waiters: (() => void)[] = [];
  return {
    warns,
    logger: {
      debug: () => undefined,
      warn: (message) => {
        warns.push(message);
        const w = waiters;
        waiters = [];
        for (const resolve of w) resolve();
      },
    },
    nextWarn: () => new Promise((resolve) => waiters.push(resolve)),
  };
}

async function terminate(pid: number): Promise<void> {
  const { rows } = await tdb.admin.query<{ ok: boolean }>('SELECT pg_terminate_backend($1) AS ok', [
    pid,
  ]);
  expect(rows[0]?.ok).toBe(true);
}

async function backendPid(): Promise<number> {
  const { rows } = await tdb.admin.query<{ pid: number }>(
    `SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND usename = 'lf_migrator' AND pid <> pg_backend_pid()`,
  );
  expect(rows).toHaveLength(1);
  return rows[0]?.pid ?? -1;
}

async function waitUntilActive(pid: number): Promise<void> {
  for (;;) {
    const { rows } = await tdb.admin.query<{ state: string | null }>(
      'SELECT state FROM pg_stat_activity WHERE pid = $1',
      [pid],
    );
    if (rows[0]?.state === 'active') return;
  }
}

describe('SS-PLAT-229 the scheduler heartbeat pool survives a terminated connection', () => {
  it('SS-PLAT-229 an idle heartbeat connection terminated by the server is logged; the next beat reconnects', async () => {
    const { logger, warns, nextWarn } = recordingLogger();
    const file = join(dir, 'idle');
    const pool = heartbeatPool(tdb.url('lf_migrator'), logger);
    expect(await beat(pool, file)).toBe(true);
    const first = readFileSync(file, 'utf8');
    const warned = nextWarn();

    await terminate(await backendPid());
    await warned;

    expect(warns).toEqual(['idle pool connection lost']);
    expect(await beat(pool, file)).toBe(true);
    expect(readFileSync(file, 'utf8') >= first).toBe(true);
    await pool.end();
  });

  it('SS-PLAT-229 a heartbeat terminated mid-query fails that query only; the next beat reconnects', async () => {
    // pool.query() holds its own client error listener while the query runs and releases the
    // client with the error, so pg-pool discards it before the socket closes: nothing to log,
    // nothing thrown. This pins that path (it already held before T-0275; see RQ-0204).
    const { logger } = recordingLogger();
    const file = join(dir, 'in-use');
    const pool = heartbeatPool(tdb.url('lf_migrator'), logger);
    expect(await beat(pool, file)).toBe(true);
    const pid = await backendPid();
    const slow = pool.query('SELECT pg_sleep(30)').then(
      () => null,
      (e: unknown) => e,
    );
    await waitUntilActive(pid);

    await terminate(pid);

    expect(await slow).toMatchObject({ code: '57P01' });
    expect(await beat(pool, file)).toBe(true);
    expect(await backendPid()).not.toBe(pid);
    await pool.end();
  });
});
