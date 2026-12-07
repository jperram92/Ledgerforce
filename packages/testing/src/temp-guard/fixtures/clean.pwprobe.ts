// Playwright probe for temp-guard.test.ts (T-0358): a spec that removes the temp folder it creates.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

test('cleans up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lf-guard-probe-'));
  try {
    expect(dir).toContain('lf-guard-probe-');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
