/**
 * Vitest globalSetup for the `db` project: one throw-away PostgreSQL server per run
 * (startTestDatabase — Testcontainers, local initdb cluster, or LF_TEST_DATABASE_URL), with the
 * cluster bootstrap (roles) applied once. Test files get the connection info via
 * `inject('lfTestDb')` and create their own databases (see test-db.ts), named with this run's
 * `databasePrefix`. Teardown drops every database still carrying that prefix, and only those
 * (T-0495, RQ-0259, test-db-cleanup.ts), before it stops the server.
 */
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { bootstrapCluster } from '../bootstrap.ts';
import { startTestDatabase } from './start-test-database.ts';
import { dropRunDatabases, newRunDatabasePrefix } from './test-db-cleanup.ts';

export interface LfTestDbInfo {
  mode: string;
  host: string;
  port: number;
  superuser: string;
  superuserPassword: string | null;
  rolePassword: string;
  /** `lf_test_<8 hex>_`: every database of this run starts with it (test-db-cleanup.ts). */
  databasePrefix: string;
}

declare module 'vitest' {
  export interface ProvidedContext {
    lfTestDb: LfTestDbInfo;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const server = await startTestDatabase();
  const rolePassword = process.env['LF_TEST_ROLE_PASSWORD'] ?? 'lf_test_only_password';
  const databasePrefix = newRunDatabasePrefix();
  const admin = new pg.Client({ connectionString: server.connectionString('postgres') });
  await admin.connect();
  try {
    await bootstrapCluster(admin, {
      migrator: rolePassword,
      app: rolePassword,
      backup: rolePassword,
    });
  } finally {
    await admin.end();
  }
  console.log(
    `[db] test PostgreSQL ready (${server.mode}) on ${server.host}:${String(server.port)}`,
  );
  project.provide('lfTestDb', {
    mode: server.mode,
    host: server.host,
    port: server.port,
    superuser: server.superuser,
    superuserPassword: server.superuserPassword ?? null,
    rolePassword,
    databasePrefix,
  });
  return async () => {
    try {
      const sweep = new pg.Client({ connectionString: server.connectionString('postgres') });
      await sweep.connect();
      try {
        const dropped = await dropRunDatabases(sweep, databasePrefix);
        if (dropped.length > 0) {
          console.log(`[db] dropped ${String(dropped.length)} test database(s) left by this run`);
        }
      } finally {
        await sweep.end();
      }
    } finally {
      await server.stop();
    }
  };
}
