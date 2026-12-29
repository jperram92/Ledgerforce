/**
 * The balance date of a company's live opening balance (T-0537 accounting review 1 M1, DL-1872):
 * the date of its posted `ledger_opening_balance` entry (GP-037, dated the day before the books
 * start), or null when there is none or it was reversed. Money in or out dated on or before that
 * day is already in the opening balances, so a payment or a bank entry dated then would count it
 * twice.
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';

export async function openingBalanceDate(
  trx: Transaction<Database>,
  companyId: string,
): Promise<string | null> {
  const r = await sql<{ d: string | null }>`
    SELECT to_char(max(entry_date), 'YYYY-MM-DD') AS d FROM app.journal_entry
     WHERE company_id = ${companyId.toLowerCase()}::uuid
       AND source_type = 'ledger_opening_balance' AND status = 'posted'`.execute(trx);
  return r.rows[0]?.d ?? null;
}

const MONTHS: Record<string, string> = {
  '01': 'Jan',
  '02': 'Feb',
  '03': 'Mar',
  '04': 'Apr',
  '05': 'May',
  '06': 'Jun',
  '07': 'Jul',
  '08': 'Aug',
  '09': 'Sep',
  '10': 'Oct',
  '11': 'Nov',
  '12': 'Dec',
};
/** 2026-10-31 → "31 Oct 2026" (for refusals). */
export const dateWords = (d: string): string =>
  `${d.slice(8, 10).replace(/^0/, '')} ${MONTHS[d.slice(5, 7)] ?? ''} ${d.slice(0, 4)}`;
