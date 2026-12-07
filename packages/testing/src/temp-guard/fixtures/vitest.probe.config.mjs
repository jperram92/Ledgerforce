// Probe config for temp-guard.test.ts (T-0358, DL-1420): runs only the *.probe.ts files beside
// it with the global setup of the repository's real vitest.config.ts, so the test proves that the
// real configuration catches a leaking test.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import repo from '../../../../../vitest.config.ts';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));

export default defineConfig({
  root,
  test: {
    globalSetup: repo.test?.globalSetup ?? [],
    include: [
      `packages/testing/src/temp-guard/fixtures/${process.env['LF_PROBE'] ?? '*'}.probe.ts`,
    ],
    environment: 'node',
  },
});
