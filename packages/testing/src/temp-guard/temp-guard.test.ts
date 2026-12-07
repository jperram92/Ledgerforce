/**
 * T-0358 (DL-1420): a lasting guard against tests that leave folders in os.tmpdir(). On
 * 2026-12-07 about 21,600 /tmp/lf-* folders from tests that mkdtemp'd and never removed them
 * filled the disk. These tests run a real vitest with the repository's vitest.config.ts global
 * setup over two probe files and check that the leaking one fails the run and the clean one
 * does not, and that nothing is left behind either way.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const CONFIG = fileURLToPath(new URL('./fixtures/vitest.probe.config.mjs', import.meta.url));
const VITEST = join(REPO, 'node_modules', 'vitest', 'vitest.mjs');

let sandbox = '';
afterEach(() => {
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  sandbox = '';
});

/** Run the probe file `probe` under a private TMPDIR (the sandbox, removed after each test). */
function runProbe(probe: 'leaks' | 'clean'): { code: number | null; output: string } {
  sandbox = mkdtempSync(join(tmpdir(), 'lf-guardtest-'));
  const r = spawnSync(process.execPath, [VITEST, 'run', '--config', CONFIG], {
    cwd: REPO,
    encoding: 'utf8',
    env: {
      ...process.env,
      LF_PROBE: probe,
      TMPDIR: sandbox,
      TMP: sandbox,
      TEMP: sandbox,
      // the outer run's worker settings must not leak into the probe run
      VITEST: '',
      VITEST_WORKER_ID: '',
      VITEST_POOL_ID: '',
      NODE_OPTIONS: '',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
    },
    timeout: 120_000,
  });
  return { code: r.status, output: `${r.stdout ?? ''}\n${r.stderr ?? ''}` };
}

/** What the probe run left in the sandbox, apart from Node's own compile cache. */
function leftInSandbox(): string[] {
  return readdirSync(sandbox).filter((n) => n !== 'node-compile-cache');
}

describe('SS-PLAT-321 the vitest temp guard [T-0358]', () => {
  it('SS-PLAT-321 AC-2 fails a run whose test leaves a folder in os.tmpdir(), names it, and still removes it [T-0358]', () => {
    const r = runProbe('leaks');
    expect(r.output).toContain('1 passed');
    expect(r.code, r.output).not.toBe(0);
    expect(r.output).toMatch(/left 1 folder\(s\) in os\.tmpdir\(\)/);
    expect(r.output).toContain('lf-guard-probe-');
    expect(leftInSandbox()).toEqual([]);
  }, 150_000);

  it('SS-PLAT-321 AC-2 passes a run whose test removes what it creates, and leaves nothing [T-0358]', () => {
    const r = runProbe('clean');
    expect(r.code, r.output).toBe(0);
    expect(r.output).toContain('1 passed');
    expect(leftInSandbox()).toEqual([]);
  }, 150_000);
});
