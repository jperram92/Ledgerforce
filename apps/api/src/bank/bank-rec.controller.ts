/**
 * Bank reconciliation over HTTP (T-0149, UC-08, DL-0481). Thin routes over @ledgerforce/bank.
 * The prefix is `/bank-rec` because the web app owns `/bank/*` (nginx splits on the first path
 * segment, DL-0313).
 *
 * - `GET  /bank-rec/accounts?company_id=` lists bank accounts with the number masked (bank.read).
 * - `GET  /bank-rec/accounts/:id/statements?company_id=` lists imported statements (bank.read).
 * - `POST /bank-rec/accounts/:id/statements` imports a file given as base64
 *   (bank.statement.import). The file hash is the replay record: the same file again answers
 *   200 `duplicate_file`.
 * - `POST /bank-rec/accounts/:id/matching-runs` runs exact matching and rule suggestions
 *   (bank.reconcile). Re-running adds nothing.
 * - `GET  /bank-rec/accounts/:id/lines?company_id=&statement_id=` lists lines with their active
 *   match and open suggestions (bank.read).
 * - `POST /bank-rec/lines/:id/transaction` creates and posts a manual journal from an unmatched
 *   line (bank.reconcile). The module is idempotent per line, so a replay answers 200.
 * - `POST /bank-rec/lines/:id/transaction/preview` the journal that body would post, from the
 *   posting engine's preview (bank.reconcile, T-0150). Writes nothing: no Idempotency-Key.
 * - `POST /bank-rec/lines/:id/unmatch` undoes a match (bank.reconcile). The replay record is the
 *   kept match row: the same user gets 200, anyone else 409 NOT_MATCHED.
 * - `POST /bank-rec/lines/:id/suggestions/:suggestionId/accept` accepts a candidate suggestion:
 *   the line is matched to the suggested receipt or payment, nothing is posted (bank.reconcile,
 *   T-0160). The accepted suggestion is the replay record: same user 200, anyone else 422.
 * - `GET  /bank-rec/statements/:id/report?company_id=&closing_balance=` returns the
 *   reconciliation report (bank.read).
 * - `POST /bank-rec/statements/:id/reconciliation` completes a statement that ties
 *   (bank.reconcile). The completed row is the replay record: same user 200, anyone else 409.
 *
 * - `POST /bank-rec/accounts/:id/failed-payouts/:payoutId/reconcile` reconciles a failed Stripe
 *   payout's GP-027 and GP-061 entries against each other, nothing posted (bank.reconcile **and** a
 *   fresh step-up, T-0447, T-0436 security review L2). The module is idempotent per payout: 201,
 *   a replay 200.
 * - `POST /bank-rec/accounts/:id/failed-payouts/:payoutId/undo` undoes that pair (bank.reconcile
 *   and step-up, T-0446). The replay record is the kept offset: the same user 200, anyone else 409
 *   NOT_MATCHED. Refused 422 RECONCILED / PERIOD_LOCKED under a completed reconciliation or a
 *   hard-locked period.
 *
 * Every other POST needs an Idempotency-Key and is audited. Money is a decimal string. Rows of another
 * company or tenant are 404. Module refusals are 422 with the module's code and message.
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  acceptSuggestion,
  BankMatchError,
  BankReconciliationError,
  completeReconciliation,
  createTransactionFromLine,
  importStatement,
  lineReceiptFacts,
  listCompanyBankAccounts,
  matchLineToReceipt,
  receiptsForLine,
  previewTransactionFromLine,
  reconcileFailedPayoutPair,
  reconciliationReport,
  runMatching,
  StatementImportError,
  suggestedStatementTimezone,
  undoFailedPayoutPair,
  unmatchLine,
  type CounterLine,
  type FailedPayoutPair,
  type PairEntry,
  type PreviewTransactionInput,
  type ReconciliationReport,
  type StatementFormat,
} from '@ledgerforce/bank';
import { ReceiptError, recordReceipt } from '@ledgerforce/ar';
import { PeriodLockedError, type PostingOutbox } from '@ledgerforce/ledger';
import { DomainError } from '@ledgerforce/shared';
import type { Request, Response } from 'express';
import { sql } from 'kysely';
import { principalOf, tokenPrincipalOf } from '../auth/session-tenant-resolver.ts';
import { RequirePermission, RequireStepUp } from '../authz/permission.decorator.ts';
import { loadSodSettings } from '../sod/sod.service.ts';
import { AuditTrail, TenantTx } from '../tenancy/tenant-tx.ts';
import { POSTING_OUTBOX } from '../tokens.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const FORMATS: readonly StatementFormat[] = ['csv', 'ofx', 'camt053'];
const PAYOUT_ID = /^po_[A-Za-z0-9]{8,64}$/;
/** Step-up age for pairing and undoing a failed payout (as the other money-control routes). */
const STEP_UP_SECONDS = 300;

