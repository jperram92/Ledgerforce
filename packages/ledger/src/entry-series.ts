/**
 * Entry number series for every source type (T-0516, ADR-0150 decisions 1.6 and 2, DL-1820).
 * The posting engine numbers each entry from `entrySeriesFor(sourceType)` and refuses a source
 * type without an active series (SS-PLAT-64). The list here is read from SOURCE_TYPES, never
 * written by hand, so a new source type is covered as soon as the engine accepts it:
 * - the first company gets every series when it is created (`createFirstCompany`, setup module);
 * - an existing company gets the missing ones when the self-hosted setup runs again after an
 *   upgrade (apps/worker/src/setup/setup.ts).
 * Each prefix is derived from the source type (first four letters of each word, upper case,
 * joined by "-"): entry numbers are unique per company (migration 0007), so two series must
 * never share a prefix; `entry-series.test.ts` checks that every derived prefix is distinct and
 * valid. Existing series are never changed.
 */
import type { Database } from '@ledgerforce/db';
import type { Transaction } from 'kysely';
import { NumberSeriesError } from './numbering.ts';
import { SOURCE_TYPES } from './period-matrix.ts';
import { entrySeriesFor } from './posting-command.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "ar_invoice" → "AR-INVO-"; "payments_stripe_payout" → "PAYM-STRI-PAYO-". */
export function entrySeriesPrefix(sourceType: string): string {
  return `${sourceType
    .split(/[._]/)
    .filter((w) => w.length > 0)
    .map((w) => w.slice(0, 4).toUpperCase())
    .join('-')}-`;
}

/** One entry series per source type the engine accepts, with its derived prefix. */
export const ENTRY_NUMBER_SERIES: readonly { code: string; prefix: string }[] = Object.freeze(
  Object.keys(SOURCE_TYPES).map((st) =>
    Object.freeze({ code: entrySeriesFor(st), prefix: entrySeriesPrefix(st) }),
  ),
);

/**
 * Give the company an active entry series for every source type that has none; returns the codes
 * created. Series that exist (in any state) are left as they are. Runs as lf_app: a company of
 * another tenant is not visible and is refused as unknown.
 */
export async function ensureEntryNumberSeries(
  trx: Transaction<Database>,
  companyId: string,
): Promise<string[]> {
  if (!UUID.test(companyId))
    throw new NumberSeriesError('INVALID_NUMBER_SERIES', 'companyId must be a UUID');
  const company = await trx
    .selectFrom('app.company')
    .select('id')
    .where('id', '=', companyId)
    .executeTakeFirst();
  if (!company) throw new NumberSeriesError('UNKNOWN_COMPANY', 'company not found');
  const rows = await trx
    .insertInto('app.number_series')
    .values(ENTRY_NUMBER_SERIES.map((s) => ({ company_id: companyId, ...s })))
    .onConflict((oc) => oc.columns(['tenant_id', 'company_id', 'code']).doNothing())
    .returning('code')
    .execute();
  return rows.map((r) => r.code);
}
