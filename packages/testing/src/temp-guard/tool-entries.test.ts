/**
 * T-0358 (DL-1858): what the temp guard accepts from Testcontainers. Its withFileLock writes an
 * empty file `testcontainers-node-<uid>.lock` into os.tmpdir() and never removes it; the lock
 * itself is the folder `<file>.lock`, which it does remove, so that one left behind is a leak.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { leftoverTempEntries } from './guard.ts';

let dir = '';
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('SS-PLAT-321 the temp guard and Testcontainers [T-0358]', () => {
  it('accepts the empty lock file Testcontainers leaves, and nothing that only looks like it', () => {
    dir = mkdtempSync(join(tmpdir(), 'lf-guard-tool-'));
    writeFileSync(join(dir, 'testcontainers-node-1001.lock'), '');
    expect(leftoverTempEntries(dir)).toEqual([]);

    mkdirSync(join(dir, 'testcontainers-node-1001.lock.lock'));
    mkdirSync(join(dir, 'testcontainers-node-data'));
    mkdirSync(join(dir, 'lf-something'));
    expect(leftoverTempEntries(dir)).toEqual([
      'lf-something',
      'testcontainers-node-1001.lock.lock',
      'testcontainers-node-data',
    ]);
  });
});