const bad = (message: string): never => {
  throw new BadRequestException({ error: 'invalid_request', message });
};
const notFound = (what: string): never => {
  throw new NotFoundException({ error: 'not_found', message: `${what} not found` });
};
const obj = (v: unknown) =>
  (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
const uuid = (v: unknown, name: string): string =>
  typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : bad(`${name} must be a uuid`);
const optStr = (v: unknown, name: string, max: number): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length > max) bad(`${name} must be text of up to ${String(max)}`);
  return v as string;
};
/** Optional text up to `max` characters with no control characters (security review 1 L4). */
const plainText = (v: unknown, name: string, max: number): string | undefined => {
  const t = optStr(v, name, max);
  // eslint-disable-next-line no-control-regex -- control characters are what is refused (DL-1872)
  if (t !== undefined && /[\u0000-\u001f\u007f]/.test(t))
    bad(`${name} must not hold control characters`);
  return t;
};
const requireKey = (key: string | undefined): void => {
  if (!key || key.length > 200)
    throw new BadRequestException({ error: 'idempotency_key_required' });
};

/** Module and engine refusals: 422 with the module's code. Nothing was written. */
function refusal(e: unknown): never {
  if (e instanceof DomainError || e instanceof PeriodLockedError || e instanceof ReceiptError) {
    throw new UnprocessableEntityException({ error: e.code, message: e.message });
  }
  if (e instanceof StatementImportError) {
    throw new UnprocessableEntityException({ error: 'STATEMENT_REFUSED', message: e.message });
  }
  throw e;
}

const payoutId = (v: unknown): string =>
  typeof v === 'string' && PAYOUT_ID.test(v)
    ? v
    : bad('payoutId must be a Stripe payout id (po_…)');
const pairEntryView = (e: PairEntry) => ({
  entry_id: e.entryId,
  entry_no: e.entryNo,
  entry_date: e.entryDate,
  amount: e.amount.toNumericString(),
});
const pairView = (p: FailedPayoutPair) => ({
  stripe_payout_id: p.stripePayoutId,
  failed_on: p.failedOn,
  amount: p.amount.toNumericString(),
  payout_entry: pairEntryView(p.payoutEntry),
  failure_entry: pairEntryView(p.failureEntry),
});

const reportView = (r: ReconciliationReport) => ({
  company_id: r.companyId,
  bank_account_id: r.bankAccountId,
  statement_id: r.statementId,
  gl_account_id: r.glAccountId,
  currency: r.currency,
  as_of: r.asOf,
  start_date: r.startDate,
  statement_closing_balance: r.statementClosingBalance.toNumericString(),
  book_balance: r.bookBalance.toNumericString(),
  unreconciled_lines: r.unreconciledLines.map((l) => ({
    id: l.id,
    statement_id: l.statementId,
    posted_on: l.postedOn,
    description: l.description,
    reference: l.reference,
    status: l.status,
    amount: l.amount.toNumericString(),
  })),
  unreconciled_lines_total: r.unreconciledLinesTotal.toNumericString(),
  unreconciled_book_items: r.unreconciledBookItems.map((b) => ({
    entry_id: b.entryId,
    entry_no: b.entryNo,
    entry_date: b.entryDate,
    source_type: b.sourceType,
    memo: b.memo,
    amount: b.amount.toNumericString(),
  })),
  unreconciled_book_total: r.unreconciledBookTotal.toNumericString(),
  failed_payout_pairs: r.failedPayoutPairs.map(pairView),
  reconciled_pairs: r.reconciledPairs.map((p) => ({
    offset_id: p.offsetId,
    matched_at: p.matchedAt,
    ...pairView(p),
  })),
  adjusted_statement_balance: r.adjustedStatementBalance.toNumericString(),
  difference: r.difference.toNumericString(),
  balanced: r.balanced,
  unreconciled_count: r.unreconciledCount,
  reconciliation_id: r.reconciliationId,
});

function actorOf(req: Request): string {
  const id = principalOf(req)?.userId ?? tokenPrincipalOf(req)?.userId;
  return id ?? bad('a user is required');
}

/** A counter line from the request: account_id, amount as a decimal string, optional memo/tax. */
function counterLine(raw: unknown, i: number): CounterLine {
  const o = obj(raw);
  const n = `lines[${String(i)}]`;
  if (typeof o['amount'] !== 'string') bad(`${n}.amount must be a decimal string`);
  const memo = optStr(o['memo'], `${n}.memo`, 200);
  const taxCodeId = optStr(o['tax_code_id'], `${n}.tax_code_id`, 100);
  const taxAmount = optStr(o['tax_amount'], `${n}.tax_amount`, 40);
  return {
    account: { id: uuid(o['account_id'], `${n}.account_id`) },
    amount: o['amount'] as string,
    ...(memo === undefined ? {} : { memo }),
    ...(taxCodeId === undefined ? {} : { taxCodeId }),
    ...(taxAmount === undefined ? {} : { taxAmount }),
  };
}

