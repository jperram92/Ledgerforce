/**
 * When the books start inside a BAS period (T-0528, SS-PLAT-584; T-0516 accounting review 1 M1,
 * DL-1844). Opening balances carry no tax codes, so the sales and purchases of a BAS period made
 * before the day the books start in LedgerForce are not in that BAS. This says so, with the days
 * that are missing; the screen gives the next step (lodge this BAS from the old system, or enter
 * those documents with their tax codes). A warning, never a refusal.
 *
 * - With a live opening balance (its entry posted, not reversed): its conversion date, when it is
 *   after the period's first day and on or before its last day.
 * - Without one: in the company's first BAS period (the first tax-settings row starts on the
 *   period's first day), the first posted entry, when it is dated after that first day and within
 *   the period. A period with no entry at all says nothing (a nil BAS).
 * Reads only, under the caller's RLS: another tenant's company reads as none.
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';

export interface BooksStartWarning {
  /** What sets the start: the opening balance, or the first entry (no opening balance). */
  readonly kind: 'opening_balance' | 'first_entry';
  /** The first day in LedgerForce. */
  readonly startsOn: string;
  /** The days of the period not in LedgerForce, first and last. */
  readonly missingFrom: string;
  readonly missingTo: string;
}

const dayBefore = (d: string) =>
  new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

const inside = (day: string, p: { from: string; to: string }) => day > p.from && day <= p.to;

export async function booksStartWarning(
  trx: Transaction<Database>,
  q: { readonly companyId: string; readonly from: string; readonly to: string },
): Promise<BooksStartWarning | null> {
  const ob = await sql<{ conversion_date: string }>`
    SELECT to_char(o.conversion_date, 'YYYY-MM-DD') AS conversion_date
      FROM app.opening_balance o
      JOIN app.journal_entry e ON e.tenant_id = o.tenant_id AND e.id = o.entry_id
     WHERE o.company_id = ${q.companyId}::uuid AND e.status = 'posted'
     ORDER BY o.created_at DESC
     LIMIT 1`.execute(trx);
  const conversion = ob.rows[0]?.conversion_date;
  if (conversion !== undefined) {
    return inside(conversion, q)
      ? {
          kind: 'opening_balance',
          startsOn: conversion,
          missingFrom: q.from,
          missingTo: dayBefore(conversion),
        }
      : null;
  }
  const first = await sql<{ first_settings: string | null; first_entry: string | null }>`
    SELECT (SELECT to_char(min(effective_from), 'YYYY-MM-DD') FROM app.tax_settings
             WHERE company_id = ${q.companyId}::uuid) AS first_settings,
           (SELECT to_char(min(entry_date), 'YYYY-MM-DD') FROM app.journal_entry
             WHERE company_id = ${q.companyId}::uuid AND status = 'posted') AS first_entry`.execute(
    trx,
  );
  const row = first.rows[0];
  if (!row?.first_settings || row.first_settings !== q.from || !row.first_entry) return null;
  return inside(row.first_entry, q)
    ? {
        kind: 'first_entry',
        startsOn: row.first_entry,
        missingFrom: q.from,
        missingTo: dayBefore(row.first_entry),
      }
    : null;
}
