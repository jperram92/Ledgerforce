/**
 * Playwright globalSetup (playwright.config.ts; T-0358, DL-1420). Workers start after it and
 * inherit TMPDIR, so every spec's os.tmpdir() is the run's private folder; the returned teardown
 * fails the run when a spec left a folder in it and removes the folder either way.
 *
 * Allowed (expected, removed with the run folder): `lf-evidence-gate`, the shared folder that
 * `verify.sh --task X` (LF_EVIDENCE_ONLY_TASK) sends other tasks' screenshots to by design
 * (T-0109, DL-0098); Playwright's own `playwright-transform-cache-*` and browser profiles
 * `playwright_chromiumdev_profile-*`; and Chromium's `.org.chromium.Chromium.*` scratch folders,
 * which the browser, not a spec, sometimes leaves on exit (DL-1424).
 */
import { startTempGuard } from './guard.ts';

export const PLAYWRIGHT_TEMP_ALLOW: readonly (string | RegExp)[] = [
  'lf-evidence-gate',
  /^playwright-transform-cache(-\d+)?$/,
  /^playwright_chromiumdev_profile-/,
  /^\.org\.chromium\.Chromium\./,
];

export default function globalSetup(): () => void {
  const guard = startTempGuard({ allow: PLAYWRIGHT_TEMP_ALLOW });
  return () => {
    guard.stop();
  };
}
