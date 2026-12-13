// Probe for temp-guard.test.ts (T-0358): a test that removes the temp folder it creates.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';

let dir = '';
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('cleans up', () => {
  dir = mkdtempSync(join(tmpdir(), 'lf-guard-probe-'));
  expect(dir).toContain('lf-guard-probe-');
});
