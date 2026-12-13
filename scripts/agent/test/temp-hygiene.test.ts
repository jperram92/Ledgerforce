// T-0358 (DL-1420): the conductor tests must not leave folders in os.tmpdir(). On 2026-12-07
// about 21,600 /tmp/lf-* folders (lf-conductor 7,445, lf-fakelog 1,119, lf-backlog 1,034, ...)
// filled the disk because these tests mkdtemp'd and never removed anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const TEST_DIR = import.meta.dirname;
const HELPERS = join(TEST_DIR, 'helpers.ts');
const GIT_LIB = join(TEST_DIR, '..', 'lib', 'git.ts');

/** A private TMPDIR for one child process, removed again by the caller. */
function sandbox(): string {
  return mkdtempSync(join(tmpdir(), 'lf-hygiene-'));
}

function runChild(tmp: string, source: string): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    timeout: 60_000,
  });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

test('SS-PLAT-321 AC-2: no conductor test calls mkdtemp itself; all go through tempDir() in helpers.ts [T-0358]', () => {
  const offenders: string[] = [];
  for (const name of readdirSync(TEST_DIR).filter((f) => f.endsWith('.ts')).sort()) {
    if (name === 'helpers.ts' || name === 'temp-hygiene.test.ts') continue;
    const text = readFileSync(join(TEST_DIR, name), 'utf8');
    text.split('\n').forEach((line, i) => {
      if (/\bmkdtemp(Sync)?\b/.test(line)) offenders.push(`${name}:${String(i + 1)}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], 'use tempDir(prefix) from ./helpers.ts, which removes the folder when the test process exits');
});

test('SS-PLAT-321 AC-2: a tempDir() folder (and a makeRepo() repo) is gone once the test process exits [T-0358]', () => {
  const tmp = sandbox();
  try {
    const r = runChild(
      tmp,
      `const h = await import(${JSON.stringify(pathToFileURL(HELPERS).href)});
       const d = h.tempDir('lf-probe-');
       const repo = h.makeRepo();
       console.log(JSON.stringify([d, repo]));`,
    );
    assert.equal(r.code, 0, r.stderr);
    const made = JSON.parse(r.stdout.trim()) as string[];
    assert.equal(made.length, 2);
    for (const dir of made) assert.ok(dir.startsWith(tmp), `${dir} is under the child's TMPDIR`);
    for (const dir of made) assert.equal(existsSync(dir), false, `${dir} was removed at exit`);
    assert.deepEqual(readdirSync(tmp).filter((n) => n.startsWith('lf-')), []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('SS-PLAT-320 AC-1: snapshotToRef removes its temporary git index folder (lf-wip-*) [T-0358]', () => {
  const tmp = sandbox();
  try {
    const r = runChild(
      tmp,
      `const h = await import(${JSON.stringify(pathToFileURL(HELPERS).href)});
       const g = await import(${JSON.stringify(pathToFileURL(GIT_LIB).href)});
       const { readdirSync } = await import('node:fs');
       const { tmpdir } = await import('node:os');
       const repo = h.makeRepo();
       const before = readdirSync(tmpdir()).filter((n) => n.startsWith('lf-wip-')).length;
       g.snapshotToRef(repo, 'wip/probe', 'probe');
       const after = readdirSync(tmpdir()).filter((n) => n.startsWith('lf-wip-')).length;
       console.log(JSON.stringify({ before, after }));`,
    );
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout.trim()), { before: 0, after: 0 });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