/** The body of a transaction from a line (create and preview): company and module input. */
function transactionInput(
  idParam: string,
  body: unknown,
  actor: string,
): { company: string; input: PreviewTransactionInput } {
  const b = obj(body);
  const company = uuid(b['company_id'], 'company_id');
  const id = uuid(idParam, 'id');
  if (b['lines'] !== undefined && !Array.isArray(b['lines'])) bad('lines must be a list');
  const lines = Array.isArray(b['lines'])
    ? (b['lines'] as unknown[]).map((l, i) => counterLine(l, i))
    : undefined;
  const fromSuggestionId =
    b['from_suggestion_id'] === undefined
      ? undefined
      : uuid(b['from_suggestion_id'], 'from_suggestion_id');
  const entryDate = optStr(b['entry_date'], 'entry_date', 10);
  if (entryDate !== undefined && !DATE.test(entryDate)) bad('entry_date must be YYYY-MM-DD');
  const memo = optStr(b['memo'], 'memo', 500);
  return {
    company,
    input: {
      statementLineId: id,
      createdBy: actor,
      ...(lines === undefined ? {} : { lines }),
      ...(fromSuggestionId === undefined ? {} : { fromSuggestionId }),
      ...(entryDate === undefined ? {} : { entryDate }),
      ...(memo === undefined ? {} : { memo }),
    },
  };
}

const RECEIPT_METHODS = ['eft', 'cheque', 'cash', 'card'] as const;

