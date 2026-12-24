/**
 * Dropping the per-file test databases (T-0495, RQ-0259, DL-1727).
 *
 * Every db test file creates a migrated database (test-db.ts). On one long-lived server — CI's
 * `postgres:17` service through LF_TEST_DATABASE_URL serves gate 2b and gate 2c in turn — about
 * 560 of them used to pile up. Their cumulative statistics then outgrew the container's 64 MB
 * /dev/shm, and a failed DSM resize left a statistics entry without a body that the next reader
 * dereferenced: signal 11 and a restart of every backend (upstream bug, fixed after 17.12).
 *
 * - Each run of the db global setup picks its own prefix, `lf_test_<8 hex>_`, and every database
 *   of the run is named `<prefix><12 hex>`.
 * - `dropTestDatabase` (from TestDatabase.close()) drops one database WITHOUT FORCE: a connection
 *   the test still holds is never cut off. It never throws, so a failed drop cannot replace the
 *   error of a test that calls close() in a `finally`; it reports why and leaves the database for
 *   the sweep.
 * - `dropRunDatabases` (global teardown, when every test file has finished) drops what is left
 *   with this run's prefix, WITH (FORCE). It matches the prefix literally (starts_with, not LIKE,
 *   where `_` is a wildcard) and refuses any prefix that is not a run prefix, so it never touches
 *   a developer's own database on LF_TEST_DATABASE_URL, a database of another run on the same
 *   server, or one from a run before this harness.
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';

/** `lf_test_` + 8 lowercase hex + `_`: the only prefix dropRunDatabases accepts. */
export const RUN_PREFIX_PATTERN = /^lf_test_[0-9a-f]{8}_$/;

export function newRunDatabasePrefix(): string {
  return `lf_test_${randomBytes(4).toString('hex')}_`;
}

function assertRunPrefix(prefix: string): void {
  if (!RUN_PREFIX_PATTERN.test(prefix)) {
    throw new Error(`not a test-run database prefix: ${JSON.stringify(prefix)}`);
  }
}

/** A database name of this run: `<prefix><12 hex>`. */
export function isRunDatabaseName(prefix: string, name: string): boolean {
  assertRunPrefix(prefix);
  return name.startsWith(prefix) && /^[0-9a-f]{12}$/.test(name.slice(prefix.length));
}

export type DropOutcome = { dropped: true } | { dropped: false; reason: string };

/**
 * Drop one test database of the run, without FORCE. Resolves, never rejects: a refusal (another
 * session is connected, SQLSTATE 55006) or any other failure comes back as `dropped: false`.
 */
export async function dropTestDatabase(
  connect: () => Promise<pg.Client>,
  prefix: string,
  name: string,
): Promise<DropOutcome> {
  try {
    if (!isRunDatabaseName(prefix, name)) {
      return { dropped: false, reason: `not a database of this run: ${name}` };
    }
    const client = await connect();
    try {
      await client.query(`DROP DATABASE IF EXISTS "${name}"`);
      return { dropped: true };
    } finally {
      await client.end();
    }
  } catch (err) {
    const e = err as { code?: unknown; message?: unknown };
    const code = typeof e.code === 'string' ? `${e.code} ` : '';
    const message = typeof e.message === 'string' ? e.message : String(err);
    return { dropped: false, reason: `${code}${message}` };
  }
}

/**
 * Drop every database whose name starts with this run's prefix, WITH (FORCE). Tries them all,
 * then throws one error naming those it could not drop. Returns the names dropped.
 */
export async function dropRunDatabases(client: pg.ClientBase, prefix: string): Promise<string[]> {
  assertRunPrefix(prefix);
  const { rows } = await client.query<{ datname: string }>(
    'SELECT datname FROM pg_catalog.pg_database WHERE pg_catalog.starts_with(datname, $1) ORDER BY datname',
    [prefix],
  );
  const dropped: string[] = [];
  const failed: string[] = [];
  for (const { datname } of rows) {
    if (!isRunDatabaseName(prefix, datname)) continue;
    try {
      await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
      dropped.push(datname);
    } catch (err) {
      failed.push(`${datname}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failed.length > 0) {
    throw new Error(
      `could not drop ${String(failed.length)} test database(s): ${failed.join('; ')}`,
    );
  }
  return dropped;
}
