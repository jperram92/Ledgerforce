/**
 * Bank reconciliation (T-0061, UC-08 step 5 + A2, DL-0326, migration 0057).
 *
 * - reconciliationReport: for one imported statement, as at its last date (period end, else its
 *   latest line), the statement closing balance against the book balance (net debit of the bank
 *   account's GL account over non-draft entries dated on or before that date) with the reconciling
 *   items listed:
 *     · unreconciled statement lines — dated on or before as-of and not matched to an entry dated
 *       on or before as-of (unmatched, excluded, or matched to a later book entry);
 *     · outstanding book items — entries on the GL account dated from the reconciliation start
 *       (the bank account's first imported line) to as-of, not matched to a line dated on or
 *       before as-of. Entries before the start are the opening position (DL-0326), not items.
 *     · entries reconciled against each other without a statement line (app.bank_book_offset,
 *       T-0436) are not items once both are dated on or before as-of;
 *   adjusted statement balance = closing − unreconciled lines + outstanding book items; it ties
 *   when it equals the book balance (difference 0).
 *   Every figure is read by ONE SQL statement, so from one READ COMMITTED snapshot (T-0474, DL-1681).
 *   Values read by an EARLIER statement (statement()), and what protects each (DL-1683, DL-1698):
 *     · as-of and start date (the statement's period end or latest line; the account's earliest
 *       line on an imported statement): no lock covers the start date against a void of another
 *       statement or a line inserted into one, nor either date on the screen report (an import of
 *       a new statement waits for a completion's account lock through its foreign key, but not for
 *       the screen report). The snapshot re-reads both and build() uses it only when they equal
 *       the dates it filtered by, else reads again with the snapshot's dates (at most 3 reads,
 *       then CONCURRENT_CHANGE); the report shows the snapshot's dates;
 *     · statement status: re-read by the snapshot, refused STATEMENT_VOIDED unless still imported
 *       (on completion the row is also locked FOR UPDATE; status is its only updatable column,
 *       the 0013 grant);
 *     · closing balance and whether a reconciliation exists: the closing balance is not updatable
 *       by lf_app; on completion the statement row is locked and the bank_reconciliation insert is
 *       unique per statement; on screen nothing is stored;
 *     · bank account, GL account and currency of the statement and account: not updatable by
 *       lf_app (bank_statement allows UPDATE of status only; bank_account of name, status,
 *       csv_mapping (0013) and apca_user_id, aba_user_name, aba_fi_mnemonic (0075), none of which
 *       the report reads), and on completion the bank account row is locked FOR UPDATE;
 *     · company.base_currency: lf_app CAN update it (0002 grants UPDATE on app.company) and no lock
 *       here covers it; it only decides the UNSUPPORTED_CURRENCY refusal and feeds no figure.
 * - completeReconciliation: store the report figures once the statement ties (app.bank_reconciliation).
 * - Failed Stripe payouts (T-0447, RQ-0251 Q3): the report lists the failed payouts whose GP-027
 *   and GP-061 entries are both outstanding book items (candidates for reconcileFailedPayoutPair)
 *   and the pairs already reconciled against each other as at as-of.
 * - undoFailedPayoutPair (T-0446): undo a reconciled pair (the offset is kept as unmatched). The
 *   0111 trigger refuses it under a completed reconciliation or a hard-locked period; the refusals
 *   are mapped to RECONCILED / PERIOD_LOCKED / NOT_MATCHED. It locks the bank account row, as
 *   completeReconciliation now does, so an undo cannot commit during a completion (DL-1602).
 * - unmatchLine: undo a line's active match. Refused when the line's period is hard-locked
 *   (SS-UC08-07, also enforced by the 0018 trigger) or a completed reconciliation covers the line
 *   (DL-0326, also enforced by the 0057 trigger). The posted entry stays posted (posted =
 *   immutable); it becomes an outstanding book item again.
 *
 * Read-only on ledger tables; no posting is produced. Money via Money (decimal.js) only.
 */
import type { Database } from '@ledgerforce/db';
import { findPeriod, PeriodLockedError, toPeriodError } from '@ledgerforce/ledger';
import { DomainError } from '@ledgerforce/shared';
import { Money } from '@ledgerforce/shared/money';
import { sql, type Transaction } from 'kysely';
import { BankMatchError } from './matching.ts';

type Trx = Transaction<Database>;

export type BankReconciliationErrorCode =
  | 'NOT_FOUND'
  | 'STATEMENT_VOIDED'
  | 'EMPTY_STATEMENT'
  | 'CLOSING_BALANCE_REQUIRED'
  | 'INVALID_AMOUNT'
  | 'UNSUPPORTED_CURRENCY'
  | 'NOT_BALANCED'
  | 'ALREADY_RECONCILED'
  /** The statement's as-of or start date kept changing while the report was read (T-0474). */
  | 'CONCURRENT_CHANGE';

