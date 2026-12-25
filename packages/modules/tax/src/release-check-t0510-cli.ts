/**
 * T-0510 release check, for the operator (DL-1789). Read-only.
 *
 *   LF_RELEASE_DATABASE_URL=<lf_app connection> \
 *     node packages/modules/tax/src/release-check-t0510-cli.ts <fixed-at ISO timestamp> <tenant-id>...
 *
 * `fixed-at` is when the fixed BAS query was deployed. Name every tenant of the installation. It
 * prints one JSON result per tenant (companies checked, reversals checked, periods to correct) and
 * exits 2 when any period is listed, so a release script cannot miss it. Each listed period needs
 * a correction with the ATO: ask a registered tax or BAS agent (a later BAS within the ATO's
 * error-correction limits, otherwise a revision).
 */
import { createDb } from '@ledgerforce/db';
import { runReleaseCheckT0510 } from './release-check-t0510.ts';

const [fixedAt, ...tenants] = process.argv.slice(2);
const url = process.env['LF_RELEASE_DATABASE_URL'];
if (!url || !fixedAt) {
  process.stderr.write(
    'usage: LF_RELEASE_DATABASE_URL=… node release-check-t0510-cli.ts <fixed-at> <tenant-id>...\n',
  );
  process.exit(64);
}
const db = createDb(url, 1);
try {
  const results = await runReleaseCheckT0510(db, tenants, fixedAt);
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  process.exitCode = results.some((r) => r.periods.length > 0) ? 2 : 0;
} finally {
  await db.destroy();
}
