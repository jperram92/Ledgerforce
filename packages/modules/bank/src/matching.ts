/**
 * Bank matching (T-0060, UC-08 steps 2–4, RQ-0108, DL-0312, migration 0050).
 *
 * - createMatchRule: store a bank rule (validated declarative definition → suggested account).
 * - runMatching: for a bank account's unmatched lines, load unmatched book transactions
 *   (customer receipts and confirmed supplier payment batches on the bank's GL account) and the
 *   active rules, plan with the pure matcher, then record exact unique matches (method
 *   auto_exact, line → matched) and store every other proposal as an open suggestion. Rules never
 *   match anything by themselves (SS-UC08-04). Idempotent: a re-run adds nothing new.
 * - createTransactionFromLine: an unmatched line becomes a manual journal — the bank line on the
 *   bank's GL account plus the person's counter lines (or the accepted rule's account) — created,
 *   submitted and posted through @ledgerforce/journals, i.e. through the posting engine with the
 *   manual-journal rules (control accounts refused, approval threshold, period checks). The line is
 *   then matched to the posted entry (SS-UC08-05). Idempotent per line.
 * - previewTransactionFromLine: the journal createTransactionFromLine would post, from the posting
 *   engine's preview of the same command (one builder for both, T-0150, P4). Writes nothing.
 * - acceptSuggestion: a person accepts an open candidate suggestion (an ambiguous receipt or
 *   payment): the line is matched to that entry with method `suggestion` and the line's other
 *   open suggestions are dismissed (T-0160). Nothing is posted; a rule suggestion needs a
 *   transaction (createTransactionFromLine with fromSuggestionId).
 * - Stripe payout suggestions (T-0403, RQ-0244, ADR-0141, migration 0107): an ambiguous exact
 *   payout (basis `reference`) or a same-amount payout for a reference-less line (basis `amount`)
 *   is stored in app.bank_match_entry_suggestion, because the 0056 table's CHECK cannot take a
 *   payout. Readers use the app.bank_line_suggestion view over both tables; acceptSuggestion takes
 *   an id from either and records a payout as its journal entry (method `suggestion`).
 *
 * - Failed Stripe payouts (T-0436, RQ-0251, ADR-0142 amendment 1, migration 0110): a payout that
 *   failed is a candidate only for lines dated before its failure, and its GP-061 entry is a
 *   candidate (kind `stripe_payout_failure`, money out) for the return line; stale payout
 *   suggestions are dismissed by the next run. reconcileFailedPayoutPair: when the statement shows
 *   neither line, a person reconciles the GP-027 and GP-061 entries against each other
 *   (app.bank_book_offset); nothing is posted.
 *
 * This module never writes ledger tables; the database guard (0050) re-checks every match.
 */
import type { Database } from '@ledgerforce/db';
import {
  createManualJournal,
  getManualJournal,
  postManualJournal,
  previewManualJournalInput,
  submitManualJournal,
  type ManualJournalInput,
  type ManualJournalPreview,
} from '@ledgerforce/journals';
import {
  dateWords,
  openingBalanceDate,
  type AccountRef,
  type PostingLineInput,
  type PostingOutbox,
} from '@ledgerforce/ledger';
import { DomainError } from '@ledgerforce/shared';
import { Money } from '@ledgerforce/shared/money';
import type { SodSettings } from '@ledgerforce/shared/sod';
import { sql, type Transaction } from 'kysely';
import {
  MATCH_WINDOW_DAYS,
  planMatches,
  validateMatchRule,
  type MatchCandidate,
  type MatchLine,
  type MatchRule,
} from './matcher.ts';

type Trx = Transaction<Database>;

export type BankMatchErrorCode =
  | 'NOT_FOUND'
  | 'ALREADY_MATCHED'
  | 'INVALID_TRANSACTION'
  | 'SUGGESTION_CLOSED'
  | 'NOT_MATCHED'
  | 'NOT_A_CANDIDATE'
  | 'RECONCILED'
  | 'PAYOUT_FAILED'
  /** T-0537: the receipt does not explain the line (amount, account or direction). */
  | 'RECEIPT_NOT_THIS_LINE'
  /** T-0537 review 1 M1 (DL-1872): the line is dated within the opening balances. */
  | 'BEFORE_OPENING_BALANCE';

