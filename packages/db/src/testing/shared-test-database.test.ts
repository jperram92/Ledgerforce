/**
 * DL-1863: browser specs that start the real API share one database container per Playwright run.
 * A container that starts or stops changes the machine's network, and Chromium then drops the
 * requests of every page that is loading (ERR_NETWORK_CHANGED), so other specs saw an empty page.
 */
import { describe, expect, it, vi } from 'vitest';
import { startSharedTestDatabase } from './shared-test-database.ts';
import type { TestDatabaseServer, TestDbMode } from './start-test-database.ts';

const URL_KEY = 'LF_TEST_DATABASE_URL';
function fixture(mode: TestDbMode) {
  const stop = vi.fn(() => Promise.resolve());
  const start = vi.fn(() =>
    Promise.resolve({
      connectionString: (db: string) => `postgres://127.0.0.1:5555/${db}`,
      stop,
    } as unknown as TestDatabaseServer),
  );
  return { start, stop, modeOf: () => Promise.resolve(mode) };
}

describe('startSharedTestDatabase (DL-1863)', () => {
  it('docker: one server, its URL for every spec; stopped once and the variable removed at the end', async () => {
    const env: Record<string, string | undefined> = {};
    const f = fixture('docker');
    const stop = await startSharedTestDatabase(env, f);
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(env[URL_KEY]).toBe('postgres://127.0.0.1:5555/postgres');
    expect(f.stop).not.toHaveBeenCalled();
    await stop();
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(URL_KEY in env).toBe(false);
  });

  it('local and external: nothing is started, nothing is changed', async () => {
    for (const mode of ['local', 'external'] as const) {
      const env: Record<string, string | undefined> =
        mode === 'external' ? { [URL_KEY]: 'postgres://db.example/postgres' } : {};
      const before = { ...env };
      const f = fixture(mode);
      await (
        await startSharedTestDatabase(env, f)
      )();
      expect(f.start).not.toHaveBeenCalled();
      expect(env).toEqual(before);
    }
  });
});
