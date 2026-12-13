// Probe config for temp-guard.test.ts (T-0358, DL-1420): runs one *.pwprobe.ts file beside it
// with the global setup of the repository's real playwright.config.ts (no browser is started:
// the probes use no page).
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import repo from '../../../../../playwright.config.ts';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));

export default defineConfig({
  testDir: fileURLToPath(new URL('.', import.meta.url)),
  testMatch: `${process.env['LF_PROBE'] ?? '*'}.pwprobe.ts`,
  outputDir: process.env['LF_PROBE_OUT'] ?? resolve(root, 'test-results'),
  reporter: [['list']],
  workers: 1,
  // the repository config names its global setup relative to the repository root
  ...(typeof repo.globalSetup === 'string' ? { globalSetup: resolve(root, repo.globalSetup) } : {}),
});
