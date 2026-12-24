/**
 * SS-PLAT-520 (T-0495, RQ-0259, DL-1727): the db test harness drops its databases, so one
 * long-lived server (CI's postgres service across gates 2b and 2c) no longer piles up hundreds of
 * them until the cumulative statistics outgrow /dev/shm and 17.12 segfaults.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inject } from 'vitest';
import { createTestDatabase } from './test-db.ts';
import {
  dropRunDatabases,
  dropTestDatabase,
  isRunDatabaseName,
  newRunDatabasePrefix,
  RUN_PREFIX_PATTERN,
} from './test-db-cleanup.ts';

const info = inject('lfTestDb');

function url(database: string): string {
  const auth =
    info.superuserPassword === null
      ? encodeURIComponent(info.superuser)
      : `${encodeURIComponent(info.superuser)}:${encodeURIComponent(info.superuserPassword)}`;
  return `postgres://${auth}@${info.host}:${String(info.port)}/${database}`;
}

async function connect(database = 'postgres'): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url(database) });
  await c.connect();
  return c;
}

const root = new pg.Client({ connectionString: url('postgres') });
beforeAll(async () => {
  await root.connect();
});
afterAll(async () => {
  await root.end();
});

async function exists(name: string): Promise<boolean> {
  const r = await root.query('SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1', [name]);
  return r.rowCount === 1;
}

const hex12 = () => randomBytes(6).toString('hex');

describe('SS-PLAT-520 createTestDatabase().close() drops its database [T-0495]', () => {
  it('names the database with this run prefix and drops it on close', async () => {
    expect(info.databasePrefix).toMatch(RUN_PREFIX_PATTERN);
    const tdb = await createTestDatabase({ migrate: false });
    expect(isRunDatabaseName(info.databasePrefix, tdb.name)).toBe(true);
    expect(await exists(tdb.name)).toBe(true);
    await tdb.close();
    expect(await exists(tdb.name)).toBe(false);
  });

  it('drops a migrated database too', async () => {
    const tdb = await createTestDatabase({ migrate: true });
    await tdb.app.selectFrom('app.tenant').select('id').limit(1).execute();
    await tdb.close();
    expect(await exists(tdb.name)).toBe(false);
  });

  it('never cuts off a session the test still holds: close() resolves, warns, keeps the database', async () => {
    const tdb = await createTestDatabase({ migrate: false });
    const held = await connect(tdb.name);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(tdb.close()).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(tdb.name));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('55006'));
      // the held session still works: nothing was terminated
      expect((await held.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
      expect(await exists(tdb.name)).toBe(true);
    } finally {
      warn.mockRestore();
      await held.end();
      await root.query(`DROP DATABASE IF EXISTS "${tdb.name}"`);
    }
  });

  it('a failed drop cannot replace the error of a test that closes in finally', async () => {
    const tdb = await createTestDatabase({ migrate: false });
    const held = await connect(tdb.name);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const failing = async () => {
        try {
          throw new Error('the assertion that failed');
        } finally {
          await tdb.close();
        }
      };
      await expect(failing()).rejects.toThrow('the assertion that failed');
    } finally {
      warn.mockRestore();
      await held.end();
      await root.query(`DROP DATABASE IF EXISTS "${tdb.name}"`);
    }
  });
});

describe('SS-PLAT-520 dropTestDatabase never throws [T-0495]', () => {
  it('refuses a name outside the run prefix without connecting', async () => {
    const connectSpy = vi.fn(() => connect());
    const out = await dropTestDatabase(connectSpy, info.databasePrefix, 'ledgerforce');
    expect(out).toEqual({ dropped: false, reason: 'not a database of this run: ledgerforce' });
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it('reports a connection failure instead of throwing', async () => {
    const out = await dropTestDatabase(
      () => Promise.reject(new Error('connect ECONNREFUSED')),
      info.databasePrefix,
      `${info.databasePrefix}${hex12()}`,
    );
    expect(out).toEqual({ dropped: false, reason: 'connect ECONNREFUSED' });
  });
});

describe('SS-PLAT-520 dropRunDatabases sweeps only this run [T-0495]', () => {
  it('drops only databases of the given run prefix, with FORCE, and nothing else', async () => {
    const prefix = newRunDatabasePrefix();
    const otherRun = newRunDatabasePrefix();
    const mine = [`${prefix}${hex12()}`, `${prefix}${hex12()}`];
    // LIKE would match these ('_' is a wildcard); starts_with must not.
    const lookalike = `${prefix.slice(0, -1)}x${hex12()}`;
    const wildcardTwin = `${prefix.replace('lf_test_', 'lfxtestx')}${hex12()}`;
    const foreign = [
      `${otherRun}${hex12()}`, // another run on the same server
      `lf_test_${hex12()}`, // a run before this harness
      `${prefix}developer_db`, // the prefix, but not a harness name
      lookalike,
      wildcardTwin,
    ];
    for (const n of [...mine, ...foreign]) await root.query(`CREATE DATABASE "${n}"`);
    const held = await connect(mine[0]);
    held.on('error', () => undefined); // FORCE terminates it
    try {
      const dropped = await dropRunDatabases(root, prefix);
      expect(dropped.sort()).toEqual([...mine].sort());
      for (const n of mine) expect(await exists(n)).toBe(false);
      for (const n of foreign) expect(await exists(n)).toBe(true);
    } finally {
      await held.end().catch(() => undefined);
      for (const n of [...mine, ...foreign]) {
        await root.query(`DROP DATABASE IF EXISTS "${n}" WITH (FORCE)`);
      }
    }
  });

  it('refuses any prefix that is not a run prefix', async () => {
    for (const bad of [
      '',
      'lf_test_',
      'lf_%',
      'lf_test_0123456_',
      'ledgerforce',
      'lf_test_ABCDEF01_',
    ]) {
      await expect(dropRunDatabases(root, bad)).rejects.toThrow('not a test-run database prefix');
    }
  });
});
