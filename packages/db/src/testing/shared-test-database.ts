/**
 * One database server for a whole Playwright run (DL-1863). Specs that start the real API
 * (apps/api/e2e/real-api-server.ts) each called startTestDatabase(), so with Docker a container
 * started and stopped while other specs loaded pages. That changes the machine's network, and
 * Chromium aborts every request in flight (ERR_NETWORK_CHANGED): the page stays empty. Here the
 * container starts before the first browser and stops after the last; specs find it through
 * LF_TEST_DATABASE_URL and create their own databases in it. Without Docker (a local cluster on
 * 127.0.0.1, or a given server) the network does not change and nothing is done.
 */
import {
  startTestDatabase,
  testDatabaseMode,
  type TestDatabaseServer,
  type TestDbMode,
} from './start-test-database.ts';

type MutableEnv = Record<string, string | undefined>;
const URL_KEY = 'LF_TEST_DATABASE_URL';

export async function startSharedTestDatabase(
  env: MutableEnv = process.env,
  deps: {
    modeOf: (env: MutableEnv) => Promise<TestDbMode>;
    start: (env: MutableEnv) => Promise<TestDatabaseServer>;
  } = { modeOf: testDatabaseMode, start: startTestDatabase },
): Promise<() => Promise<void>> {
  if ((await deps.modeOf(env)) !== 'docker') return () => Promise.resolve();
  const server = await deps.start(env);
  env[URL_KEY] = server.connectionString('postgres');
  return async () => {
    Reflect.deleteProperty(env, URL_KEY);
    await server.stop();
  };
}
