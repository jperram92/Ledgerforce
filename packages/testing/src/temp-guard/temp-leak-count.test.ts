/**
 * SS-PLAT-320 (T-0358, DL-1420): tests remove the temp folders they create. The measuring script
 * scripts/test/temp-leak-count.sh runs a command under a private TMPDIR and counts what it left;
 * here it is checked on a command that leaks and on the unit test files that leaked on
 * 2026-12-07 (about 21,600 /tmp/lf-* folders filled the disk).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const SCRIPT = join(REPO, 'scripts', 'test', 'temp-leak-count.sh');
const VITEST = join(REPO, 'node_modules', 'vitest', 'vitest.mjs');

let sandbox = '';
afterEach(() => {
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  sandbox = '';
});

/** Run temp-leak-count.sh with its private folder created inside a sandbox removed afterwards. */
function count(
  command: string[],
  extraEnv: Record<string, string> = {},
): { code: number | null; output: string } {
  sandbox = mkdtempSync(join(tmpdir(), 'lf-leakcounttest-'));
  const r = spawnSync('bash', [SCRIPT, '--', ...command], {
    cwd: REPO,
    encoding: 'utf8',
    env: {
      ...process.env,
      TMPDIR: sandbox,
      VITEST: '',
      VITEST_WORKER_ID: '',
      VITEST_POOL_ID: '',
      NODE_OPTIONS: '',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      ...extraEnv,
    },
    timeout: 120_000,
  });
  return { code: r.status, output: `${r.stdout ?? ''}\n${r.stderr ?? ''}` };
}

describe('SS-PLAT-320 temp folders are removed by the tests that create them [T-0358]', () => {
  it('SS-PLAT-320 AC-1 temp-leak-count.sh reports a command that leaves a folder, and removes it [T-0358]', () => {
    const r = count([
      process.execPath,
      '-e',
      "const fs=require('node:fs'),os=require('node:os'),p=require('node:path');fs.mkdtempSync(p.join(os.tmpdir(),'lf-countprobe-'))",
    ]);
    expect(r.code, r.output).toBe(1);
    expect(r.output).toContain('temp-leak-count: before=0 after=1 (command exit 0)');
    expect(r.output).toMatch(/leaked\s+1 lf-countprobe/);
    expect(readdirSync(sandbox)).toEqual([]);
  }, 60_000);

  it('SS-PLAT-320 AC-1 the unit test files that leaked on 2026-12-07 leave nothing behind [T-0358]', () => {
    const r = count([
      process.execPath,
      VITEST,
      'run',
      '--project',
      'unit',
      'packages/shared/src/crypto/transit-kms.test.ts',
      'packages/shared/src/crypto/envelope.test.ts',
      'packages/db/src/migrate.test.ts',
      'packages/db/src/testing/start-test-database.test.ts',
      'packages/testing/src/evidence/manifest.test.ts',
      'packages/testing/src/evidence/record-tests.test.ts',
    ]);
    expect(r.code, r.output).toBe(0);
    expect(r.output).toContain('temp-leak-count: before=0 after=0 (command exit 0)');
    expect(readdirSync(sandbox)).toEqual([]);
  }, 150_000);

  // T-0370: the CI security-gate contract suites run under plain `node --test` (security.yml),
  // outside the vitest/Playwright guards, so they are measured here. DOCKER_HOST points at a socket
  // that does not exist, so every scanner fails at once and the run stays fast and the same on
  // every machine; the folders are still created and must still be removed. The suites' own
  // verdicts need Docker and are not checked here (any exit code), only what they leave behind.
  it.each(['scanners', 'dast'])(
    'SS-PLAT-320 AC-1 the %s security contract suite leaves no lf-* temp folder behind [T-0370]',
    (suite) => {
      const r = count([process.execPath, '--test', `tests/security/${suite}.contract.test.mjs`], {
        DOCKER_HOST: `unix://${join(REPO, 'no-docker-here-T-0370.sock')}`,
      });
      expect(r.output).toMatch(/temp-leak-count: before=0 after=0 \(command exit \d+\)/);
      expect(readdirSync(sandbox)).toEqual([]);
    },
    150_000,
  );
});
