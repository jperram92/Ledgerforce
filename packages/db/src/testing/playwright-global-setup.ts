/** Playwright globalSetup (playwright.config.ts, DL-1863): see shared-test-database.ts. */
import { startSharedTestDatabase } from './shared-test-database.ts';

export default function globalSetup(): Promise<() => Promise<void>> {
  return startSharedTestDatabase();
}
