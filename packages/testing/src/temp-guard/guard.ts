/**
 * Temp-folder guard for test runs (T-0358, DL-1420).
 *
 * `startTempGuard()` creates one private folder for the run (`<tmp>/lf-testrun-XXXXXX`) and
 * points TMPDIR/TMP/TEMP at it, so os.tmpdir() in every worker and child process the run starts
 * returns that folder. The returned `stop()` restores the variables, lists what the run left in
 * the folder, removes the folder (everything in it was created by this run, so another agent's
 * concurrent run is never touched) and throws when a test left anything behind — the run then
 * fails, naming the folders, instead of slowly filling the disk (21,600 /tmp/lf-* folders on
 * 2026-12-07, DL-1405).
 */
import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const VARS = ['TMPDIR', 'TMP', 'TEMP'] as const;

/**
 * Names a run may leave because a tool, not a test, puts them there; they are removed with the
 * run folder. `node-compile-cache`: Node's module compile cache (module.enableCompileCache,
 * default os.tmpdir()/node-compile-cache). `.org.chromium.Chromium.*` and
 * `playwright_chromiumdev_profile-*`: scratch folders a headless Chromium (Playwright specs, and
 * db tests that render PDFs) itself sometimes leaves at exit; no test creates or can remove them
 * (DL-1424). `testcontainers-node-<uid>.lock`: the empty file Testcontainers locks on while it
 * starts a container and never removes (DL-1858); the lock itself, `<file>.lock`, is not allowed.
 */
export const TOOL_TEMP_ENTRIES: readonly (string | RegExp)[] = [
  'node-compile-cache',
  /^\.org\.chromium\.Chromium\./,
  /^playwright_chromiumdev_profile-/,
  /^testcontainers-node-\d+\.lock$/,
];

export interface TempGuardOptions {
  /** Further names (exact or pattern) that are expected and not a leak. */
  allow?: readonly (string | RegExp)[];
  /** Where the run folder is created; default os.tmpdir() at start. */
  parent?: string;
}

export interface TempGuard {
  /** The run's private temp folder. */
  readonly dir: string;
  /** Restore TMPDIR/TMP/TEMP, remove the run folder, throw if a test left something in it. */
  stop(): void;
}

/** What the run left in `dir`, sorted, without the allowed tool entries. */
export function leftoverTempEntries(
  dir: string,
  allow: readonly (string | RegExp)[] = [],
): string[] {
  const allowed = [...TOOL_TEMP_ENTRIES, ...allow];
  return readdirSync(dir)
    .filter((name) => !allowed.some((a) => (typeof a === 'string' ? a === name : a.test(name))))
    .sort();
}

export function startTempGuard(options: TempGuardOptions = {}): TempGuard {
  const dir = mkdtempSync(join(options.parent ?? tmpdir(), 'lf-testrun-'));
  // mkdtemp makes 0700; a local test PostgreSQL run as the `postgres` OS user (when tests run as
  // root, start-test-database.ts) must still reach its own folder inside, as it can under /tmp.
  chmodSync(dir, 0o755);
  const previous = VARS.map((v) => [v, process.env[v]] as const);
  for (const v of VARS) process.env[v] = dir;
  let stopped = false;
  return {
    dir,
    stop() {
      if (stopped) return;
      stopped = true;
      for (const [v, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(process.env, v);
        else process.env[v] = value;
      }
      let leaked: string[];
      try {
        leaked = leftoverTempEntries(dir, options.allow);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      if (leaked.length > 0) {
        throw new Error(
          `T-0358 temp guard: the tests left ${String(leaked.length)} folder(s) in os.tmpdir(): ` +
            `${leaked.join(', ')}. Each test must remove what it creates ` +
            `(afterEach/afterAll rmSync(dir, { recursive: true, force: true }), DL-1420). ` +
            `The guard has removed them for this run.`,
        );
      }
    },
  };
}