@Controller('bank-rec')
export class BankRecController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    @Inject(POSTING_OUTBOX) private readonly outbox: PostingOutbox | null,
  ) {}

  /** The row exists in this tenant (RLS) and belongs to the company, else 404. */
  private async owned(
    table: 'app.bank_account' | 'app.bank_statement' | 'app.bank_statement_line',
    id: string,
    companyId: string,
    what: string,
  ): Promise<void> {
    const row = await this.tx
      .get()
      .selectFrom(table)
      .select('id')
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!row) notFound(what);
  }

  @Get('accounts')
  @RequirePermission('bank.read')
  async accounts(@Query('company_id') companyId: unknown) {
    const list = await listCompanyBankAccounts(this.tx.get(), uuid(companyId, 'company_id'));
    return {
      accounts: list.map((a) => ({
        id: a.id,
        name: a.name,
        bsb: a.bsb,
        account_name: a.accountName,
        account_number: a.accountNumber,
        currency: a.currency,
        status: a.status,
        // T-0500 (bank review F4): the match and reconcile screens say when it is unconfirmed.
        statement_timezone: a.statementTimezone,
        statement_timezone_confirmed: a.statementTimezoneConfirmed,
        statement_timezone_suggestion: suggestedStatementTimezone(a.bsb),
      })),
    };
  }

  @Get('accounts/:id/statements')
  @RequirePermission('bank.read')
  async statements(@Param('id') idParam: string, @Query('company_id') companyId: unknown) {
    const company = uuid(companyId, 'company_id');
    const id = uuid(idParam, 'id');
    await this.owned('app.bank_account', id, company, 'bank account');
    const { rows } = await sql<Record<string, unknown>>`
      SELECT s.id::text, s.file_name, s.format,
             to_char(s.period_start, 'YYYY-MM-DD') AS period_start,
             to_char(s.period_end, 'YYYY-MM-DD') AS period_end,
             s.opening_balance::text AS opening_balance, s.closing_balance::text AS closing_balance,
             s.lines_total, s.imported_at,
             (SELECT count(*)::int FROM app.bank_statement_line l
               WHERE l.tenant_id = s.tenant_id AND l.statement_id = s.id AND l.status = 'unmatched') AS lines_unmatched,
             (SELECT r.id::text FROM app.bank_reconciliation r
               WHERE r.tenant_id = s.tenant_id AND r.statement_id = s.id AND r.status = 'completed') AS reconciliation_id
        FROM app.bank_statement s
       WHERE s.bank_account_id = ${id} AND s.status = 'imported'
       ORDER BY s.imported_at DESC, s.id DESC`.execute(this.tx.get());
    return {
      statements: rows.map((r) => ({
        ...r,
        imported_at: (r['imported_at'] as Date).toISOString(),
      })),
    };
  }

  @Post('accounts/:id/statements')
  @HttpCode(201)
  @RequirePermission('bank.statement.import')
  async import(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') idParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = obj(body);
    const company = uuid(b['company_id'], 'company_id');
    const id = uuid(idParam, 'id');
    const raw = b['content_base64'];
    if (typeof raw !== 'string' || !BASE64.test(raw))
      bad('content_base64 must be the file in base64');
    const fileName = optStr(b['file_name'], 'file_name', 255);
    const format = b['format'];
    if (format !== undefined && !(FORMATS as readonly unknown[]).includes(format)) {
      bad(`format must be one of ${FORMATS.join(', ')}`);
    }
    const actor = actorOf(req);
    await this.owned('app.bank_account', id, company, 'bank account');
    const r = await importStatement(this.tx.get(), {
      bankAccountId: id,
      content: Buffer.from(raw as string, 'base64'),
      importedBy: actor,
      ...(fileName === undefined ? {} : { fileName }),
      ...(format === undefined ? {} : { format: format as StatementFormat }),
    }).catch(refusal);
    const view = {
      outcome: r.outcome,
      statement_id: r.statementId,
      lines_in_file: r.linesInFile,
      lines_created: r.linesCreated,
      lines_duplicate: r.linesDuplicate,
      message: r.message,
      replayed: r.outcome === 'duplicate_file',
    };
    if (view.replayed) res.status(200);
    else
      this.audit.describe({ entityType: 'bank_statement', entityId: r.statementId, after: view });
    return view;
  }

  @Post('accounts/:id/matching-runs')
  @HttpCode(200)
  @RequirePermission('bank.reconcile')
  async match(
    @Req() req: Request,
    @Param('id') idParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const company = uuid(obj(body)['company_id'], 'company_id');
    const id = uuid(idParam, 'id');
    const actor = actorOf(req);
    await this.owned('app.bank_account', id, company, 'bank account');
    const r = await runMatching(this.tx.get(), { bankAccountId: id, runBy: actor }).catch(refusal);
    const view = {
      lines_considered: r.linesConsidered,
      auto_matched: r.autoMatched,
      suggested: r.suggested,
    };
    this.audit.describe({ entityType: 'bank_matching_run', entityId: id, after: view });
    return view;
  }

  @Get('accounts/:id/lines')
  @RequirePermission('bank.read')
  async lines(
    @Param('id') idParam: string,
    @Query('company_id') companyId: unknown,
    @Query('statement_id') statementParam: unknown,
  ) {
    const company = uuid(companyId, 'company_id');
    const id = uuid(idParam, 'id');
    const statement = statementParam === undefined ? null : uuid(statementParam, 'statement_id');
    await this.owned('app.bank_account', id, company, 'bank account');
    const trx = this.tx.get();
    const lines = await sql<{
      id: string;
      statement_id: string;
      line_no: number;
      posted_on: string;
      amount: string;
      description: string;
      reference: string | null;
      status: string;
    }>`
      SELECT l.id::text, l.statement_id::text, l.line_no, to_char(l.posted_on, 'YYYY-MM-DD') AS posted_on,
             l.amount::text, l.description, l.reference, l.status
        FROM app.bank_statement_line l
        JOIN app.bank_statement s ON s.tenant_id = l.tenant_id AND s.id = l.statement_id
       WHERE l.bank_account_id = ${id} AND s.status = 'imported'
         ${statement === null ? sql`` : sql`AND l.statement_id = ${statement}`}
       ORDER BY l.posted_on, s.imported_at, l.line_no`.execute(trx);
    const matches = await sql<{
      id: string;
      statement_line_id: string;
      journal_entry_id: string;
      entry_no: string | null;
      method: string;
      source_kind: string;
    }>`
      SELECT m.id::text, m.statement_line_id::text, m.journal_entry_id::text, e.entry_no, m.method,
             m.source_kind
        FROM app.bank_match m
        JOIN app.journal_entry e ON e.tenant_id = m.tenant_id AND e.id = m.journal_entry_id
       WHERE m.bank_account_id = ${id} AND m.status = 'matched'`.execute(trx);
    const suggestions = await sql<{
      id: string;
      statement_line_id: string;
      kind: string;
      source_kind: string | null;
      journal_entry_id: string | null;
      entry_no: string | null;
      rule_id: string | null;
      rule_name: string | null;
      account_id: string | null;
      account_code: string | null;
      account_name: string | null;
      basis: 'reference' | 'amount' | null;
    }>`
      SELECT s.id::text, s.statement_line_id::text, s.kind, s.source_kind,
             s.journal_entry_id::text, e.entry_no, s.rule_id::text, r.name AS rule_name,
             s.account_id::text, a.code AS account_code, a.name AS account_name, s.basis
        FROM app.bank_line_suggestion s
        LEFT JOIN app.journal_entry e ON e.tenant_id = s.tenant_id AND e.id = s.journal_entry_id
        LEFT JOIN app.bank_match_rule r ON r.tenant_id = s.tenant_id AND r.id = s.rule_id
        LEFT JOIN app.account a ON a.tenant_id = s.tenant_id AND a.id = s.account_id
       WHERE s.bank_account_id = ${id} AND s.status = 'open'
       ORDER BY s.created_at, s.id`.execute(trx);
    const matchOf = new Map(matches.rows.map((m) => [m.statement_line_id, m]));
    return {
      lines: lines.rows.map((l) => {
        const m = matchOf.get(l.id);
        return {
          ...l,
          match: m
            ? {
                id: m.id,
                journal_entry_id: m.journal_entry_id,
                entry_no: m.entry_no,
                method: m.method,
                source_kind: m.source_kind,
              }
            : null,
          suggestions: suggestions.rows
            .filter((s) => s.statement_line_id === l.id)
            .map(({ statement_line_id: _line, ...s }) => s),
        };
      }),
    };
  }

  @Post('lines/:id/transaction')
  @HttpCode(201)
  @RequirePermission('bank.reconcile')
  async createTransaction(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') idParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const { company, input } = transactionInput(idParam, body, actorOf(req));
    await this.owned('app.bank_statement_line', input.statementLineId, company, 'statement line');
    if (!this.outbox) throw new ServiceUnavailableException({ error: 'queue_not_configured' });
    const trx = this.tx.get();
    const { settings } = await loadSodSettings(trx);
    const r = await createTransactionFromLine(trx, {
      ...input,
      settings,
      outbox: this.outbox,
    }).catch(refusal);
    const view = {
      match_id: r.matchId,
      manual_journal_id: r.manualJournalId,
      entry_id: r.entryId,
      entry_no: r.entryNo,
      replayed: r.replayed,
    };
    if (r.replayed) res.status(200);
    else this.audit.describe({ entityType: 'bank_transaction', entityId: r.matchId, after: view });
    return view;
  }

  /**
   * A customer payment on a money-in statement line (T-0537 AC-2, RQ-0274, DL-1856), one step,
   * one transaction: a receipt is recorded (dated on the line, for its amount, deposited to its
   * bank account, allocated as asked; the posting outbox raises ledger.entry.posted, so payment
   * links are checked as for an API receipt, T-0501) and matched to the line (method `created`).
   * Needs bank.reconcile AND ar.receipt.record. A repeat of the Idempotency-Key with the same
   * details replays (200); with other details it is refused (IDEMPOTENCY_CONFLICT, DL-1872).
   * Matching a receipt recorded earlier is `POST lines/:id/match-receipt` (review 1 M4).
   */
  @Post('lines/:id/receipt')
  @HttpCode(201)
  @RequirePermission('bank.reconcile', 'ar.receipt.record')
  async recordLineReceipt(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') idParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = obj(body);
    const company = uuid(b['company_id'], 'company_id');
    const lineId = uuid(idParam, 'id');
    if (b['receipt_id'] !== undefined)
      bad('to match a receipt recorded earlier, use POST /bank-rec/lines/:id/match-receipt');
    await this.owned('app.bank_statement_line', lineId, company, 'statement line');
    const by = actorOf(req);
    const trx = this.tx.get();
    const facts = await lineReceiptFacts(trx, lineId).catch(refusal);
    const given: unknown = b['method'] ?? 'eft';
    const method =
      RECEIPT_METHODS.find((m) => m === given) ??
      bad('method must be one of eft, cheque, cash, card');
    const reference = plainText(b['reference'], 'reference', 100);
    const allocations = (
      Array.isArray(b['allocations']) ? (b['allocations'] as unknown[]) : []
    ).map((a, i) => {
      const o = obj(a);
      const at = `allocations[${String(i)}]`;
      if (typeof o['amount'] !== 'string') bad(`${at}.amount must be a decimal string`);
      if (o['invoice_id'] !== undefined && o['opening_item_id'] !== undefined)
        bad(`${at} names invoice_id or opening_item_id, not both`);
      return o['opening_item_id'] !== undefined
        ? {
            openingItemId: uuid(o['opening_item_id'], `${at}.opening_item_id`),
            amount: o['amount'] as string,
          }
        : {
            invoiceId: uuid(o['invoice_id'], `${at}.invoice_id`),
            amount: o['amount'] as string,
          };
    });
    const partyId = uuid(b['party_id'], 'party_id');
    const r = await recordReceipt(
      trx,
      {
        companyId: company,
        partyId,
        receiptDate: facts.postedOn,
        amount: facts.amount,
        method,
        depositTo: { accountId: facts.glAccountId },
        ...(reference === undefined ? {} : { reference }),
        idempotencyKey: key ?? '',
        createdBy: by,
        allocations,
      },
      { strictReplay: true, ...(this.outbox ? { outbox: this.outbox } : {}) },
    ).catch(refusal);
    const m = await matchLineToReceipt(trx, {
      statementLineId: lineId,
      receiptId: r.receiptId,
      method: 'created',
      by,
    }).catch(refusal);
    const view = {
      match_id: m.matchId,
      receipt_id: r.receiptId,
      entry_id: m.journalEntryId,
      replayed: m.replayed && r.replayed,
      // Review 1 m8, security I4: the part not allocated, so the page can say so.
      unallocated: r.unallocated,
    };
    if (view.replayed) res.status(200);
    else
      // Security review 1 L2 (DL-1872): the row says what was recorded.
      this.audit.describe({
        entityType: 'bank_match',
        entityId: m.matchId,
        after: {
          ...view,
          method: 'created',
          receipt_no: r.receiptNo,
          party_id: partyId,
          amount: r.amount,
          receipt_date: facts.postedOn,
          allocations: allocations.map((a) =>
            'openingItemId' in a
              ? { opening_item_id: a.openingItemId, amount: a.amount }
              : { invoice_id: a.invoiceId, amount: a.amount },
          ),
        },
      });
    return view;
  }

  /**
   * Match a money-in line to a customer receipt recorded earlier (T-0537 review 1 M4, DL-1872):
   * records no money, so it needs bank.reconcile only. A repeat for the same receipt replays.
   */
  @Post('lines/:id/match-receipt')
  @HttpCode(201)
  @RequirePermission('bank.reconcile')
  async matchLineReceipt(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') idParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = obj(body);
    const company = uuid(b['company_id'], 'company_id');
    const lineId = uuid(idParam, 'id');
    const receiptId = uuid(b['receipt_id'], 'receipt_id');
    await this.owned('app.bank_statement_line', lineId, company, 'statement line');
    const m = await matchLineToReceipt(this.tx.get(), {
      statementLineId: lineId,
      receiptId,
      method: 'manual',
      by: actorOf(req),
    }).catch(refusal);
    const view = {
      match_id: m.matchId,
      receipt_id: receiptId,
      entry_id: m.journalEntryId,
      replayed: m.replayed,
    };
    if (view.replayed) res.status(200);
    else
      this.audit.describe({
        entityType: 'bank_match',
        entityId: m.matchId,
        after: { ...view, method: 'manual' },
      });
    return view;
  }

  /**
   * Receipts recorded earlier that may be this money-in line (T-0537 review 1 M2, DL-1872):
   * unmatched, into its bank account, for its amount, within 14 days, whoever the customer.
   */
  @Get('lines/:id/receipts')
  @RequirePermission('bank.reconcile')
  async lineReceipts(@Param('id') idParam: string, @Query('company_id') companyId: unknown) {
    const company = uuid(companyId, 'company_id');
    const lineId = uuid(idParam, 'id');
    await this.owned('app.bank_statement_line', lineId, company, 'statement line');
    const rows = await receiptsForLine(this.tx.get(), lineId).catch(refusal);
    return {
      receipts: rows.map((r) => ({
        id: r.receiptId,
        receipt_no: r.receiptNo,
        receipt_date: r.receiptDate,
        party_name: r.partyName,
        amount: r.amount,
        reference: r.reference,
      })),
    };
  }

  /**
   * "Show me the journal" before posting (T-0150, P4): the posting engine's preview of the
   * journal `POST lines/:id/transaction` would post for the same body. Writes nothing, so no
   * Idempotency-Key and no audit description (as the opening-balance preview, DL-0314).
   */
  @Post('lines/:id/transaction/preview')
  @HttpCode(200)
  @RequirePermission('bank.reconcile')
  async previewTransaction(
    @Req() req: Request,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ) {
    const { company, input } = transactionInput(idParam, body, actorOf(req));
    await this.owned('app.bank_statement_line', input.statementLineId, company, 'statement line');
    const p = await previewTransactionFromLine(this.tx.get(), input).catch(refusal);
    return {
      entry_date: p.entryDate,
      requested_date: p.requestedDate,
      redirected: p.redirected,
      needs_override: p.needsOverride,
      base_currency: p.baseCurrency,
      total: p.total,
      lines: p.lines.map((l) => ({
        line_no: l.lineNo,
        account_id: l.accountId,
        account_code: l.accountCode,
        account_name: l.accountName,
        account_type: l.accountType,
        debit: l.debit,
        credit: l.credit,
        memo: l.memo,
      })),
    };
  }

  @Post('lines/:id/unmatch')
  @HttpCode(200)
  @RequirePermission('bank.reconcile')
  async unmatch(
    @Req() req: Request,
    @Param('id') idParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const company = uuid(obj(body)['company_id'], 'company_id');
    const id = uuid(idParam, 'id');
    const actor = actorOf(req);
    await this.owned('app.bank_statement_line', id, company, 'statement line');
    const trx = this.tx.get();
    try {
      const r = await unmatchLine(trx, { statementLineId: id, by: actor });
      const view = { statement_line_id: id, match_id: r.matchId, replayed: false };
      this.audit.describe({ entityType: 'bank_match', entityId: r.matchId, after: view });
      return view;
    } catch (e) {
      if (e instanceof BankMatchError && e.code === 'NOT_MATCHED') {
        const last = await sql<{ id: string; unmatched_by: string | null }>`
          SELECT id::text, unmatched_by::text FROM app.bank_match
           WHERE statement_line_id = ${id} AND status = 'unmatched'
           ORDER BY unmatched_at DESC, id DESC LIMIT 1`.execute(trx);
        const m = last.rows[0];
        if (m && m.unmatched_by === actor) {
          return { statement_line_id: id, match_id: m.id, replayed: true };
        }
        throw new ConflictException({ error: e.code, message: e.message });
      }
      return refusal(e);
    }
  }

  /**
   * Accept a candidate suggestion (T-0160): the line is matched to the suggested receipt or
   * payment, or to a Stripe payout's entry (T-0403, either suggestion table), nothing is posted. The replay record is the accepted suggestion and its active
   * match: the same user gets 200 with the same match, anyone else 422 SUGGESTION_CLOSED.
   */
  @Post('lines/:id/suggestions/:suggestionId/accept')
  @HttpCode(200)
  @RequirePermission('bank.reconcile')
  async acceptSuggestion(
    @Req() req: Request,
    @Param('id') idParam: string,
    @Param('suggestionId') suggestionParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const company = uuid(obj(body)['company_id'], 'company_id');
    const id = uuid(idParam, 'id');
    const suggestionId = uuid(suggestionParam, 'suggestionId');
    const actor = actorOf(req);
    await this.owned('app.bank_statement_line', id, company, 'statement line');
    const trx = this.tx.get();
    const view = (
      r: { matchId: string; journalEntryId: string; sourceKind: string; sourceId: string },
      replayed: boolean,
    ) => ({
      statement_line_id: id,
      suggestion_id: suggestionId,
      match_id: r.matchId,
      journal_entry_id: r.journalEntryId,
      source_kind: r.sourceKind,
      source_id: r.sourceId,
      replayed,
    });
    try {
      const r = await acceptSuggestion(trx, { statementLineId: id, suggestionId, by: actor });
      const done = view(r, false);
      this.audit.describe({ entityType: 'bank_suggestion', entityId: suggestionId, after: done });
      return done;
    } catch (e) {
      if (e instanceof BankMatchError && e.code === 'SUGGESTION_CLOSED') {
        const kept = await sql<{
          match_id: string;
          journal_entry_id: string;
          source_kind: string;
          source_id: string;
        }>`
          SELECT m.id::text AS match_id, m.journal_entry_id::text, m.source_kind, m.source_id::text
            FROM app.bank_line_suggestion s
            JOIN app.bank_match m ON m.tenant_id = s.tenant_id AND m.statement_line_id = s.statement_line_id
                                 AND m.journal_entry_id = s.journal_entry_id
           WHERE s.id = ${suggestionId} AND s.statement_line_id = ${id} AND s.status = 'accepted'
             AND s.decided_by = ${actor} AND m.status = 'matched' AND m.method = 'suggestion'
             AND m.matched_by = ${actor}`.execute(trx);
        const m = kept.rows[0];
        if (m) {
          return view(
            {
              matchId: m.match_id,
              journalEntryId: m.journal_entry_id,
              sourceKind: m.source_kind,
              sourceId: m.source_id,
            },
            true,
          );
        }
      }
      return refusal(e);
    }
  }

  /**
   * Reconcile a failed Stripe payout's pair (T-0447, RQ-0251 Q3): nothing is posted. The module
   * checks no permission, so this route needs bank.reconcile and a fresh step-up (review L2).
   */
  @Post('accounts/:id/failed-payouts/:payoutId/reconcile')
  @HttpCode(201)
  @RequirePermission('bank.reconcile')
  @RequireStepUp(STEP_UP_SECONDS)
  async reconcileFailedPayout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') idParam: string,
    @Param('payoutId') payoutParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const company = uuid(obj(body)['company_id'], 'company_id');
    const id = uuid(idParam, 'id');
    const stripePayoutId = payoutId(payoutParam);
    const actor = actorOf(req);
    await this.owned('app.bank_account', id, company, 'bank account');
    const r = await reconcileFailedPayoutPair(this.tx.get(), {
      bankAccountId: id,
      stripePayoutId,
      by: actor,
    }).catch(refusal);
    const view = {
      offset_id: r.offsetId,
      stripe_payout_id: stripePayoutId,
      payout_entry_id: r.payoutEntryId,
      failure_entry_id: r.failureEntryId,
      replayed: r.replayed,
    };
    if (r.replayed) res.status(200);
    else this.audit.describe({ entityType: 'bank_book_offset', entityId: r.offsetId, after: view });
    return view;
  }

  /**
   * Undo a reconciled failed-payout pair (T-0446): the offset is kept as unmatched and both
   * entries are outstanding again. bank.reconcile and a fresh step-up, as the pairing.
   */
  @Post('accounts/:id/failed-payouts/:payoutId/undo')
  @HttpCode(200)
  @RequirePermission('bank.reconcile')
  @RequireStepUp(STEP_UP_SECONDS)
  async undoFailedPayout(
    @Req() req: Request,
    @Param('id') idParam: string,
    @Param('payoutId') payoutParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const company = uuid(obj(body)['company_id'], 'company_id');
    const id = uuid(idParam, 'id');
    const stripePayoutId = payoutId(payoutParam);
    const actor = actorOf(req);
    await this.owned('app.bank_account', id, company, 'bank account');
    const trx = this.tx.get();
    try {
      const r = await undoFailedPayoutPair(trx, { bankAccountId: id, stripePayoutId, by: actor });
      const view = {
        offset_id: r.offsetId,
        stripe_payout_id: stripePayoutId,
        payout_entry_id: r.payoutEntryId,
        failure_entry_id: r.failureEntryId,
        replayed: false,
      };
      this.audit.describe({ entityType: 'bank_book_offset', entityId: r.offsetId, after: view });
      return view;
    } catch (e) {
      if (e instanceof BankMatchError && e.code === 'NOT_MATCHED') {
        // The replay record: this payout's latest undone pair on this account, undone by the caller.
        const last = await sql<{
          id: string;
          unmatched_by: string | null;
          debit: string;
          credit: string;
        }>`
          SELECT o.id::text, o.unmatched_by::text, o.debit_entry_id::text AS debit,
                 o.credit_entry_id::text AS credit
            FROM app.bank_book_offset o
            JOIN app.stripe_payout_failure x ON x.tenant_id = o.tenant_id AND x.id = o.source_id
           WHERE o.bank_account_id = ${id} AND o.source_kind = 'stripe_payout_failure'
             AND x.stripe_payout_id = ${stripePayoutId}
             AND NOT EXISTS (SELECT 1 FROM app.bank_book_offset a
                              WHERE a.tenant_id = o.tenant_id AND a.source_id = o.source_id
                                AND a.bank_account_id = o.bank_account_id AND a.status = 'matched')
             AND o.status = 'unmatched'
           ORDER BY o.unmatched_at DESC, o.id DESC LIMIT 1`.execute(trx);
        const o = last.rows[0];
        if (o && o.unmatched_by === actor) {
          return {
            offset_id: o.id,
            stripe_payout_id: stripePayoutId,
            payout_entry_id: o.debit,
            failure_entry_id: o.credit,
            replayed: true,
          };
        }
        throw new ConflictException({ error: e.code, message: e.message });
      }
      return refusal(e);
    }
  }

  @Get('statements/:id/report')
  @RequirePermission('bank.read')
  async report(
    @Param('id') idParam: string,
    @Query('company_id') companyId: unknown,
    @Query('closing_balance') closing: unknown,
  ) {
    const company = uuid(companyId, 'company_id');
    const id = uuid(idParam, 'id');
    const closingBalance = optStr(closing, 'closing_balance', 40);
    await this.owned('app.bank_statement', id, company, 'statement');
    const r = await reconciliationReport(this.tx.get(), {
      statementId: id,
      ...(closingBalance === undefined ? {} : { closingBalance }),
    }).catch(refusal);
    return reportView(r);
  }

  @Post('statements/:id/reconciliation')
  @HttpCode(201)
  @RequirePermission('bank.reconcile')
  async complete(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') idParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = obj(body);
    const company = uuid(b['company_id'], 'company_id');
    const id = uuid(idParam, 'id');
    const closingBalance = optStr(b['closing_balance'], 'closing_balance', 40);
    const actor = actorOf(req);
    await this.owned('app.bank_statement', id, company, 'statement');
    const trx = this.tx.get();
    const input = { statementId: id, ...(closingBalance === undefined ? {} : { closingBalance }) };
    try {
      const r = await completeReconciliation(trx, { ...input, completedBy: actor });
      const view = { reconciliation_id: r.reconciliationId, report: reportView(r.report) };
      this.audit.describe({
        entityType: 'bank_reconciliation',
        entityId: r.reconciliationId,
        after: { reconciliation_id: r.reconciliationId, statement_id: id },
      });
      return { ...view, replayed: false };
    } catch (e) {
      if (e instanceof BankReconciliationError && e.code === 'ALREADY_RECONCILED') {
        const done = await sql<{ id: string; completed_by: string | null }>`
          SELECT id::text, completed_by::text FROM app.bank_reconciliation
           WHERE statement_id = ${id} AND status = 'completed'`.execute(trx);
        const row = done.rows[0];
        if (row && row.completed_by === actor) {
          const report = await reconciliationReport(trx, input).catch(refusal);
          res.status(200);
          return { reconciliation_id: row.id, report: reportView(report), replayed: true };
        }
        throw new ConflictException({ error: e.code, message: e.message });
      }
      return refusal(e);
    }
  }
}
