/**
 * When a BAS period starts on or before the day the books start in LedgerForce (T-0528,
 * SS-PLAT-584; T-0516 accounting review 1 M1, rule of re-review 2 n2, DL-1844, DL-1849).
 * Opening balances carry no tax codes, so the sales and purchases of every day up to the opening
 * balance date are in the old system and in no LedgerForce BAS. This says which days of the period
 * are missing; the screen gives the next step (apps/web reports/logic.ts booksStartText, accounting
 * review 1, DL-1859). A warning, never a refusal.
 *
 * - With a live opening balance (its entry posted and not reversed): every period that starts on
 *   or before the balance date (conversion date - 1), the period's last day and periods wholly
 *   before it included (the worst case: the whole period is in the old system).
 * - Only without one: every period that starts before the first posted entry, leaving out
 *   opening-balance entries, every reversal and every entry with a posted reversal (m1, DL-1859)
 *   ("any sales and purchases": the business may have had none). A company with no entry says
 *   nothing.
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

/**
 * The opening balance's source type (`OPENING_BALANCE` in @ledgerforce/ledger, migration 0058).
 * Written out here: the tax module has no runtime dependency on the ledger package (DL-1271).
 */
const OPENING_BALANCE = 'ledger_opening_balance';

const dayBefore = (d: string) =>
  new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

const earlier = (a: string, b: string) => (a < b ? a : b);

export async function booksStartWarning(
  trx: Transaction<Database>,
  q: { readonly companyId: string; readonly from: string; readonly to: string },
): Promise<BooksStartWarning | null> {
  const ob = await sql<{ conversion_date: string; balance_date: string }>`
    SELECT to_char(o.conversion_date, 'YYYY-MM-DD') AS conversion_date,
           to_char(o.balance_date, 'YYYY-MM-DD') AS balance_date
      FROM app.opening_balance o
      JOIN app.journal_entry e ON e.tenant_id = o.tenant_id AND e.id = o.entry_id
     WHERE o.company_id = ${q.companyId}::uuid AND e.status = 'posted'
       AND NOT EXISTS (SELECT 1 FROM app.journal_entry r
                        WHERE r.tenant_id = e.tenant_id AND r.reversal_of_id = e.id
                          AND r.status = 'posted')
     ORDER BY o.created_at DESC
     LIMIT 1`.execute(trx);
  const live = ob.rows[0];
  if (live) {
    return q.from <= live.balance_date
      ? {
          kind: 'opening_balance',
          startsOn: live.conversion_date,
          missingFrom: q.from,
          missingTo: earlier(q.to, live.balance_date),
        }
      : null;
  }
  const first = await sql<{ first_entry: string | null }>`
    SELECT to_char(min(e.entry_date), 'YYYY-MM-DD') AS first_entry
      FROM app.journal_entry e
     WHERE e.company_id = ${q.companyId}::uuid AND e.status = 'posted'
       AND e.source_type <> ${OPENING_BALANCE}
       -- Accounting review 1 m1 (DL-1859): a reversal is a correction, never where the books
       -- start, and an entry with a posted reversal is cancelled (whatever its status says).
       AND e.reversal_of_id IS NULL
       AND NOT EXISTS (
             SELECT 1 FROM app.journal_entry r
              WHERE r.tenant_id = e.tenant_id AND r.reversal_of_id = e.id AND r.status = 'posted')`.execute(
    trx,
  );
  const firstEntry = first.rows[0]?.first_entry;
  if (!firstEntry || q.from >= firstEntry) return null;
  return {
    kind: 'first_entry',
    startsOn: firstEntry,
    missingFrom: q.from,
    missingTo: earlier(q.to, dayBefore(firstEntry)),
  };
}

/**
 * T-0528 AC-3: keep the warning with a recorded BAS (app.bas_lodgement_books_start, migration
 * `tax_bas_lodgement_books_start`). Called in the recording transaction after the lodgement row;
 * writes nothing when the period is whole. A replay of the recording does not call it.
 */
export async function recordBooksStartAtLodgement(
  trx: Transaction<Database>,
  q: {
    readonly companyId: string;
    readonly lodgementId: string;
    readonly from: string;
    readonly to: string;
  },
): Promise<BooksStartWarning | null> {
  const w = await booksStartWarning(trx, q);
  if (!w) return null;
  await sql`
    INSERT INTO app.bas_lodgement_books_start
      (company_id, lodgement_id, kind, starts_on, missing_from, missing_to)
    VALUES (${q.companyId}::uuid, ${q.lodgementId}::uuid, ${w.kind}, ${w.startsOn}::date,
            ${w.missingFrom}::date, ${w.missingTo}::date)`.execute(trx);
  return w;
}

/** The warning kept with a recorded BAS, or null (none, or recorded before T-0528). */
export async function recordedBooksStart(
  trx: Transaction<Database>,
  q: { readonly companyId: string; readonly lodgementId: string },
): Promise<BooksStartWarning | null> {
  const r = (
    await sql<{
      kind: BooksStartWarning['kind'];
      starts_on: string;
      missing_from: string;
      missing_to: string;
    }>`
      SELECT kind, to_char(starts_on, 'YYYY-MM-DD') AS starts_on,
             to_char(missing_from, 'YYYY-MM-DD') AS missing_from,
             to_char(missing_to, 'YYYY-MM-DD') AS missing_to
        FROM app.bas_lodgement_books_start
       WHERE company_id = ${q.companyId}::uuid AND lodgement_id = ${q.lodgementId}::uuid`.execute(
      trx,
    )
  ).rows[0];
  return r
    ? { kind: r.kind, startsOn: r.starts_on, missingFrom: r.missing_from, missingTo: r.missing_to }
    : null;
}
