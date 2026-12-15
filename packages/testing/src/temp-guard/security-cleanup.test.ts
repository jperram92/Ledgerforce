/**
 * SS-PLAT-320 (T-0424, DL-1556; T-0370 security review I-1): the CI security-gate contract suites
 * remove their temp folders in a file-level after() hook. A removal that throws (for example EACCES
 * on a folder part-owned by the ZAP container's user) must only warn: it may never turn a run whose
 * gate checks all passed into a failed step. Where removal can succeed, temp-leak-count.test.ts
 * still asserts that nothing is left behind.
 *
 * The preload makes rmSync throw for the suites' own folders. Only the fail-closed checks run, as
 * they pass without Docker (DOCKER_HOST points at a socket that does not exist), and they create
 * temp folders through the same helper as every other check.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const PRELOAD = fileURLToPath(new URL('./fixtures/rm-fails.preload.mjs', import.meta.url));

let sandbox = '';
afterEach(() => {
  // The folders the suite could not remove are removed here, with the real rmSync.
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  sandbox = '';
});

describe('SS-PLAT-320 a security suite whose temp-folder removal fails still passes, with a warning [T-0424]', () => {
  it.each([
    [
      'scanners',
      'malformed scanner configuration and missing input fail closed',
      'lf-security-fixture-',
    ],
    ['dast', 'DAST fails closed when the target cannot be reached', 'lf-dast-'],
  ])(
    'SS-PLAT-320 the %s suite exits 0 and warns when rmSync throws in after() [T-0424]',
    (suite, pattern, prefix) => {
      sandbox = mkdtempSync(join(tmpdir(), 'lf-rmfailtest-'));
      const r = spawnSync(
        process.execPath,
        ['--test', '--test-name-pattern', pattern, `tests/security/${suite}.contract.test.mjs`],
        {
          cwd: REPO,
          encoding: 'utf8',
          env: {
            ...process.env,
            TMPDIR: sandbox,
            NODE_OPTIONS: `--import=${PRELOAD}`,
            DOCKER_HOST: `unix://${join(REPO, 'no-docker-here-T-0424.sock')}`,
            VITEST: '',
            VITEST_WORKER_ID: '',
            VITEST_POOL_ID: '',
            FORCE_COLOR: '0',
            NO_COLOR: '1',
          },
          timeout: 120_000,
        },
      );
      const output = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
      // The selected check ran and passed: the run is not empty.
      expect(output, output).toMatch(/# pass 1\b/);
      expect(output, output).toMatch(/# fail 0\b/);
      // The removal really failed (folders remain), was reported as a warning, and the run is green.
      const left = readdirSync(sandbox).filter((n) => n.startsWith(prefix));
      expect(left.length, output).toBeGreaterThan(0);
      expect(output).toMatch(/warning: could not remove temp folder/);
      expect(output).toContain('EACCES');
      expect(r.status, output).toBe(0);
    },
    150_000,
  );
});