export class BankReconciliationError extends DomainError {
  declare readonly code: BankReconciliationErrorCode;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface UnreconciledLine {
  id: string;
  statementId: string;
  postedOn: string;
  description: string;
  reference: string | null;
  status: 'unmatched' | 'matched' | 'excluded';
  amount: Money;
}

export interface OutstandingBookItem {
  entryId: string;
  entryNo: string | null;
  entryDate: string;
  sourceType: string;
  memo: string | null;
  /** Net movement of the bank GL account: + debit (money in), − credit (money out). */
  amount: Money;
}

/** One book entry of a failed payout's pair. */
export interface PairEntry {
  entryId: string;
  entryNo: string | null;
  entryDate: string;
  /** Net movement of the bank GL account: + for GP-027, − for GP-061. */
  amount: Money;
}

/** A failed Stripe payout whose GP-027 and GP-061 are both outstanding (T-0447). */
export interface FailedPayoutPair {
  stripePayoutId: string;
  failedOn: string;
  amount: Money;
  payoutEntry: PairEntry;
  failureEntry: PairEntry;
}

/** A failed payout's pair reconciled against each other (app.bank_book_offset), as at as-of. */
export interface ReconciledPair extends FailedPayoutPair {
  offsetId: string;
  matchedAt: string;
}

export interface ReconciliationReport {
  companyId: string;
  bankAccountId: string;
  statementId: string;
  glAccountId: string;
  currency: string;
  asOf: string;
  /** First imported line of the bank account; book entries before it are the opening position. */
  startDate: string;
  statementClosingBalance: Money;
  bookBalance: Money;
  unreconciledLines: UnreconciledLine[];
  unreconciledLinesTotal: Money;
  unreconciledBookItems: OutstandingBookItem[];
  unreconciledBookTotal: Money;
  /** Failed payouts whose two entries are both outstanding items above (T-0447). */
  failedPayoutPairs: FailedPayoutPair[];
  /** Failed payouts reconciled as a pair on this bank account, both entries by as-of (T-0446). */
  reconciledPairs: ReconciledPair[];
  adjustedStatementBalance: Money;
  /** adjusted statement balance − book balance; 0 when the statement ties. */
  difference: Money;
  balanced: boolean;
  unreconciledCount: number;
  /** The completed reconciliation of this statement, if any. */
  reconciliationId: string | null;
}

export interface ReportInput {
  statementId: string;
  /** Decimal string; default: the statement's own closing balance (CAMT/OFX carry one, CSV not). */
  closingBalance?: string;
}

interface StatementRow {
  id: string;
  company_id: string;
  bank_account_id: string;
  gl_account_id: string;
  currency: string;
  base_currency: string;
  status: string;
  closing_balance: string | null;
  as_of: string | null;
  start_date: string | null;
  reconciliation_id: string | null;
}

async function statement(trx: Trx, id: string, lock = false): Promise<StatementRow> {
  if (!UUID_RE.test(id))
    throw new BankReconciliationError('NOT_FOUND', `statement ${id} not found`);
  const r = await sql<StatementRow>`
    SELECT s.id::text, s.company_id::text, s.bank_account_id::text, b.gl_account_id::text,
           s.currency, c.base_currency, s.status, s.closing_balance::text,
           to_char(coalesce(s.period_end,
             (SELECT max(l.posted_on) FROM app.bank_statement_line l
               WHERE l.tenant_id = s.tenant_id AND l.statement_id = s.id)), 'YYYY-MM-DD') AS as_of,
           (SELECT to_char(min(l.posted_on), 'YYYY-MM-DD') FROM app.bank_statement_line l
              JOIN app.bank_statement x ON x.tenant_id = l.tenant_id AND x.id = l.statement_id
             WHERE l.tenant_id = s.tenant_id AND l.bank_account_id = s.bank_account_id
               AND x.status = 'imported') AS start_date,
           (SELECT r.id::text FROM app.bank_reconciliation r
             WHERE r.tenant_id = s.tenant_id AND r.statement_id = s.id AND r.status = 'completed') AS reconciliation_id
      FROM app.bank_statement s
      JOIN app.bank_account b ON b.tenant_id = s.tenant_id AND b.id = s.bank_account_id
      JOIN app.company c ON c.tenant_id = s.tenant_id AND c.id = s.company_id
     WHERE s.id = ${id}
     ${lock ? sql`FOR UPDATE OF s` : sql``}`.execute(trx);
  const row = r.rows[0];
  if (!row) throw new BankReconciliationError('NOT_FOUND', `statement ${id} not found`);
  if (row.status !== 'imported') {
    throw new BankReconciliationError('STATEMENT_VOIDED', `statement ${id} is ${row.status}`);
  }
  if (row.currency !== row.base_currency) {
    throw new BankReconciliationError(
      'UNSUPPORTED_CURRENCY',
      `the bank account is in ${row.currency}; reconciliation needs the base currency ${row.base_currency}`,
    );
  }
  return row;
}

function closingOf(row: StatementRow, input: ReportInput): Money {
  const given = input.closingBalance ?? row.closing_balance;
  if (given === null) {
    throw new BankReconciliationError(
      'CLOSING_BALANCE_REQUIRED',
      'this statement carries no closing balance; give the closing balance shown by the bank',
    );
  }
  try {
    return Money.of(given, row.currency);
  } catch (e) {
    throw new BankReconciliationError(
      'INVALID_AMOUNT',
      `closing balance "${given}" is not an amount`,
      {
        cause: e,
      },
    );
  }
}

/** The reconciliation report of one statement (UC-08 step 5, A2). */
export async function reconciliationReport(
  trx: Trx,
  input: ReportInput,
): Promise<ReconciliationReport> {
  return build(trx, await statement(trx, input.statementId), input);
}

interface LineRow {
  id: string;
  statement_id: string;
  posted_on: string;
  description: string;
  reference: string | null;
  status: UnreconciledLine['status'];
  amount: string;
}

interface ItemRow {
  entry_id: string;
  entry_no: string | null;
  entry_date: string;
  source_type: string;
  memo: string | null;
  amount: string;
}

interface PairRow {
  stripe_payout_id: string;
  failed_on: string;
  amount: string;
  payout_entry: string;
  payout_no: string | null;
  payout_date: string;
  failure_entry: string;
  failure_no: string | null;
  failure_date: string;
  offset_id: string | null;
  matched_at: string | null;
}

/**
 * Every figure of the report from ONE statement, so one READ COMMITTED snapshot (T-0474, T-0454
 * security re-review R1, DL-1681): the book balance, the unreconciled lines, the outstanding book
 * items and the failed payouts. Separate statements could see a journal posted (or a match made)
 * between them, so a completion could store a statement that does not tie as balanced. The four
 * parts are the queries the report used before, unchanged, as CTEs referenced once each (PostgreSQL
 * inlines them, so each keeps its own plan); they come back as one UNION ALL of plain rows tagged
 * by part, sorted in report order, all values as text (money stays exact, no float). Plain rows
 * keep the report as fast as the four statements were (DL-1682: JSON aggregation was slower). REPEATABLE READ is not an option: the bank guards refuse it (DL-1640).
 * The 'b' row also carries the as-of and start date as this snapshot sees them (CTE hdr, the
 * expressions of statement()), so build() can check the dates it filtered by (DL-1683). Lines are
 * ordered by date, statement import time, line number and line id, so the order is total (V2).
 */
interface SnapshotRow {
  kind: 'b' | 'l' | 'i' | 'p';
  n: number;
  c1: string | null;
  c2: string | null;
  c3: string | null;
  c4: string | null;
  c5: string | null;
  c6: string | null;
  c7: string | null;
  c8: string | null;
  c9: string | null;
  c10: string | null;
  c11: string | null;
}

async function snapshot(
  trx: Trx,
  st: StatementRow,
  asOf: string,
  startDate: string,
): Promise<{
  balance: string;
  asOf: string | null;
  startDate: string | null;
  status: string | null;
  lines: LineRow[];
  items: ItemRow[];
  pairs: PairRow[];
}> {
  const r = await sql<SnapshotRow>`
    WITH hdr AS (
      -- The as-of date and the start date as this snapshot sees them (the same expressions as
      -- statement()); build() accepts the snapshot only when they equal the dates it was given.
      SELECT to_char(coalesce(s.period_end,
               (SELECT max(l.posted_on) FROM app.bank_statement_line l
                 WHERE l.tenant_id = s.tenant_id AND l.statement_id = s.id)), 'YYYY-MM-DD') AS as_of,
             (SELECT to_char(min(l.posted_on), 'YYYY-MM-DD') FROM app.bank_statement_line l
                JOIN app.bank_statement x ON x.tenant_id = l.tenant_id AND x.id = l.statement_id
               WHERE l.tenant_id = s.tenant_id AND l.bank_account_id = s.bank_account_id
                 AND x.status = 'imported') AS start_date,
             s.status
        FROM app.bank_statement s
       WHERE s.id = ${st.id}
    ), book AS (
      SELECT coalesce(sum(l.debit - l.credit), 0)::text AS balance
        FROM app.journal_line l
        JOIN app.journal_entry e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
       WHERE e.company_id = ${st.company_id} AND l.account_id = ${st.gl_account_id}
         AND e.status <> 'draft' AND e.entry_date <= ${asOf}::date
    ), lines AS (
      SELECT l.id::text, l.statement_id::text, to_char(l.posted_on, 'YYYY-MM-DD') AS posted_on,
             l.description, l.reference, l.status, l.amount::text,
             l.posted_on AS ord_date, s.imported_at AS ord_imported, l.line_no AS ord_no,
             l.id AS ord_lid
        FROM app.bank_statement_line l
        JOIN app.bank_statement s ON s.tenant_id = l.tenant_id AND s.id = l.statement_id
       WHERE l.bank_account_id = ${st.bank_account_id} AND s.status = 'imported'
         AND l.posted_on <= ${asOf}::date
         AND NOT EXISTS (SELECT 1 FROM app.bank_match m
                           JOIN app.journal_entry e ON e.tenant_id = m.tenant_id AND e.id = m.journal_entry_id
                          WHERE m.tenant_id = l.tenant_id AND m.statement_line_id = l.id
                            AND m.status = 'matched' AND e.entry_date <= ${asOf}::date)
    ), items AS (
      SELECT e.id::text AS entry_id, e.entry_no, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date,
             e.source_type, e.memo, sum(l.debit - l.credit)::text AS amount,
             e.entry_date AS ord_date, e.id AS ord_id
        FROM app.journal_entry e
        JOIN app.journal_line l ON l.tenant_id = e.tenant_id AND l.entry_id = e.id
       WHERE e.company_id = ${st.company_id} AND l.account_id = ${st.gl_account_id}
         AND e.status <> 'draft'
         AND e.entry_date BETWEEN ${startDate}::date AND ${asOf}::date
         AND NOT EXISTS (SELECT 1 FROM app.bank_match m
                           JOIN app.bank_statement_line sl ON sl.tenant_id = m.tenant_id AND sl.id = m.statement_line_id
                          WHERE m.tenant_id = e.tenant_id AND m.journal_entry_id = e.id
                            AND m.status = 'matched' AND sl.posted_on <= ${asOf}::date)
         -- T-0436 (RQ-0251 Q3): two entries reconciled against each other (a failed payout's GP-027
         -- and GP-061 that never reached the bank) are no item once both are dated by as-of.
         AND NOT EXISTS (SELECT 1 FROM app.bank_book_offset o
                           JOIN app.journal_entry d ON d.tenant_id = o.tenant_id AND d.id = o.debit_entry_id
                           JOIN app.journal_entry c ON c.tenant_id = o.tenant_id AND c.id = o.credit_entry_id
                          WHERE o.tenant_id = e.tenant_id AND o.bank_account_id = ${st.bank_account_id}
                            AND o.status = 'matched' AND e.id IN (o.debit_entry_id, o.credit_entry_id)
                            AND d.entry_date <= ${asOf}::date AND c.entry_date <= ${asOf}::date)
       GROUP BY e.id, e.entry_no, e.entry_date, e.source_type, e.memo
      HAVING sum(l.debit - l.credit) <> 0
    ), pairs AS (
      -- T-0496 (bank review F4): the day the payout failed at this bank, as the Sync issue says;
      -- the failure entry keeps its own date (GP-061, Stripe's UTC date).
      SELECT x.stripe_payout_id,
             to_char(app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date,
                                                  ${st.bank_account_id}::uuid), 'YYYY-MM-DD') AS failed_on,
             x.amount::text,
             d.id::text AS payout_entry, d.entry_no AS payout_no,
             to_char(d.entry_date, 'YYYY-MM-DD') AS payout_date,
             c.id::text AS failure_entry, c.entry_no AS failure_no,
             to_char(c.entry_date, 'YYYY-MM-DD') AS failure_date,
             o.id::text AS offset_id,
             to_char(o.matched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS matched_at,
             app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date,
                                          ${st.bank_account_id}::uuid) AS ord_date
        FROM app.stripe_payout_failure x
        JOIN app.stripe_payout p ON p.tenant_id = x.tenant_id AND p.stripe_payout_id = x.stripe_payout_id
        JOIN app.journal_entry d ON d.tenant_id = p.tenant_id AND d.id = p.entry_id
        JOIN app.journal_entry c ON c.tenant_id = x.tenant_id AND c.id = x.entry_id
        LEFT JOIN app.bank_book_offset o
          ON o.tenant_id = x.tenant_id AND o.source_kind = 'stripe_payout_failure' AND o.source_id = x.id
         AND o.bank_account_id = ${st.bank_account_id} AND o.status = 'matched'
       WHERE x.company_id = ${st.company_id}
         AND d.entry_date <= ${asOf}::date AND c.entry_date <= ${asOf}::date
    )
    SELECT 'b' AS kind, 0 AS n,
           book.balance AS c1, hdr.as_of AS c2, hdr.start_date AS c3, hdr.status AS c4,
           NULL::text AS c5, NULL::text AS c6, NULL::text AS c7, NULL::text AS c8, NULL::text AS c9,
           NULL::text AS c10, NULL::text AS c11
      FROM book LEFT JOIN hdr ON true
    UNION ALL
    SELECT 'l', row_number() OVER (ORDER BY ord_date, ord_imported, ord_no, ord_lid)::int,
           id, statement_id, posted_on, description, reference, status, amount,
           NULL, NULL, NULL, NULL
      FROM lines
    UNION ALL
    SELECT 'i', row_number() OVER (ORDER BY ord_date, entry_no, ord_id)::int,
           entry_id, entry_no, entry_date, source_type, memo, amount,
           NULL, NULL, NULL, NULL, NULL
      FROM items
    UNION ALL
    SELECT 'p', row_number() OVER (ORDER BY ord_date, stripe_payout_id)::int,
           stripe_payout_id, failed_on, amount, payout_entry, payout_no, payout_date,
           failure_entry, failure_no, failure_date, offset_id, matched_at
      FROM pairs`.execute(trx);
  // One row per item, tagged by part; n is its place in the report's order (row_number of the
  // part's ORDER BY, so the database's collation decides as before); c1..c11 are the part's
  // columns as text, in the order of the SELECT lists. No ORDER BY over the union: one sort per
  // part, as before, and the rows are put in order here by n.
  const rows = [...r.rows].sort((p, q) => p.n - q.n);
  let balance: string | null = null;
  let seenAsOf: string | null = null;
  let seenStart: string | null = null;
  let seenStatus: string | null = null;
  const lines: LineRow[] = [];
  const items: ItemRow[] = [];
  const pairs: PairRow[] = [];
  for (const x of rows) {
    if (x.kind === 'b') {
      balance = x.c1;
      seenAsOf = x.c2;
      seenStart = x.c3;
      seenStatus = x.c4;
    } else if (x.kind === 'l')
      lines.push({
        id: x.c1 ?? '',
        statement_id: x.c2 ?? '',
        posted_on: x.c3 ?? '',
        description: x.c4 ?? '',
        reference: x.c5,
        status: x.c6 as UnreconciledLine['status'],
        amount: x.c7 ?? '',
      });
    else if (x.kind === 'i')
      items.push({
        entry_id: x.c1 ?? '',
        entry_no: x.c2,
        entry_date: x.c3 ?? '',
        source_type: x.c4 ?? '',
        memo: x.c5,
        amount: x.c6 ?? '',
      });
    else
      pairs.push({
        stripe_payout_id: x.c1 ?? '',
        failed_on: x.c2 ?? '',
        amount: x.c3 ?? '',
        payout_entry: x.c4 ?? '',
        payout_no: x.c5,
        payout_date: x.c6 ?? '',
        failure_entry: x.c7 ?? '',
        failure_no: x.c8,
        failure_date: x.c9 ?? '',
        offset_id: x.c10,
        matched_at: x.c11,
      });
  }
  if (balance === null) throw new Error('bank reconciliation report returned no book balance');
  return { balance, asOf: seenAsOf, startDate: seenStart, status: seenStatus, lines, items, pairs };
}

/**
 * The statement's status as the snapshot sees it: a statement voided after statement() read it is
 * refused as a serial read would refuse it (T-0474 re-review 2 N2). A completion holds the row
 * FOR UPDATE, so only the screen report can meet this.
 */
function voidedIn(snap: { status: string | null }, st: StatementRow): void {
  if (snap.status !== 'imported') {
    throw new BankReconciliationError(
      'STATEMENT_VOIDED',
      `statement ${st.id} is ${snap.status ?? 'gone'}`,
    );
  }
}

async function build(
  trx: Trx,
  st: StatementRow,
  input: ReportInput,
): Promise<ReconciliationReport> {
  const closing = closingOf(st, input);
  if (st.as_of === null || st.start_date === null) {
    throw new BankReconciliationError(
      'EMPTY_STATEMENT',
      `statement ${st.id} has no lines and no period end`,
    );
  }
  const cur = st.currency;
  const zero = Money.zero(cur);

  // The as-of and start dates were read by statement(), an earlier statement. The start date
  // depends on every imported statement of the account, which no lock of ours covers (a void of
  // another statement, or a line inserted into one; an import waits for a completion's account
  // lock but not for the screen report; review V1, DL-1698), so the snapshot re-reads both and the
  // statement's status (N2), and is used only when the dates agree with the dates its figures
  // were filtered by; otherwise it is read again with the snapshot's dates. The parameters stay constants, so each part keeps its plan (DL-1683).
  let asOf = st.as_of;
  let startDate = st.start_date;
  let snap = await snapshot(trx, st, asOf, startDate);
  for (let tries = 1; snap.asOf !== asOf || snap.startDate !== startDate; tries++) {
    voidedIn(snap, st);
    if (snap.asOf === null || snap.startDate === null) {
      throw new BankReconciliationError(
        'EMPTY_STATEMENT',
        `statement ${st.id} has no lines and no period end`,
      );
    }
    if (tries >= 3) {
      throw new BankReconciliationError(
        'CONCURRENT_CHANGE',
        'the statements of this bank account kept changing while the report was read; try again',
      );
    }
    asOf = snap.asOf;
    startDate = snap.startDate;
    snap = await snapshot(trx, st, asOf, startDate);
  }
  voidedIn(snap, st);
  const bookBalance = Money.of(snap.balance, cur);
  const unreconciledLines = snap.lines.map((x): UnreconciledLine => ({
    id: x.id,
    statementId: x.statement_id,
    postedOn: x.posted_on,
    description: x.description,
    reference: x.reference,
    status: x.status,
    amount: Money.of(x.amount, cur),
  }));
  const unreconciledBookItems = snap.items.map((x): OutstandingBookItem => ({
    entryId: x.entry_id,
    entryNo: x.entry_no,
    entryDate: x.entry_date,
    sourceType: x.source_type,
    memo: x.memo,
    amount: Money.of(x.amount, cur),
  }));
  const { failedPayoutPairs, reconciledPairs } = failedPayouts(
    snap.pairs,
    cur,
    unreconciledBookItems,
  );

  const unreconciledLinesTotal = unreconciledLines.reduce((s, l) => s.add(l.amount), zero);
  const unreconciledBookTotal = unreconciledBookItems.reduce((s, b) => s.add(b.amount), zero);
  const adjustedStatementBalance = closing.sub(unreconciledLinesTotal).add(unreconciledBookTotal);
  const difference = adjustedStatementBalance.sub(bookBalance);
  return {
    companyId: st.company_id,
    bankAccountId: st.bank_account_id,
    statementId: st.id,
    glAccountId: st.gl_account_id,
    currency: cur,
    asOf,
    startDate,
    statementClosingBalance: closing,
    bookBalance,
    unreconciledLines,
    unreconciledLinesTotal,
    unreconciledBookItems,
    unreconciledBookTotal,
    failedPayoutPairs,
    reconciledPairs,
    adjustedStatementBalance,
    difference,
    balanced: difference.isZero(),
    unreconciledCount: unreconciledLines.length + unreconciledBookItems.length,
    reconciliationId: st.reconciliation_id,
  };
}

/**
 * The failed payouts of the report (T-0447): those whose GP-027 and GP-061 are both outstanding
 * items, and the pairs reconciled on this bank account with both entries dated by as-of (the
 * report leaves those out of the items, T-0436). From the same snapshot as the items.
 */
function failedPayouts(
  rows: PairRow[],
  cur: string,
  items: OutstandingBookItem[],
): { failedPayoutPairs: FailedPayoutPair[]; reconciledPairs: ReconciledPair[] } {
  const outstanding = new Map(items.map((i) => [i.entryId, i]));
  const pairOf = (r: PairRow): FailedPayoutPair => {
    const amount = Money.of(r.amount, cur);
    return {
      stripePayoutId: r.stripe_payout_id,
      failedOn: r.failed_on,
      amount,
      payoutEntry: {
        entryId: r.payout_entry,
        entryNo: r.payout_no,
        entryDate: r.payout_date,
        amount,
      },
      failureEntry: {
        entryId: r.failure_entry,
        entryNo: r.failure_no,
        entryDate: r.failure_date,
        amount: amount.negate(),
      },
    };
  };
  const failedPayoutPairs: FailedPayoutPair[] = [];
  const reconciledPairs: ReconciledPair[] = [];
  for (const r of rows) {
    if (r.offset_id !== null && r.matched_at !== null) {
      reconciledPairs.push({ ...pairOf(r), offsetId: r.offset_id, matchedAt: r.matched_at });
    } else if (outstanding.has(r.payout_entry) && outstanding.has(r.failure_entry)) {
      // Both entries are outstanding items of this bank account's GL account.
      failedPayoutPairs.push(pairOf(r));
    }
  }
  return { failedPayoutPairs, reconciledPairs };
}

/**
 * Lock the bank account row (T-0446, DL-1602): taken by completeReconciliation, unmatchLine and
 * undoFailedPayoutPair (and by runMatching / reconcileFailedPayoutPair), so an unmatch or an undo
 * never commits while a reconciliation of the account is being completed. Migration 0114 takes the
 * same lock in the database for a direct caller. FOR NO KEY UPDATE (T-0454, DL-1639) conflicts
 * with itself but not with the FOR KEY SHARE of a bank_match insert's foreign-key check, so a
 * match in progress never deadlocks against a lock holder.
 */
async function lockBankAccount(
  trx: Trx,
  bankAccountId: string,
  mode: 'no key update' | 'update' = 'no key update',
): Promise<void> {
  await sql`SELECT 1 FROM app.bank_account WHERE id = ${bankAccountId}
              ${mode === 'update' ? sql`FOR UPDATE` : sql`FOR NO KEY UPDATE`}`.execute(trx);
}

export interface CompleteReconciliationInput extends ReportInput {
  completedBy: string;
}

/**
 * Complete the reconciliation of a statement that ties. Its lines (and every earlier line of the
 * bank account) can then no longer be unmatched (DL-0326).
 */
export async function completeReconciliation(
  trx: Trx,
  input: CompleteReconciliationInput,
): Promise<{ reconciliationId: string; report: ReconciliationReport }> {
  // Lock order: the bank account, then the statement (no deadlock with undoFailedPayoutPair or
  // runMatching, which lock the bank account first). FOR UPDATE here only (T-0454 review F1,
  // DL-1642): it also excludes the FOR KEY SHARE of a bank_match insert's foreign-key check, so a
  // match waits for the completion. Together with the report read from one statement (one
  // snapshot, T-0474, DL-1681), neither a match nor a journal posted meanwhile can make a statement
  // that does not tie read as balanced: the figures checked and stored all come from that one
  // snapshot, and so do the as-of and start date they are filtered by (DL-1683, DL-1698: a void of
  // another statement, or a line inserted into one, takes neither lock; an import does wait for
  // the account lock, through its foreign key's FOR KEY SHARE; build() checks the dates in the
  // snapshot either way). The completion waits for no line, entry or payout lock, so a match holding those and
  // waiting here forms no cycle.
  const of = await statement(trx, input.statementId);
  await lockBankAccount(trx, of.bank_account_id, 'update');
  const st = await statement(trx, input.statementId, true);
  if (st.reconciliation_id !== null) {
    throw new BankReconciliationError(
      'ALREADY_RECONCILED',
      `statement ${st.id} is already reconciled (${st.reconciliation_id})`,
    );
  }
  const report = await build(trx, st, input);
  if (!report.balanced) {
    throw new BankReconciliationError(
      'NOT_BALANCED',
      `the statement does not tie: adjusted statement balance ${report.adjustedStatementBalance.toNumericString()} ` +
        `vs book balance ${report.bookBalance.toNumericString()} (difference ${report.difference.toNumericString()})`,
    );
  }
  const r = await sql<{ id: string }>`
    INSERT INTO app.bank_reconciliation (company_id, bank_account_id, statement_id, as_of,
      statement_balance, book_balance, unreconciled_lines_total, unreconciled_book_total,
      unreconciled_count, completed_by)
    VALUES (${st.company_id}, ${st.bank_account_id}, ${st.id}, ${report.asOf},
      ${report.statementClosingBalance.toNumericString()}, ${report.bookBalance.toNumericString()},
      ${report.unreconciledLinesTotal.toNumericString()}, ${report.unreconciledBookTotal.toNumericString()},
      ${report.unreconciledCount}, ${input.completedBy})
    RETURNING id::text`.execute(trx);
  const id = r.rows[0]?.id;
  if (!id) throw new Error('bank reconciliation insert returned nothing');
  return { reconciliationId: id, report: { ...report, reconciliationId: id } };
}

/**
 * Undo a statement line's active match: the match is kept as history (status unmatched) and the
 * line is unmatched again. Refused in a hard-locked period and under a completed reconciliation.
 * The bank account row is locked first (T-0454), so a completion in progress is waited for.
 */
export async function unmatchLine(
  trx: Trx,
  input: { statementLineId: string; by: string },
): Promise<{ matchId: string }> {
  const lineId = input.statementLineId;
  if (!UUID_RE.test(lineId))
    throw new BankMatchError('NOT_FOUND', `statement line ${lineId} not found`);
  // Lock order: the bank account, then the line (as completeReconciliation, runMatching and
  // undoFailedPayoutPair), so a completion in progress is waited for and then seen (T-0454).
  const acct = await sql<{ bank_account_id: string }>`
    SELECT bank_account_id::text FROM app.bank_statement_line WHERE id = ${lineId}`.execute(trx);
  const acctId = acct.rows[0]?.bank_account_id;
  if (!acctId) throw new BankMatchError('NOT_FOUND', `statement line ${lineId} not found`);
  await lockBankAccount(trx, acctId);
  const lr = await sql<{
    company_id: string;
    bank_account_id: string;
    posted_on: string;
    match_id: string | null;
    reconciled_to: string | null;
  }>`
    SELECT l.company_id::text, l.bank_account_id::text, to_char(l.posted_on, 'YYYY-MM-DD') AS posted_on,
           (SELECT m.id::text FROM app.bank_match m
             WHERE m.tenant_id = l.tenant_id AND m.statement_line_id = l.id AND m.status = 'matched') AS match_id,
           (SELECT to_char(max(r.as_of), 'YYYY-MM-DD') FROM app.bank_reconciliation r
             WHERE r.tenant_id = l.tenant_id AND r.bank_account_id = l.bank_account_id
               AND r.status = 'completed' AND r.as_of >= l.posted_on) AS reconciled_to
      FROM app.bank_statement_line l WHERE l.id = ${lineId}
       FOR UPDATE OF l`.execute(trx);
  const line = lr.rows[0];
  if (!line) throw new BankMatchError('NOT_FOUND', `statement line ${lineId} not found`);
  if (line.match_id === null) {
    throw new BankMatchError('NOT_MATCHED', `statement line ${lineId} is not matched`);
  }
  const period = await findPeriod(trx, line.company_id, line.posted_on);
  if (period?.status === 'hard_locked') {
    throw new PeriodLockedError(
      'PERIOD_LOCKED',
      `statement line ${lineId} dated ${line.posted_on} is in hard-locked period ${period.name}; its reconciliation cannot change`,
      { entryDate: line.posted_on, periodStatus: period.status },
    );
  }
  if (line.reconciled_to !== null) {
    throw new BankMatchError(
      'RECONCILED',
      `statement line ${lineId} dated ${line.posted_on} is covered by the reconciliation completed to ${line.reconciled_to}`,
    );
  }
  try {
    await sql`
      UPDATE app.bank_match SET status = 'unmatched', unmatched_by = ${input.by},
             unmatched_at = clock_timestamp()
       WHERE id = ${line.match_id}`.execute(trx);
    await sql`UPDATE app.bank_statement_line SET status = 'unmatched' WHERE id = ${lineId}`.execute(
      trx,
    );
  } catch (e) {
    const period = toPeriodError(e);
    if (period) throw period;
    if ((e as { constraint?: string } | null)?.constraint === 'bank_match_reconciled') {
      throw new BankMatchError('RECONCILED', (e as Error).message, { cause: e });
    }
    throw e;
  }
  return { matchId: line.match_id };
}

export interface UndoFailedPayoutPairInput {
  bankAccountId: string;
  /** The Stripe payout id (po_…) whose pair was reconciled. */
  stripePayoutId: string;
  by: string;
}

export interface UndoFailedPayoutPairResult {
  offsetId: string;
  stripePayoutId: string;
  payoutEntryId: string;
  failureEntryId: string;
}

const PAYOUT_ID_RE = /^po_[A-Za-z0-9]{8,64}$/;

/**
 * Undo a failed payout's pair reconciled on a bank account (T-0446, UC-08 A2): the offset is kept
 * as history (status unmatched, unmatched_by/at) and both entries are outstanding book items and
 * match candidates again. Nothing is posted (posted = immutable). Audited
 * (`bank.failed_payout_pair_undone`).
 *
 * The bank account row is locked first, as completeReconciliation does, so the 0111 trigger's
 * check for a completed reconciliation sees any completion of this account (DL-1602). The 0111
 * trigger is the rule; its refusals are mapped: RECONCILED (bank_book_offset_reconciled),
 * PERIOD_LOCKED (bank_book_offset_period_open), NOT_MATCHED (no active pair of this payout on
 * this bank account, or bank_book_offset_unmatched_final / _transition). NOT_FOUND: no failed
 * payout of that id in the bank account's company.
 */
export async function undoFailedPayoutPair(
  trx: Trx,
  input: UndoFailedPayoutPairInput,
): Promise<UndoFailedPayoutPairResult> {
  const bank = await sql<{ id: string; company_id: string }>`
    SELECT id::text, company_id::text FROM app.bank_account
     WHERE id = ${UUID_RE.test(input.bankAccountId) ? input.bankAccountId : null}`.execute(trx);
  const b = bank.rows[0];
  if (!b) throw new BankMatchError('NOT_FOUND', `bank account ${input.bankAccountId} not found`);
  await lockBankAccount(trx, b.id);
  const fr = await sql<{ failure_id: string }>`
    SELECT x.id::text AS failure_id FROM app.stripe_payout_failure x
     WHERE x.company_id = ${b.company_id}
       AND x.stripe_payout_id = ${PAYOUT_ID_RE.test(input.stripePayoutId) ? input.stripePayoutId : null}`.execute(
    trx,
  );
  const failure = fr.rows[0];
  if (!failure) {
    throw new BankMatchError(
      'NOT_FOUND',
      `no failed Stripe payout ${input.stripePayoutId} in this bank account's company`,
    );
  }
  const or = await sql<{ id: string; debit: string; credit: string }>`
    SELECT id::text, debit_entry_id::text AS debit, credit_entry_id::text AS credit
      FROM app.bank_book_offset
     WHERE source_kind = 'stripe_payout_failure' AND source_id = ${failure.failure_id}
       AND bank_account_id = ${b.id} AND status = 'matched'
       FOR UPDATE`.execute(trx);
  const offset = or.rows[0];
  if (!offset) {
    throw new BankMatchError(
      'NOT_MATCHED',
      `payout ${input.stripePayoutId} has no reconciled pair on this bank account`,
    );
  }
  try {
    await sql`
      UPDATE app.bank_book_offset
         SET status = 'unmatched', unmatched_by = ${input.by}, unmatched_at = clock_timestamp()
       WHERE id = ${offset.id}`.execute(trx);
  } catch (e) {
    const err = e as { constraint?: string; message?: string } | null;
    switch (err?.constraint) {
      case 'bank_book_offset_reconciled':
        throw new BankMatchError('RECONCILED', err.message ?? 'reconciled', { cause: e });
      case 'bank_book_offset_period_open':
        throw new PeriodLockedError('PERIOD_LOCKED', err.message ?? 'period locked', {
          periodStatus: 'hard_locked',
          cause: e,
        });
      case 'bank_book_offset_unmatched_final':
      case 'bank_book_offset_transition':
        throw new BankMatchError('NOT_MATCHED', err.message ?? 'not matched', { cause: e });
      default:
        throw e;
    }
  }
  await trx
    .insertInto('audit.audit_log')
    .values({
      actor_type: 'user',
      actor_user_id: input.by,
      action: 'bank.failed_payout_pair_undone',
      entity_type: 'bank_book_offset',
      entity_id: offset.id,
      before: JSON.stringify({ status: 'matched' }),
      after: JSON.stringify({
        status: 'unmatched',
        companyId: b.company_id,
        bankAccountId: b.id,
        stripePayoutId: input.stripePayoutId,
        payoutEntryId: offset.debit,
        failureEntryId: offset.credit,
      }),
    })
    .execute();
  return {
    offsetId: offset.id,
    stripePayoutId: input.stripePayoutId,
    payoutEntryId: offset.debit,
    failureEntryId: offset.credit,
  };
}

export interface UnreconciledBankAccountRow {
  readonly bankAccountId: string;
  readonly name: string;
  readonly unreconciledLines: number;
}

/**
 * The company's bank accounts with statement lines dated on or before `asOf` that no completed
 * reconciliation covers (UC-10 "bank recs complete", SS-UC10-07, DL-0404): a line is reconciled
 * when a completed reconciliation of its account has as_of on or after the line date (the same
 * rule as the line lock, DL-0326). Read-only.
 */
export async function unreconciledBankAccounts(
  trx: Trx,
  companyId: string,
  asOf: string,
): Promise<UnreconciledBankAccountRow[]> {
  const rows = (
    await sql<{ id: string; name: string; n: number }>`
      SELECT a.id::text, a.name, count(*)::int AS n
        FROM app.bank_statement_line l
        JOIN app.bank_account a ON a.tenant_id = l.tenant_id AND a.id = l.bank_account_id
       WHERE a.company_id = ${companyId.toLowerCase()} AND l.posted_on <= ${asOf}::date
         AND NOT EXISTS (
           SELECT 1 FROM app.bank_reconciliation r
            WHERE r.tenant_id = l.tenant_id AND r.bank_account_id = l.bank_account_id
              AND r.status = 'completed' AND r.as_of >= l.posted_on)
       GROUP BY a.id, a.name
       ORDER BY a.name`.execute(trx)
  ).rows;
  return rows.map((r) => ({ bankAccountId: r.id, name: r.name, unreconciledLines: r.n }));
}
