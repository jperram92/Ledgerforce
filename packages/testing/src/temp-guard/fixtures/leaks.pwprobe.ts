// Playwright probe for temp-guard.test.ts (T-0358): a spec that forgets to remove its temp folder.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

test('leaks one folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lf-guard-probe-'));
  expect(dir).toContain('lf-guard-probe-');
});