export class BankMatchError extends DomainError {
  declare readonly code: BankMatchErrorCode;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MatchRuleInput {
  companyId: string;
  /** Omit for a rule that applies to every bank account of the company. */
  bankAccountId?: string;
  name: string;
  /** Lower runs first; default 100. */
  priority?: number;
  /** Validated by validateMatchRule. */
  definition: unknown;
  /** GL account the rule suggests for the counter line. */
  accountId: string;
  createdBy?: string;
}

/** Store a bank rule. Returns its id. */
export async function createMatchRule(trx: Trx, input: MatchRuleInput): Promise<string> {
  const definition = validateMatchRule(input.definition);
  const r = await sql<{ id: string }>`
    INSERT INTO app.bank_match_rule (company_id, bank_account_id, name, priority, definition, account_id, created_by)
    VALUES (${input.companyId}, ${input.bankAccountId ?? null}, ${input.name.trim()}, ${input.priority ?? 100},
            ${JSON.stringify(definition)}::jsonb, ${input.accountId}, ${input.createdBy ?? null})
    RETURNING id::text`.execute(trx);
  const row = r.rows[0];
  if (!row) throw new Error('bank rule insert returned nothing');
  return row.id;
}

interface BankAccountRow {
  id: string;
  company_id: string;
  gl_account_id: string;
}

async function bankAccount(trx: Trx, id: string): Promise<BankAccountRow> {
  if (!UUID_RE.test(id)) throw new BankMatchError('NOT_FOUND', `bank account ${id} not found`);
  const r = await sql<BankAccountRow>`
    SELECT id::text, company_id::text, gl_account_id::text FROM app.bank_account WHERE id = ${id}`.execute(
    trx,
  );
  const row = r.rows[0];
  if (!row) throw new BankMatchError('NOT_FOUND', `bank account ${id} not found`);
  return row;
}

async function unmatchedLines(trx: Trx, bankAccountId: string): Promise<MatchLine[]> {
  const r = await sql<{
    id: string;
    amount: string;
    description: string;
    reference: string | null;
    posted_on: string;
  }>`
    SELECT l.id::text, l.amount::text, l.description, l.reference,
           to_char(l.posted_on, 'YYYY-MM-DD') AS posted_on
      FROM app.bank_statement_line l
      JOIN app.bank_statement s ON s.tenant_id = l.tenant_id AND s.id = l.statement_id
     WHERE l.bank_account_id = ${bankAccountId} AND l.status = 'unmatched' AND s.status = 'imported'
     ORDER BY l.posted_on, l.statement_id, l.line_no`.execute(trx);
  return r.rows.map((x) => ({
    id: x.id,
    amount: x.amount,
    description: x.description,
    reference: x.reference,
    postedOn: x.posted_on,
  }));
}

/**
 * Posted book transactions on the bank's GL account with no active match, dated inside the
 * window around the unmatched lines.
 */
async function unmatchedCandidates(
  trx: Trx,
  bank: BankAccountRow,
  from: string,
  to: string,
): Promise<MatchCandidate[]> {
  const r = await sql<{
    kind: MatchCandidate['kind'];
    id: string;
    entry_id: string;
    amount: string;
    date: string;
    refs: (string | null)[];
    failed_on: string | null;
  }>`
    SELECT 'customer_receipt' AS kind, r.id::text, r.entry_id::text, r.amount::text,
           to_char(r.receipt_date, 'YYYY-MM-DD') AS date, ARRAY[r.reference, r.receipt_no] AS refs,
           NULL::text AS failed_on
      FROM app.customer_receipt r
     WHERE r.company_id = ${bank.company_id} AND r.account_id = ${bank.gl_account_id}
       AND r.receipt_date BETWEEN ${from}::date - ${MATCH_WINDOW_DAYS}::int AND ${to}::date + ${MATCH_WINDOW_DAYS}::int
       AND NOT EXISTS (SELECT 1 FROM app.bank_match m
                        WHERE m.tenant_id = r.tenant_id AND m.journal_entry_id = r.entry_id AND m.status = 'matched')
    UNION ALL
    SELECT 'supplier_payment', b.id::text, c.entry_id::text, (-b.total)::text,
           to_char(c.confirmed_on, 'YYYY-MM-DD'), ARRAY[b.batch_no, c.bank_reference], NULL
      FROM app.payment_batch_confirmation c
      JOIN app.payment_batch b ON b.tenant_id = c.tenant_id AND b.id = c.batch_id
     WHERE c.company_id = ${bank.company_id} AND b.account_id = ${bank.gl_account_id}
       AND c.confirmed_on BETWEEN ${from}::date - ${MATCH_WINDOW_DAYS}::int AND ${to}::date + ${MATCH_WINDOW_DAYS}::int
       AND NOT EXISTS (SELECT 1 FROM app.bank_match m
                        WHERE m.tenant_id = c.tenant_id AND m.journal_entry_id = c.entry_id AND m.status = 'matched')
    UNION ALL
    -- T-0130 (RQ-0241, DL-1487): a posted Stripe payout whose GP-027 entry debits this bank's GL
    -- account by the payout amount; references: payout id, bank trace id, statement descriptor.
    -- T-0436 (RQ-0251 Q4): a failed payout carries its failure date (no candidate on or after it);
    -- a payout whose entries were reconciled as a pair is no candidate at all. T-0496: the failure
    -- date is the bank's date in this account's statement zone (the 0112 guard's own function).
    SELECT 'stripe_payout', p.id::text, p.entry_id::text, p.amount::text,
           to_char(p.arrival_date, 'YYYY-MM-DD'), ARRAY[p.stripe_payout_id, p.trace_id, p.statement_descriptor],
           to_char(app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date, ${bank.id}::uuid), 'YYYY-MM-DD')
      FROM app.stripe_payout p
      LEFT JOIN app.stripe_payout_failure x
        ON x.tenant_id = p.tenant_id AND x.stripe_payout_id = p.stripe_payout_id
     WHERE p.company_id = ${bank.company_id}
       AND p.arrival_date BETWEEN ${from}::date - ${MATCH_WINDOW_DAYS}::int AND ${to}::date + ${MATCH_WINDOW_DAYS}::int
       AND EXISTS (SELECT 1 FROM app.journal_line l
                    WHERE l.tenant_id = p.tenant_id AND l.entry_id = p.entry_id
                      AND l.account_id = ${bank.gl_account_id} AND l.debit = p.amount)
       AND NOT EXISTS (SELECT 1 FROM app.bank_match m
                        WHERE m.tenant_id = p.tenant_id AND m.journal_entry_id = p.entry_id AND m.status = 'matched')
       AND NOT EXISTS (SELECT 1 FROM app.bank_book_offset o
                        WHERE o.tenant_id = p.tenant_id AND o.debit_entry_id = p.entry_id AND o.status = 'matched')
    UNION ALL
    -- T-0436 (RQ-0251 Q2): a failed payout's GP-061 entry credits this bank's GL account by the
    -- payout amount (money out, dated the failure); the return line carries the payout's references.
    -- T-0496: dated the failure at the bank (the bank dates the return line in its own zone).
    SELECT 'stripe_payout_failure', x.id::text, x.entry_id::text, (-x.amount)::text,
           to_char(app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date, ${bank.id}::uuid), 'YYYY-MM-DD'),
           ARRAY[p.stripe_payout_id, p.trace_id, p.statement_descriptor],
           NULL
      FROM app.stripe_payout_failure x
      JOIN app.stripe_payout p ON p.tenant_id = x.tenant_id AND p.stripe_payout_id = x.stripe_payout_id
     WHERE x.company_id = ${bank.company_id}
       AND app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date, ${bank.id}::uuid) BETWEEN ${from}::date - ${MATCH_WINDOW_DAYS}::int AND ${to}::date + ${MATCH_WINDOW_DAYS}::int
       AND EXISTS (SELECT 1 FROM app.journal_line l
                    WHERE l.tenant_id = x.tenant_id AND l.entry_id = x.entry_id
                      AND l.account_id = ${bank.gl_account_id} AND l.credit = x.amount)
       AND NOT EXISTS (SELECT 1 FROM app.bank_match m
                        WHERE m.tenant_id = x.tenant_id AND m.journal_entry_id = x.entry_id AND m.status = 'matched')
       AND NOT EXISTS (SELECT 1 FROM app.bank_book_offset o
                        WHERE o.tenant_id = x.tenant_id AND o.credit_entry_id = x.entry_id AND o.status = 'matched')
     ORDER BY 5, 2`.execute(trx);
  return r.rows.map((x) => ({
    kind: x.kind,
    id: x.id,
    entryId: x.entry_id,
    amount: x.amount,
    date: x.date,
    references: x.refs.filter((s): s is string => s !== null && s.trim() !== ''),
    ...(x.failed_on === null ? {} : { failedOn: x.failed_on }),
  }));
}

/** A Stripe payout candidate is recorded as its journal entry (0056 `journal_entry` source). */
const isEntrySource = (kind: string | null): kind is 'stripe_payout' | 'stripe_payout_failure' =>
  kind === 'stripe_payout' || kind === 'stripe_payout_failure';

/**
 * Open payout suggestions that can no longer be right (T-0436, RQ-0251 Q4): a payout that failed
 * on or before the line's date, or an entry reconciled against its offsetting entry. Dismissed.
 */
async function dismissStaleEntrySuggestions(
  trx: Trx,
  bankAccountId: string,
  by: string | null,
): Promise<void> {
  await sql`
    UPDATE app.bank_match_entry_suggestion s
       SET status = 'dismissed', decided_by = ${by}, decided_at = clock_timestamp()
      FROM app.bank_statement_line l
     WHERE s.bank_account_id = ${bankAccountId} AND s.status = 'open'
       AND l.tenant_id = s.tenant_id AND l.id = s.statement_line_id
       AND ((s.source_kind = 'stripe_payout' AND EXISTS (
              SELECT 1 FROM app.stripe_payout p
                JOIN app.stripe_payout_failure x
                  ON x.tenant_id = p.tenant_id AND x.stripe_payout_id = p.stripe_payout_id
               WHERE p.tenant_id = s.tenant_id AND p.id = s.source_id
                 AND app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date, l.bank_account_id) <= l.posted_on))
         OR EXISTS (SELECT 1 FROM app.bank_book_offset o
                     WHERE o.tenant_id = s.tenant_id AND o.status = 'matched'
                       AND s.journal_entry_id IN (o.debit_entry_id, o.credit_entry_id)))`.execute(
    trx,
  );
}

async function activeRules(trx: Trx, bank: BankAccountRow): Promise<MatchRule[]> {
  const r = await sql<{
    id: string;
    name: string;
    priority: number;
    definition: unknown;
    account_id: string;
  }>`
    SELECT id::text, name, priority, definition, account_id::text FROM app.bank_match_rule
     WHERE company_id = ${bank.company_id} AND status = 'active'
       AND (bank_account_id IS NULL OR bank_account_id = ${bank.id})`.execute(trx);
  return r.rows.map((x) => ({
    id: x.id,
    name: x.name,
    priority: x.priority,
    accountId: x.account_id,
    ...validateMatchRule(x.definition),
  }));
}

export interface MatchingRunResult {
  linesConsidered: number;
  autoMatched: number;
  /** New open suggestions stored by this run (existing open ones are not repeated). */
  suggested: number;
}

/** Run exact matching and rule suggestions for one bank account's unmatched lines. */
export async function runMatching(
  trx: Trx,
  opts: { bankAccountId: string; runBy?: string },
): Promise<MatchingRunResult> {
  const bank = await bankAccount(trx, opts.bankAccountId);
  // One run per bank account at a time, so two runs cannot pair the same transaction twice.
  // FOR NO KEY UPDATE (T-0454, DL-1639): serialises the bank-account lockers without blocking the
  // FOR KEY SHARE of a bank_match insert's foreign-key check.
  await sql`SELECT 1 FROM app.bank_account WHERE id = ${bank.id} FOR NO KEY UPDATE`.execute(trx);
  await dismissStaleEntrySuggestions(trx, bank.id, opts.runBy ?? null);
  const lines = await unmatchedLines(trx, bank.id);
  if (lines.length === 0) return { linesConsidered: 0, autoMatched: 0, suggested: 0 };
  const dates = lines.map((l) => l.postedOn).sort();
  const candidates = await unmatchedCandidates(trx, bank, dates[0] ?? '', dates.at(-1) ?? '');
  const plan = planMatches(lines, candidates, await activeRules(trx, bank));

  for (const a of plan.auto) {
    // A Stripe payout (or its failure, T-0436) is matched as its journal entry (0056 allows and
    // guards that source).
    const payout = isEntrySource(a.candidate.kind);
    await recordMatch(trx, bank, {
      lineId: a.lineId,
      entryId: a.candidate.entryId,
      sourceKind: payout ? 'journal_entry' : a.candidate.kind,
      sourceId: payout ? a.candidate.entryId : a.candidate.id,
      method: 'auto_exact',
      ruleId: null,
      by: opts.runBy ?? null,
    });
  }
  let suggested = 0;
  for (const s of plan.suggestions) {
    // The 0056 CHECK has no Stripe payout source and cannot be widened (DL-0304): a payout
    // suggestion goes to the 0107 table, whose guard checks that the payout posted the entry.
    const r =
      s.kind === 'candidate' && isEntrySource(s.candidate.kind)
        ? await sql`
          INSERT INTO app.bank_match_entry_suggestion (company_id, bank_account_id, statement_line_id,
                                                       source_kind, source_id, journal_entry_id, basis)
          SELECT ${bank.company_id}, ${bank.id}, ${s.lineId}, ${s.candidate.kind}, ${s.candidate.id},
                 ${s.candidate.entryId}, ${s.basis ?? 'reference'}
           WHERE NOT EXISTS (SELECT 1 FROM app.bank_match_entry_suggestion x
                              WHERE x.statement_line_id = ${s.lineId}
                                AND x.journal_entry_id = ${s.candidate.entryId} AND x.status = 'open')
          RETURNING id`.execute(trx)
        : s.kind === 'rule'
          ? await sql`
          INSERT INTO app.bank_match_suggestion (company_id, bank_account_id, statement_line_id, kind, rule_id, account_id)
          SELECT ${bank.company_id}, ${bank.id}, ${s.lineId}, 'rule', ${s.ruleId}, ${s.accountId}
           WHERE NOT EXISTS (SELECT 1 FROM app.bank_match_suggestion x
                              WHERE x.statement_line_id = ${s.lineId} AND x.kind = 'rule'
                                AND x.rule_id = ${s.ruleId} AND x.status = 'open')
          RETURNING id`.execute(trx)
          : await sql`
          INSERT INTO app.bank_match_suggestion (company_id, bank_account_id, statement_line_id, kind,
                                                 source_kind, source_id, journal_entry_id)
          SELECT ${bank.company_id}, ${bank.id}, ${s.lineId}, 'candidate', ${s.candidate.kind},
                 ${s.candidate.id}, ${s.candidate.entryId}
           WHERE NOT EXISTS (SELECT 1 FROM app.bank_match_suggestion x
                              WHERE x.statement_line_id = ${s.lineId} AND x.kind = 'candidate'
                                AND x.journal_entry_id = ${s.candidate.entryId} AND x.status = 'open')
          RETURNING id`.execute(trx);
    suggested += r.rows.length;
  }
  return { linesConsidered: lines.length, autoMatched: plan.auto.length, suggested };
}

interface MatchFacts {
  lineId: string;
  entryId: string;
  sourceKind: 'customer_receipt' | 'supplier_payment' | 'bank_transaction' | 'journal_entry';
  sourceId: string;
  method: 'auto_exact' | 'rule' | 'suggestion' | 'created' | 'manual';
  ruleId: string | null;
  by: string | null;
}

/** Insert the match, mark the line matched and close the line's other open suggestions. */
async function recordMatch(
  trx: Trx,
  bank: BankAccountRow,
  m: MatchFacts,
  accepted: string | null = null,
): Promise<string> {
  const r = await sql<{ id: string }>`
    INSERT INTO app.bank_match (company_id, bank_account_id, statement_line_id, journal_entry_id,
                                source_kind, source_id, method, rule_id, matched_by)
    VALUES (${bank.company_id}, ${bank.id}, ${m.lineId}, ${m.entryId}, ${m.sourceKind}, ${m.sourceId},
            ${m.method}, ${m.ruleId}, ${m.by})
    RETURNING id::text`
    .execute(trx)
    .catch((e: unknown) => {
      // 0112 (T-0447 L3): a payout that failed on or before the line's date, posted meanwhile.
      if ((e as { constraint?: string } | null)?.constraint === 'bank_match_payout_failed') {
        throw new BankMatchError('PAYOUT_FAILED', (e as Error).message, { cause: e });
      }
      throw e;
    });
  await sql`UPDATE app.bank_statement_line SET status = 'matched' WHERE id = ${m.lineId}`.execute(
    trx,
  );
  for (const table of [sql`app.bank_match_suggestion`, sql`app.bank_match_entry_suggestion`]) {
    await sql`
      UPDATE ${table}
         SET status = CASE WHEN id = ${accepted} THEN 'accepted' ELSE 'dismissed' END,
             decided_by = ${m.by}, decided_at = clock_timestamp()
       WHERE statement_line_id = ${m.lineId} AND status = 'open'`.execute(trx);
  }
  const row = r.rows[0];
  if (!row) throw new Error('bank match insert returned nothing');
  return row.id;
}

export interface LineMatchView {
  id: string;
  journalEntryId: string;
  sourceKind: string;
  sourceId: string;
  method: string;
  ruleId: string | null;
  status: string;
  matchedBy: string | null;
}

export interface SuggestionView {
  id: string;
  kind: 'candidate' | 'rule';
  sourceKind: string | null;
  sourceId: string | null;
  journalEntryId: string | null;
  ruleId: string | null;
  accountId: string | null;
  /** Candidates: 'reference' (exact but not unique) or 'amount' (T-0403); rules: null. */
  basis: 'reference' | 'amount' | null;
  status: 'open' | 'accepted' | 'dismissed';
}

/** A line's active match (or null) and all its suggestions, oldest first. */
export async function listLineMatching(
  trx: Trx,
  statementLineId: string,
): Promise<{ match: LineMatchView | null; suggestions: SuggestionView[] }> {
  const m = await sql<LineMatchView>`
    SELECT id::text, journal_entry_id::text AS "journalEntryId", source_kind AS "sourceKind",
           source_id::text AS "sourceId", method, rule_id::text AS "ruleId", status,
           matched_by::text AS "matchedBy"
      FROM app.bank_match WHERE statement_line_id = ${statementLineId} AND status = 'matched'`.execute(
    trx,
  );
  const s = await sql<SuggestionView>`
    SELECT id::text, kind, source_kind AS "sourceKind", source_id::text AS "sourceId",
           journal_entry_id::text AS "journalEntryId", rule_id::text AS "ruleId",
           account_id::text AS "accountId", basis, status
      FROM app.bank_line_suggestion WHERE statement_line_id = ${statementLineId}
     ORDER BY created_at, id`.execute(trx);
  return { match: m.rows[0] ?? null, suggestions: s.rows };
}

/** A counter line of a transaction created from a statement line (base currency). */
export interface CounterLine {
  account: AccountRef;
  /** Positive decimal string; the side is the opposite of the bank line's. */
  amount: string;
  taxCodeId?: string;
  taxAmount?: string;
  dimensions?: readonly string[];
  partyId?: string;
  memo?: string;
}

export interface CreateTransactionInput {
  statementLineId: string;
  /** The counter lines; omit when accepting a rule suggestion (one line to its account). */
  lines?: readonly CounterLine[];
  /** An open rule suggestion of this line being accepted. */
  fromSuggestionId?: string;
  /** Default: the line's posting date. */
  entryDate?: string;
  memo?: string;
  createdBy: string;
  settings: SodSettings;
  outbox?: PostingOutbox;
}

export interface CreateTransactionResult {
  matchId: string;
  manualJournalId: string;
  entryId: string;
  entryNo: string;
  /** True when this line's transaction already existed: nothing new was posted. */
  replayed: boolean;
}

/** The transaction fields a preview needs: no SoD settings, no outbox (nothing is posted). */
export type PreviewTransactionInput = Omit<CreateTransactionInput, 'settings' | 'outbox'>;

/** The journal a transaction from a line would post (the posting engine's preview). */
export type TransactionPreview = ManualJournalPreview;

interface LineRow {
  id: string;
  bank_account_id: string;
  amount: string;
  description: string;
  reference: string | null;
  posted_on: string;
  status: string;
  currency: string;
  base_currency: string;
}

async function statementLine(trx: Trx, id: string, lock: boolean): Promise<LineRow> {
  if (!UUID_RE.test(id)) throw new BankMatchError('NOT_FOUND', `statement line ${id} not found`);
  const lr = await sql<LineRow>`
    SELECT l.id::text, l.bank_account_id::text, l.amount::text, l.description, l.reference,
           to_char(l.posted_on, 'YYYY-MM-DD') AS posted_on, l.status, s.currency,
           c.base_currency
      FROM app.bank_statement_line l
      JOIN app.bank_statement s ON s.tenant_id = l.tenant_id AND s.id = l.statement_id
      JOIN app.company c ON c.tenant_id = l.tenant_id AND c.id = l.company_id
     WHERE l.id = ${id}
     ${lock ? sql`FOR UPDATE OF l` : sql``}`.execute(trx);
  const line = lr.rows[0];
  if (!line) throw new BankMatchError('NOT_FOUND', `statement line ${id} not found`);
  return line;
}

const alreadyMatched = (line: LineRow) =>
  new BankMatchError(
    'ALREADY_MATCHED',
    `statement line ${line.id} is ${line.status}; unmatch it before creating a transaction`,
  );

/**
 * The manual journal a transaction from an unmatched line posts: the bank line on the bank's GL
 * account plus the counter lines (or the accepted rule's account). The one builder of both the
 * post and the preview (T-0150), so the preview shows what the post writes.
 */
async function transactionJournal(
  trx: Trx,
  line: LineRow,
  bank: BankAccountRow,
  input: PreviewTransactionInput,
): Promise<{ journal: ManualJournalInput; ruleId: string | null }> {
  // Review 1 M1 (DL-1872): the opening bank balance already holds every line up to its date.
  const opening = await openingBalanceDate(trx, bank.company_id);
  if (opening !== null && line.posted_on <= opening) {
    throw new BankMatchError(
      'BEFORE_OPENING_BALANCE',
      `This bank line is dated ${dateWords(line.posted_on)}: money up to ${dateWords(opening)} is already in your opening balances, so entering it would count it twice. Leave it unmatched, or exclude it from the reconciliation.`,
    );
  }
  if (line.currency !== line.base_currency) {
    throw new BankMatchError(
      'INVALID_TRANSACTION',
      `the line is in ${line.currency}; creating a transaction needs the base currency ${line.base_currency}`,
    );
  }
  let counter: readonly CounterLine[];
  let ruleId: string | null = null;
  const amount = Money.of(line.amount, line.currency);
  if (input.fromSuggestionId !== undefined) {
    const sr = await sql<{
      id: string;
      kind: string;
      status: string;
      rule_id: string | null;
      account_id: string | null;
    }>`
      SELECT id::text, kind, status, rule_id::text, account_id::text FROM app.bank_match_suggestion
       WHERE id = ${UUID_RE.test(input.fromSuggestionId) ? input.fromSuggestionId : null}
         AND statement_line_id = ${line.id}`.execute(trx);
    const s = sr.rows[0];
    if (!s || s.kind !== 'rule' || s.account_id === null) {
      throw new BankMatchError(
        'NOT_FOUND',
        `rule suggestion ${input.fromSuggestionId} not found for this line`,
      );
    }
    if (s.status !== 'open') {
      throw new BankMatchError('SUGGESTION_CLOSED', `suggestion ${s.id} is ${s.status}`);
    }
    ruleId = s.rule_id;
    counter = input.lines ?? [
      { account: { id: s.account_id }, amount: amount.abs().toNumericString() },
    ];
  } else {
    counter = input.lines ?? [];
  }
  if (counter.length === 0) {
    throw new BankMatchError(
      'INVALID_TRANSACTION',
      'a transaction needs at least one counter line',
    );
  }

  // Bank side: money in debits the bank, money out credits it; counter lines take the other side.
  const bankIn = amount.isPositive();
  const side = (v: string, debit: boolean) => (debit ? { debit: v } : { credit: v });
  const lines: PostingLineInput[] = [
    {
      account: { id: bank.gl_account_id },
      ...side(amount.abs().toNumericString(), bankIn),
      memo: line.description.slice(0, 200),
    },
    ...counter.map((c): PostingLineInput => ({
      account: c.account,
      ...side(c.amount, !bankIn),
      ...(c.taxCodeId === undefined ? {} : { taxCodeId: c.taxCodeId }),
      ...(c.taxAmount === undefined ? {} : { taxAmount: c.taxAmount }),
      ...(c.dimensions === undefined ? {} : { dimensions: c.dimensions }),
      ...(c.partyId === undefined ? {} : { partyId: c.partyId }),
      ...(c.memo === undefined ? {} : { memo: c.memo }),
    })),
  ];
  const memo =
    input.memo ??
    `Bank ${line.posted_on}: ${line.description}${line.reference ? ` (${line.reference})` : ''}`;
  return {
    journal: {
      companyId: bank.company_id,
      entryDate: input.entryDate ?? line.posted_on,
      memo: memo.slice(0, 500),
      lines,
    },
    ruleId,
  };
}

/**
 * "Show me the journal" before a transaction is created from a line (T-0150, P4, design §3.9):
 * the posting engine's preview of the manual journal createTransactionFromLine would post, with
 * account names. Refuses what the post refuses (ALREADY_MATCHED, INVALID_TRANSACTION, the
 * suggestion checks, and the engine's UNBALANCED, CONTROL_ACCOUNT, period refusals …). Takes no
 * lock and writes nothing.
 */
export async function previewTransactionFromLine(
  trx: Trx,
  input: PreviewTransactionInput,
): Promise<TransactionPreview> {
  const line = await statementLine(trx, input.statementLineId, false);
  if (line.status !== 'unmatched') throw alreadyMatched(line);
  const bank = await bankAccount(trx, line.bank_account_id);
  const { journal } = await transactionJournal(trx, line, bank, input);
  return previewManualJournalInput(trx, { input: journal, createdBy: input.createdBy });
}

/**
 * Create a transaction from an unmatched statement line: a manual journal posted through the
 * posting engine, then matched to the line (SS-UC08-05).
 */
export async function createTransactionFromLine(
  trx: Trx,
  input: CreateTransactionInput,
): Promise<CreateTransactionResult> {
  const line = await statementLine(trx, input.statementLineId, true);
  const bank = await bankAccount(trx, line.bank_account_id);
  const key = `bank_line:${line.id}`;

  if (line.status !== 'unmatched') {
    const existing = await sql<{
      match_id: string;
      mj: string;
      entry_id: string;
      entry_no: string;
    }>`
      SELECT m.id::text AS match_id, m.source_id::text AS mj, m.journal_entry_id::text AS entry_id,
             e.entry_no
        FROM app.bank_match m JOIN app.journal_entry e ON e.tenant_id = m.tenant_id AND e.id = m.journal_entry_id
       WHERE m.statement_line_id = ${line.id} AND m.status = 'matched' AND m.source_kind = 'bank_transaction'
         AND EXISTS (SELECT 1 FROM app.manual_journal j WHERE j.id = m.source_id AND j.idempotency_key = ${key})`.execute(
      trx,
    );
    const x = existing.rows[0];
    if (x) {
      return {
        matchId: x.match_id,
        manualJournalId: x.mj,
        entryId: x.entry_id,
        entryNo: x.entry_no,
        replayed: true,
      };
    }
    throw alreadyMatched(line);
  }

  const { journal, ruleId } = await transactionJournal(trx, line, bank, input);
  const { id: manualJournalId } = await createManualJournal(trx, {
    input: journal,
    createdBy: input.createdBy,
    idempotencyKey: key,
  });
  const doc = await getManualJournal(trx, manualJournalId);
  if (doc.status === 'draft') {
    await submitManualJournal(trx, {
      id: manualJournalId,
      submittedBy: input.createdBy,
      settings: input.settings,
    });
  }
  const posted = await postManualJournal(trx, {
    id: manualJournalId,
    postedBy: input.createdBy,
    settings: input.settings,
    ...(input.outbox === undefined ? {} : { outbox: input.outbox }),
  });
  const matchId = await recordMatch(
    trx,
    bank,
    {
      lineId: line.id,
      entryId: posted.entryId,
      sourceKind: 'bank_transaction',
      sourceId: manualJournalId,
      method: ruleId === null ? 'created' : 'rule',
      ruleId,
      by: input.createdBy,
    },
    input.fromSuggestionId ?? null,
  );
  return {
    matchId,
    manualJournalId,
    entryId: posted.entryId,
    entryNo: posted.entryNo,
    replayed: false,
  };
}

export interface AcceptSuggestionInput {
  statementLineId: string;
  suggestionId: string;
  by: string;
}

export interface AcceptSuggestionResult {
  matchId: string;
  journalEntryId: string;
  /** A Stripe payout is matched as its journal entry (T-0403, as T-0130's auto match). */
  sourceKind: 'customer_receipt' | 'supplier_payment' | 'journal_entry';
  sourceId: string;
}

interface CandidateRow {
  id: string;
  kind: 'candidate' | 'rule';
  status: string;
  source_kind:
    'customer_receipt' | 'supplier_payment' | 'stripe_payout' | 'stripe_payout_failure' | null;
  source_id: string | null;
  journal_entry_id: string | null;
}

/** The suggestion of a line, locked, from whichever table holds it (0056 or 0107). */
async function lockedSuggestion(
  trx: Trx,
  lineId: string,
  suggestionId: string,
): Promise<CandidateRow | undefined> {
  const id = UUID_RE.test(suggestionId) ? suggestionId : null;
  const old = await sql<CandidateRow>`
    SELECT id::text, kind, status, source_kind, source_id::text, journal_entry_id::text
      FROM app.bank_match_suggestion
     WHERE id = ${id} AND statement_line_id = ${lineId}
       FOR UPDATE`.execute(trx);
  if (old.rows[0]) return old.rows[0];
  const entry = await sql<CandidateRow>`
    SELECT id::text, 'candidate' AS kind, status, source_kind, source_id::text, journal_entry_id::text
      FROM app.bank_match_entry_suggestion
     WHERE id = ${id} AND statement_line_id = ${lineId}
       FOR UPDATE`.execute(trx);
  return entry.rows[0];
}

/**
 * Accept an open candidate suggestion of a line (T-0160, UC-08 step 3): match the line to the
 * suggested receipt or payment with method `suggestion`, close the suggestion as accepted and the
 * line's other open suggestions as dismissed (recordMatch). No journal is posted: the entry is
 * already posted. The database guard (0056) re-checks that the entry moves the bank GL account by
 * the line amount, and its unique index refuses an entry that already has an active match, so a
 * stale candidate is refused.
 *
 * Refusals: NOT_FOUND (no such suggestion for this line), SUGGESTION_CLOSED (already accepted or
 * dismissed), NOT_A_CANDIDATE (a rule suggestion needs a transaction), ALREADY_MATCHED.
 */
export async function acceptSuggestion(
  trx: Trx,
  input: AcceptSuggestionInput,
): Promise<AcceptSuggestionResult> {
  const line = await statementLine(trx, input.statementLineId, true);
  const s = await lockedSuggestion(trx, line.id, input.suggestionId);
  if (!s) {
    throw new BankMatchError(
      'NOT_FOUND',
      `suggestion ${input.suggestionId} not found for this line`,
    );
  }
  if (s.status !== 'open') {
    throw new BankMatchError('SUGGESTION_CLOSED', `suggestion ${s.id} is ${s.status}`);
  }
  if (
    s.kind !== 'candidate' ||
    s.source_kind === null ||
    s.source_id === null ||
    s.journal_entry_id === null
  ) {
    throw new BankMatchError(
      'NOT_A_CANDIDATE',
      `suggestion ${s.id} is a rule suggestion; create a transaction from the line to accept it`,
    );
  }
  if (line.status !== 'unmatched') {
    throw new BankMatchError('ALREADY_MATCHED', `statement line ${line.id} is ${line.status}`);
  }
  // A stale suggestion: its entry is matched to another line meanwhile (the unique index would
  // refuse it too; this names the refusal).
  const taken = await sql`
    SELECT 1 FROM app.bank_match WHERE journal_entry_id = ${s.journal_entry_id} AND status = 'matched'`.execute(
    trx,
  );
  if (taken.rows.length > 0) {
    throw new BankMatchError(
      'ALREADY_MATCHED',
      `journal entry ${s.journal_entry_id} is already matched to another statement line`,
    );
  }
  // T-0436 (RQ-0251 Q4): a payout that failed on or before the line's date cannot explain it (the
  // suggestion predates the failure). An entry reconciled as a pair has its suggestions dismissed
  // when it is paired, and the 0110 guard refuses its match whatever the caller.
  if (s.source_kind === 'stripe_payout') {
    const failed = await sql<{ failed_on: string }>`
      SELECT to_char(app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date, ${line.bank_account_id}::uuid), 'YYYY-MM-DD') AS failed_on
        FROM app.stripe_payout p
        JOIN app.stripe_payout_failure x
          ON x.tenant_id = p.tenant_id AND x.stripe_payout_id = p.stripe_payout_id
       WHERE p.id = ${s.source_id}
         AND app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date, ${line.bank_account_id}::uuid) <= ${line.posted_on}::date`.execute(
      trx,
    );
    const f = failed.rows[0];
    if (f) {
      throw new BankMatchError(
        'PAYOUT_FAILED',
        `the payout of suggestion ${s.id} failed on ${f.failed_on}; it cannot explain a line dated ${line.posted_on}`,
      );
    }
  }
  const bank = await bankAccount(trx, line.bank_account_id);
  const sourceKind = isEntrySource(s.source_kind) ? 'journal_entry' : s.source_kind;
  const sourceId = isEntrySource(s.source_kind) ? s.journal_entry_id : s.source_id;
  const matchId = await recordMatch(
    trx,
    bank,
    {
      lineId: line.id,
      entryId: s.journal_entry_id,
      sourceKind,
      sourceId,
      method: 'suggestion',
      ruleId: null,
      by: input.by,
    },
    s.id,
  );
  return { matchId, journalEntryId: s.journal_entry_id, sourceKind, sourceId };
}

export interface ReconcileFailedPayoutPairInput {
  bankAccountId: string;
  /** The Stripe payout id (po_…) of a payout that failed after it was paid. */
  stripePayoutId: string;
  by: string;
}

export interface ReconcileFailedPayoutPairResult {
  offsetId: string;
  /** The payout's GP-027 entry (money in). */
  payoutEntryId: string;
  /** Its GP-061 entry (money out). */
  failureEntryId: string;
  /** True when the pair was already reconciled: nothing new was recorded. */
  replayed: boolean;
}

const PAYOUT_ID_RE = /^po_[A-Za-z0-9]{8,64}$/;

/**
 * A failed payout that never reached the bank (T-0436, RQ-0251 Q3): a person reconciles its GP-027
 * and GP-061 entries against each other on the bank account, with no statement line (as Xero's
 * Mark as Reconciled, QuickBooks ticking both in the Reconcile window, Odoo reconciling the
 * journal items). Nothing is posted: the bank already nets to 0.00 (GP-061). The pair then leaves
 * the outstanding book items and neither entry can be matched to a statement line (migration 0110
 * guards). Idempotent per payout.
 *
 * Refusals: NOT_FOUND (no failed payout of that id in the bank account's company),
 * NOT_A_CANDIDATE (its entries are not on this bank account's GL account), ALREADY_MATCHED (an
 * entry is matched to a statement line — reconcile the lines instead).
 */
export async function reconcileFailedPayoutPair(
  trx: Trx,
  input: ReconcileFailedPayoutPairInput,
): Promise<ReconcileFailedPayoutPairResult> {
  const bank = await bankAccount(trx, input.bankAccountId);
  // Serialise with matching runs of this account (runMatching locks the same row). FOR NO KEY
  // UPDATE (T-0454 I2, DL-1639): a match holding an entry lock while its foreign-key check takes
  // FOR KEY SHARE on the account is not blocked, so the two never deadlock.
  await sql`SELECT 1 FROM app.bank_account WHERE id = ${bank.id} FOR NO KEY UPDATE`.execute(trx);
  const pr = await sql<{ failure_id: string; payout_entry: string; failure_entry: string }>`
    SELECT x.id::text AS failure_id, p.entry_id::text AS payout_entry, x.entry_id::text AS failure_entry
      FROM app.stripe_payout_failure x
      JOIN app.stripe_payout p ON p.tenant_id = x.tenant_id AND p.stripe_payout_id = x.stripe_payout_id
     WHERE x.company_id = ${bank.company_id}
       AND x.stripe_payout_id = ${PAYOUT_ID_RE.test(input.stripePayoutId) ? input.stripePayoutId : null}`.execute(
    trx,
  );
  const pair = pr.rows[0];
  if (!pair) {
    throw new BankMatchError(
      'NOT_FOUND',
      `no failed Stripe payout ${input.stripePayoutId} in this bank account's company`,
    );
  }
  const done = await sql<{ id: string }>`
    SELECT id::text FROM app.bank_book_offset
     WHERE source_kind = 'stripe_payout_failure' AND source_id = ${pair.failure_id}
       AND bank_account_id = ${bank.id} AND status = 'matched'`.execute(trx);
  const result = (offsetId: string, replayed: boolean): ReconcileFailedPayoutPairResult => ({
    offsetId,
    payoutEntryId: pair.payout_entry,
    failureEntryId: pair.failure_entry,
    replayed,
  });
  if (done.rows[0]) return result(done.rows[0].id, true);
  const onAccount = await sql<{ n: number }>`
    SELECT count(DISTINCT l.entry_id)::int AS n FROM app.journal_line l
     WHERE l.entry_id IN (${pair.payout_entry}::uuid, ${pair.failure_entry}::uuid)
       AND l.account_id = ${bank.gl_account_id}`.execute(trx);
  if (onAccount.rows[0]?.n !== 2) {
    throw new BankMatchError(
      'NOT_A_CANDIDATE',
      `the entries of payout ${input.stripePayoutId} are not on this bank account's GL account`,
    );
  }
  const matched = await sql`
    SELECT 1 FROM app.bank_match
     WHERE status = 'matched'
       AND journal_entry_id IN (${pair.payout_entry}::uuid, ${pair.failure_entry}::uuid)`.execute(
    trx,
  );
  if (matched.rows.length > 0) {
    throw new BankMatchError(
      'ALREADY_MATCHED',
      `an entry of payout ${input.stripePayoutId} is matched to a statement line; reconcile the lines instead`,
    );
  }
  const r = await sql<{ id: string }>`
    INSERT INTO app.bank_book_offset (company_id, bank_account_id, source_kind, source_id,
                                      debit_entry_id, credit_entry_id, matched_by)
    VALUES (${bank.company_id}, ${bank.id}, 'stripe_payout_failure', ${pair.failure_id},
            ${pair.payout_entry}, ${pair.failure_entry}, ${input.by})
    RETURNING id::text`
    .execute(trx)
    .catch((e: unknown) => {
      // 0110: an entry matched to a statement line meanwhile (seen once its entry lock was free).
      if ((e as { constraint?: string } | null)?.constraint === 'bank_book_offset_matched') {
        throw new BankMatchError(
          'ALREADY_MATCHED',
          `an entry of payout ${input.stripePayoutId} is matched to a statement line; reconcile the lines instead`,
          { cause: e },
        );
      }
      throw e;
    });
  const offsetId = r.rows[0]?.id;
  if (!offsetId) throw new Error('bank book offset insert returned nothing');
  await dismissStaleEntrySuggestions(trx, bank.id, input.by);
  await trx
    .insertInto('audit.audit_log')
    .values({
      actor_type: 'user',
      actor_user_id: input.by,
      action: 'bank.failed_payout_pair_reconciled',
      entity_type: 'bank_book_offset',
      entity_id: offsetId,
      before: null,
      after: JSON.stringify({
        companyId: bank.company_id,
        bankAccountId: bank.id,
        stripePayoutId: input.stripePayoutId,
        payoutEntryId: pair.payout_entry,
        failureEntryId: pair.failure_entry,
      }),
    })
    .execute();
  return result(offsetId, false);
}

export interface MatchLineToReceiptInput {
  statementLineId: string;
  receiptId: string;
  /** `created`: the receipt was recorded from this line; `manual`: a person chose it. */
  method: 'created' | 'manual';
  by: string;
}

export interface MatchLineToReceiptResult {
  matchId: string;
  journalEntryId: string;
  /** The line was already matched to this receipt: nothing was written. */
  replayed: boolean;
}

/**
 * Match a money-in statement line to a customer receipt the matcher did not suggest (T-0537 AC-2,
 * RQ-0274, DL-1856): the receipt just recorded from the line, or one recorded earlier ("Is this the
 * same payment?"). Writes the same match row as an accepted suggestion (recordMatch, which also
 * dismisses the line's open suggestions). The receipt must be deposited to the line's bank GL
 * account for exactly the line's amount; the 0056 guard re-checks the entry and its unique index
 * refuses a receipt already matched elsewhere. A repeat for the same receipt returns the match.
 *
 * Refusals: NOT_FOUND, ALREADY_MATCHED (line or receipt), RECEIPT_NOT_THIS_LINE.
 */
export async function matchLineToReceipt(
  trx: Trx,
  input: MatchLineToReceiptInput,
): Promise<MatchLineToReceiptResult> {
  const line = await statementLine(trx, input.statementLineId, true);
  const rid = UUID_RE.test(input.receiptId) ? input.receiptId : null;
  const receipt = (
    await sql<{
      id: string;
      entry_id: string;
      amount: string;
      account_id: string;
      receipt_no: string;
    }>`
      SELECT r.id::text, r.entry_id::text, r.amount::text, r.account_id::text, r.receipt_no
        FROM app.customer_receipt r
        JOIN app.journal_entry e ON e.tenant_id = r.tenant_id AND e.id = r.entry_id
       WHERE r.id = ${rid} AND e.status = 'posted'`.execute(trx)
  ).rows[0];
  if (!receipt) throw new BankMatchError('NOT_FOUND', `receipt ${input.receiptId} not found`);
  const bank = await bankAccount(trx, line.bank_account_id);
  const existing = (
    await sql<{ id: string; statement_line_id: string }>`
      SELECT id::text, statement_line_id::text FROM app.bank_match
       WHERE journal_entry_id = ${receipt.entry_id} AND status = 'matched'`.execute(trx)
  ).rows[0];
  if (existing?.statement_line_id === line.id)
    return { matchId: existing.id, journalEntryId: receipt.entry_id, replayed: true };
  if (line.status !== 'unmatched')
    throw new BankMatchError(
      'ALREADY_MATCHED',
      `statement line ${line.id} is ${line.status}; unmatch it before matching it to a receipt`,
    );
  if (existing)
    throw new BankMatchError(
      'ALREADY_MATCHED',
      `receipt ${receipt.receipt_no} is already matched to another statement line`,
    );
  const lineAmount = Money.of(line.amount, 'XXX');
  const receiptAmount = Money.of(receipt.amount, 'XXX');
  if (!lineAmount.isPositive())
    throw new BankMatchError(
      'RECEIPT_NOT_THIS_LINE',
      `statement line ${line.id} is money out; a customer receipt explains money in`,
    );
  if (receipt.account_id !== bank.gl_account_id)
    throw new BankMatchError(
      'RECEIPT_NOT_THIS_LINE',
      `receipt ${receipt.receipt_no} was deposited to another account, not this bank account`,
    );
  if (!receiptAmount.equals(lineAmount))
    throw new BankMatchError(
      'RECEIPT_NOT_THIS_LINE',
      `receipt ${receipt.receipt_no} is ${receiptAmount.roundToCents().toNumericString()}; the statement line is ${lineAmount.roundToCents().toNumericString()}`,
    );
  const matchId = await recordMatch(trx, bank, {
    lineId: line.id,
    entryId: receipt.entry_id,
    sourceKind: 'customer_receipt',
    sourceId: receipt.id,
    method: input.method,
    ruleId: null,
    by: input.by,
  });
  return { matchId, journalEntryId: receipt.entry_id, replayed: false };
}

/** What a receipt recorded from a statement line takes from it (T-0537 AC-2). */
export interface LineReceiptFacts {
  companyId: string;
  bankAccountId: string;
  /** The bank account's GL account: the receipt is deposited there. */
  glAccountId: string;
  postedOn: string;
  /** The line's amount in cents, as the receipt API takes it ("1375.00"). */
  amount: string;
  status: string;
}

/**
 * The date, amount and bank GL account a receipt recorded from this line must have. Refuses a
 * money-out line (RECEIPT_NOT_THIS_LINE); whether the line is still unmatched is matchLineToReceipt's
 * check, so a repeat of the same request can replay.
 */
export async function lineReceiptFacts(
  trx: Trx,
  statementLineId: string,
): Promise<LineReceiptFacts> {
  const line = await statementLine(trx, statementLineId, false);
  const amount = Money.of(line.amount, 'XXX');
  if (!amount.isPositive())
    throw new BankMatchError(
      'RECEIPT_NOT_THIS_LINE',
      `statement line ${line.id} is money out; a customer receipt explains money in`,
    );
  const bank = await bankAccount(trx, line.bank_account_id);
  const cents = /^(\d+)\.(\d{2})0*$/.exec(amount.toNumericString());
  if (!cents)
    throw new BankMatchError(
      'RECEIPT_NOT_THIS_LINE',
      `statement line ${line.id} has an amount finer than cents`,
    );
  return {
    companyId: bank.company_id,
    bankAccountId: bank.id,
    glAccountId: bank.gl_account_id,
    postedOn: line.posted_on,
    amount: `${cents[1] ?? ''}.${cents[2] ?? ''}`,
    status: line.status,
  };
}

/** A receipt that may explain a money-in line (T-0537 review 1 M2). */
export interface LineReceiptCandidate {
  receiptId: string;
  receiptNo: string;
  receiptDate: string;
  partyName: string;
  amount: string;
  reference: string | null;
}

/**
 * Posted customer receipts not matched to any line, deposited to this line's bank GL account for
 * exactly its amount, dated within 14 days of it, whoever the customer, nearest first (T-0537
 * review 1 M2, DL-1872): the payment was recorded first, its bank line comes later. Empty for a
 * money-out line.
 */
export async function receiptsForLine(
  trx: Trx,
  statementLineId: string,
): Promise<LineReceiptCandidate[]> {
  const line = await statementLine(trx, statementLineId, false);
  if (!Money.of(line.amount, 'XXX').isPositive()) return [];
  const bank = await bankAccount(trx, line.bank_account_id);
  const rows = (
    await sql<{
      id: string;
      receipt_no: string;
      receipt_date: string;
      party_name: string;
      amount: string;
      reference: string | null;
    }>`
      SELECT r.id::text, r.receipt_no, to_char(r.receipt_date, 'YYYY-MM-DD') AS receipt_date,
             p.legal_name AS party_name, r.amount::text, r.reference
        FROM app.customer_receipt r
        JOIN app.journal_entry e ON e.tenant_id = r.tenant_id AND e.id = r.entry_id
        JOIN app.party p ON p.tenant_id = r.tenant_id AND p.id = r.party_id
       WHERE r.company_id = ${bank.company_id}::uuid AND e.status = 'posted'
         AND r.account_id = ${bank.gl_account_id}::uuid
         AND r.amount = ${line.amount}::numeric
         AND r.receipt_date BETWEEN ${line.posted_on}::date - 14 AND ${line.posted_on}::date + 14
         AND NOT EXISTS (SELECT 1 FROM app.bank_match m
                          WHERE m.tenant_id = r.tenant_id AND m.journal_entry_id = r.entry_id
                            AND m.status = 'matched')
       ORDER BY abs(r.receipt_date - ${line.posted_on}::date), r.receipt_date DESC, r.receipt_no`.execute(
      trx,
    )
  ).rows;
  return rows.map((r) => ({
    receiptId: r.id,
    receiptNo: r.receipt_no,
    receiptDate: r.receipt_date,
    partyName: r.party_name,
    amount: Money.of(r.amount, 'XXX').toNumericString(),
    reference: r.reference,
  }));
}
