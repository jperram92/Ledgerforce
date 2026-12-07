/**
 * Vitest root globalSetup (vitest.config.ts → test.globalSetup; T-0358, DL-1420). Vitest always
 * runs the root project's global setup, whichever `--project` is selected, after the projects'
 * own setups (so the db project's test PostgreSQL keeps its folder under the real tmp and its
 * own exit hook) and before workers start, which inherit TMPDIR. The teardown fails the run when
 * a test left a folder in os.tmpdir().
 */
import { startTempGuard } from './guard.ts';

export default function setup(): () => void {
  const guard = startTempGuard();
  return () => {
    try {
      guard.stop();
    } catch (error) {
      // Vitest 4 only logs a teardown error ("error during close") and keeps the exit code, so
      // the run is failed explicitly; the process ends with process.exitCode once closed.
      process.exitCode = 1;
      throw error;
    }
  };
}
