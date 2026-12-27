/**
 * Bank reconciliation over HTTP (T-0149, UC-08) against a real PostgreSQL as lf_app, two tenants.
 * - Read routes need bank.read: masked bank accounts, statements, lines with match and
 *   suggestions, the reconciliation report (money as decimal strings).
 * - SS-UC08-02 over HTTP: importing the Harbour CSV stores 10 lines; the same file again is
 *   `duplicate_file` (200), never duplicate lines.
 * - SS-UC08-05 over HTTP: after a matching run the fee line carries the rule suggestion; accepting
 *   it posts a manual journal through the posting engine and matches the line; a replay returns
 *   the same entry.
 * - SS-UC08-06 over HTTP: the report ties; completing it locks the covered lines against
 *   unmatching.
 * - Every POST needs an Idempotency-Key and is audited; another tenant's rows are 404.
 * - T-0160 over HTTP: a December statement line with two receipts of the same amount and
 *   reference gets two candidate suggestions; accepting one matches the line (method
 *   `suggestion`, nothing posted), a replay by the same user is 200, a closed one is 422.
 *
 * Book: no opening balance, so the statement's closing balance as the books see it is the net of
 * its 10 lines, 8,394.43. The 10,000.00 deposit is above the default journal approval threshold
 * (5,000.00), so creating it from the line is refused (APPROVAL_REQUIRED) and it stays unreconciled.
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { recordReceipt } from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  createCompanyBankAccount,
  createMatchRule,
  importStatement,
  validateCsvMapping,
} from '@ledgerforce/bank';
import { withTenant } from '@ledgerforce/db';
import { auServicesSmb, loadChartTemplate } from '@ledgerforce/gl';
import { generateFiscalYear } from '@ledgerforce/ledger';
import { processStripePayout, setStripeSettings } from '@ledgerforce/connector-stripe';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { ledgerOutbox } from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const FIXTURES = resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '..',
  'packages/modules/bank/fixtures',
);
const fixture = (name: string): Buffer => readFileSync(resolve(FIXTURES, name));
const CSV = fixture('harbour-2026-11.csv');
const MAPPING = validateCsvMapping(
  JSON.parse(fixture('harbour-csv-mapping.json').toString('utf8')),
);
const OTHER_TENANT = '01900000-0000-7000-8000-000000014902';
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);

let f: LedgerFixture;
let api: Api;
let outboxHarness: OutboxHarness;
let bankAccountId = '';
let foreign = { bankAccountId: '', statementId: '', lineId: '' };
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[]; name: string }> = {
  accountant: { id: randomUUID(), roles: ['accountant'], name: 'Ada Count' },
  accountant2: { id: randomUUID(), roles: ['accountant'], name: 'Bea Count' },
  clerk: { id: randomUUID(), roles: ['ar_clerk'], name: 'Cal Clerk' },
  auditor: { id: randomUUID(), roles: ['auditor'], name: 'Dee Audit' },
};
let keyNo = 0;
const nextKey = () => `bank-rec-${String((keyNo += 1))}`;

interface Opts {
  body?: unknown;
  key?: string | null;
}
function call(method: string, path: string, who: string, o: Opts = {}) {
  const c = cookies.get(who);
  const key = o.key === undefined ? (method === 'POST' ? nextKey() : null) : o.key;
  return fetch(`${api.url}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(c ? { cookie: `lf_session=${c}`, 'sec-fetch-site': 'same-origin' } : {}),
      ...(key ? { 'idempotency-key': key } : {}),
    },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  });
}
const json = async <T = Record<string, unknown>>(r: Response): Promise<T> => (await r.json()) as T;
const acct = (code: string) => {
  const id = f.acct[code];
  if (!id) throw new Error(`no account ${code}`);
  return id;
};
const importBody = (content: Buffer, fileName = 'harbour-2026-11.csv') => ({
  company_id: f.companyId,
  file_name: fileName,
  content_base64: content.toString('base64'),
});

interface LineView {
  id: string;
  statement_id: string;
  line_no: number;
  posted_on: string;
  amount: string;
  description: string;
  reference: string | null;
  status: string;
  match: { id: string; journal_entry_id: string; entry_no: string | null; method: string } | null;
  suggestions: {
    id: string;
    kind: string;
    account_id: string | null;
    account_code: string | null;
    account_name: string | null;
    rule_name: string | null;
    source_kind?: string | null;
    journal_entry_id?: string | null;
    basis?: string | null;
  }[];
}
async function lines(statementId?: string): Promise<LineView[]> {
  const q = statementId ? `&statement_id=${statementId}` : '';
  const r = await call(
    'GET',
    `/bank-rec/accounts/${bankAccountId}/lines?company_id=${f.companyId}${q}`,
    'accountant',
  );
  expect(r.status).toBe(200);
  return (await json<{ lines: LineView[] }>(r)).lines;
}
const lineBy = async (description: string, n = 0) => {
  const l = (await lines()).filter((x) => x.description === description)[n];
  if (!l) throw new Error(`no line ${description}`);
  return l;
};
const audits = async (entityType: string) =>
  (
    await f.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM audit.audit_log WHERE tenant_id = $1 AND entity_type = $2',
      [f.tenantId, entityType],
    )
  ).rows[0]?.n;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000014901');
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@bank-rec.test`, p.name],
    );
    for (const role of p.roles) {
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, p.id, role],
      );
    }
  }
  await f.inTenant(async (trx) => {
    await trx
      .insertInto('app.number_series')
      .values({ company_id: f.companyId, code: 'je_manual_journal', prefix: 'MJ-' })
      .execute();
    bankAccountId = await createCompanyBankAccount(trx, kms, f.companyId, {
      name: 'Operating',
      bsb: '062000',
      accountNumber: '12345678',
      accountName: 'Harbour & Co Pty Ltd',
      currency: 'AUD',
      glAccountId: acct('1010'),
      csvMapping: MAPPING,
    });
    await createMatchRule(trx, {
      companyId: f.companyId,
      bankAccountId,
      name: 'Bank fees',
      priority: 10,
      definition: {
        match: 'all',
        conditions: [{ field: 'description', op: 'equals', value: 'Account fee' }],
        direction: 'out',
      },
      accountId: acct('6110'),
    });
  });
  // Another tenant in the same database, with its own bank account and imported statement.
  foreign = await withTenant(f.db, OTHER_TENANT, async (trx) => {
    await trx
      .insertInto('app.tenant')
      .values({ id: OTHER_TENANT, name: 'Other Pty Ltd' })
      .execute();
    const c = await trx
      .insertInto('app.company')
      .values({ name: 'Other Pty Ltd', base_currency: 'AUD' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const chart = await loadChartTemplate(trx, c.id, auServicesSmb);
    await generateFiscalYear(trx, { companyId: c.id, convention: 'AU', startYear: 2026 });
    const gl = new Map(chart.accounts).get('1010') ?? '';
    const id = await createCompanyBankAccount(trx, kms, c.id, {
      name: 'Other operating',
      bsb: '062000',
      accountNumber: '87654678',
      accountName: 'Other Pty Ltd',
      currency: 'AUD',
      glAccountId: gl,
      csvMapping: MAPPING,
    });
    const imp = await importStatement(trx, { bankAccountId: id, content: CSV });
    const line = await trx
      .selectFrom('app.bank_statement_line')
      .select('id')
      .where('statement_id', '=', imp.statementId)
      .executeTakeFirstOrThrow();
    return { bankAccountId: id, statementId: imp.statementId, lineId: line.id };
  });
  outboxHarness = await createOutboxHarness(f.tdb);
  api = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sessions: {},
    postingOutbox: ledgerOutbox(await outboxHarness.startRuntime()),
  });
  if (!api.sessions) throw new Error('sessions not configured');
  for (const [who, p] of Object.entries(people)) {
    cookies.set(
      who,
      await api.sessions.create(f.tenantId, {
        userId: p.id,
        amr: ['pwd', 'otp'],
        acr: null,
        authTime: new Date(Date.now() - 30 * 60 * 1000),
      }),
    );
  }
}, 180_000);

afterAll(async () => {
  await (outboxHarness as OutboxHarness | undefined)?.close();
  await (api as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

let statementId = '';

describe('T-0149: bank reconciliation over HTTP', () => {
  it('lists the bank accounts masked to the last 3 characters (bank.read); 403 without it', async () => {
    const r = await call('GET', `/bank-rec/accounts?company_id=${f.companyId}`, 'accountant');
    expect(r.status).toBe(200);
    const body = await json<{ accounts: Record<string, unknown>[] }>(r);
    expect(body.accounts).toEqual([
      {
        id: bankAccountId,
        name: 'Operating',
        bsb: '062-000',
        account_name: 'Harbour & Co Pty Ltd',
        account_number: '***678',
        currency: 'AUD',
        status: 'active',
        // T-0500 (bank review F4): the zone, so the match and reconcile screens can say when it
        // is unconfirmed and differs from the suggestion.
        statement_timezone: 'Australia/Sydney',
        statement_timezone_confirmed: false,
        statement_timezone_suggestion: expect.objectContaining({
          zone: 'Australia/Sydney',
        }) as unknown,
      },
    ]);
    expect(JSON.stringify(body)).not.toContain('12345678');
    expect(
      (await call('GET', `/bank-rec/accounts?company_id=${f.companyId}`, 'clerk')).status,
    ).toBe(403);
    expect((await call('GET', '/bank-rec/accounts?company_id=nope', 'accountant')).status).toBe(
      400,
    );
  });

  it('SS-UC08-02 imports the CSV (201, audited); the same file again is duplicate_file (200); refusals', async () => {
    const path = `/bank-rec/accounts/${bankAccountId}/statements`;
    expect(
      (await call('POST', path, 'accountant', { body: importBody(CSV), key: null })).status,
    ).toBe(400);
    expect((await call('POST', path, 'clerk', { body: importBody(CSV) })).status).toBe(403);
    expect((await call('POST', path, 'auditor', { body: importBody(CSV) })).status).toBe(403);
    const bad = await call('POST', path, 'accountant', {
      body: importBody(Buffer.from('not,a,statement\n1,2,3'), 'junk.csv'),
    });
    expect(bad.status).toBe(422);
    expect(await json(bad)).toMatchObject({ error: 'STATEMENT_REFUSED' });
    expect(
      (
        await call('POST', `/bank-rec/accounts/${foreign.bankAccountId}/statements`, 'accountant', {
          body: importBody(CSV),
        })
      ).status,
    ).toBe(404);

    const first = await call('POST', path, 'accountant', { body: importBody(CSV), key: 'imp-1' });
    expect(first.status).toBe(201);
    const done = await json(first);
    expect(done).toMatchObject({
      outcome: 'imported',
      lines_in_file: 10,
      lines_created: 10,
      lines_duplicate: 0,
      replayed: false,
    });
    statementId = String(done['statement_id']);
    const replay = await call('POST', path, 'accountant', { body: importBody(CSV), key: 'imp-1' });
    expect(replay.status).toBe(200);
    expect(await json(replay)).toMatchObject({
      outcome: 'duplicate_file',
      statement_id: statementId,
      lines_created: 0,
      replayed: true,
    });
    expect(await audits('bank_statement')).toBe(1);

    const list = await call(
      'GET',
      `/bank-rec/accounts/${bankAccountId}/statements?company_id=${f.companyId}`,
      'auditor',
    );
    expect(list.status).toBe(200);
    expect((await json<{ statements: unknown[] }>(list)).statements).toEqual([
      expect.objectContaining({
        id: statementId,
        file_name: 'harbour-2026-11.csv',
        format: 'csv',
        lines_total: 10,
        closing_balance: null,
        reconciliation_id: null,
      }),
    ]);
    expect(await lines(statementId)).toHaveLength(10);
  });

  it('runs matching (bank.reconcile, audited): the fee line gets the rule suggestion, nothing is applied', async () => {
    const path = `/bank-rec/accounts/${bankAccountId}/matching-runs`;
    expect(
      (await call('POST', path, 'auditor', { body: { company_id: f.companyId } })).status,
    ).toBe(403);
    expect(
      (await call('POST', path, 'accountant', { body: { company_id: f.companyId }, key: null }))
        .status,
    ).toBe(400);
    const r = await call('POST', path, 'accountant', { body: { company_id: f.companyId } });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ lines_considered: 10, auto_matched: 0, suggested: 1 });
    const again = await call('POST', path, 'accountant', { body: { company_id: f.companyId } });
    expect(await json(again)).toEqual({ lines_considered: 10, auto_matched: 0, suggested: 0 });
    expect(await audits('bank_matching_run')).toBe(2);

    const fee = await lineBy('Account fee');
    expect(fee).toMatchObject({
      posted_on: '2026-11-02',
      amount: '-10.0000',
      status: 'unmatched',
      match: null,
    });
    expect(fee.suggestions).toEqual([
      expect.objectContaining({
        kind: 'rule',
        account_id: acct('6110'),
        account_code: '6110',
        rule_name: 'Bank fees',
      }),
    ]);
    expect(
      (
        await call(
          'GET',
          `/bank-rec/accounts/${bankAccountId}/lines?company_id=${f.companyId}`,
          'clerk',
        )
      ).status,
    ).toBe(403);
  });

  it('T-0150 AC-2 previews the journal of a transaction from a line (200, decimal strings) and writes nothing', async () => {
    const fee = await lineBy('Account fee');
    const suggestion = fee.suggestions[0]?.id;
    const path = `/bank-rec/lines/${fee.id}/transaction/preview`;
    const body = { company_id: f.companyId, from_suggestion_id: suggestion };
    const written = async () =>
      (
        await f.admin.query<{ entries: number; journals: number; matches: number }>(
          `SELECT (SELECT count(*)::int FROM app.journal_entry WHERE tenant_id = $1) AS entries,
                  (SELECT count(*)::int FROM app.manual_journal WHERE tenant_id = $1) AS journals,
                  (SELECT count(*)::int FROM app.bank_match WHERE tenant_id = $1) AS matches`,
          [f.tenantId],
        )
      ).rows[0];
    const before = await written();

    expect((await call('POST', path, 'auditor', { body })).status).toBe(403);
    expect((await call('POST', path, 'clerk', { body })).status).toBe(403);
    expect(
      (
        await call('POST', `/bank-rec/lines/${foreign.lineId}/transaction/preview`, 'accountant', {
          body: { company_id: f.companyId, lines: [{ account_id: acct('6110'), amount: '10.00' }] },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call('POST', path, 'accountant', {
          body: { company_id: f.companyId, lines: [{ account_id: acct('6110'), amount: 10 }] },
        })
      ).status,
    ).toBe(400);

    // A preview writes nothing, so it needs no Idempotency-Key.
    const r = await call('POST', path, 'accountant', { body, key: null });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({
      entry_date: '2026-11-02',
      requested_date: '2026-11-02',
      redirected: false,
      needs_override: false,
      base_currency: 'AUD',
      total: '10.0000',
      lines: [
        {
          line_no: 1,
          account_id: acct('1010'),
          account_code: '1010',
          account_name: expect.any(String) as unknown,
          account_type: 'asset',
          debit: '0.0000',
          credit: '10.0000',
          memo: 'Account fee',
        },
        {
          line_no: 2,
          account_id: acct('6110'),
          account_code: '6110',
          account_name: expect.any(String) as unknown,
          account_type: 'expense',
          debit: '10.0000',
          credit: '0.0000',
          memo: null,
        },
      ],
    });

    const refused = await call('POST', path, 'accountant', {
      body: { company_id: f.companyId, lines: [{ account_id: acct('6110'), amount: '9.00' }] },
    });
    expect(refused.status).toBe(422);
    expect(await json(refused)).toMatchObject({ error: 'UNBALANCED' });

    expect(await written()).toEqual(before);
    expect((await lineBy('Account fee')).status).toBe('unmatched');
    expect(await audits('bank_transaction')).toBe(0);
  });

  it('SS-UC08-05 accepting the rule suggestion creates and posts the transaction (201) and matches the line; replay 200', async () => {
    const fee = await lineBy('Account fee');
    const suggestion = fee.suggestions[0]?.id;
    const path = `/bank-rec/lines/${fee.id}/transaction`;
    const body = { company_id: f.companyId, from_suggestion_id: suggestion };
    expect((await call('POST', path, 'auditor', { body })).status).toBe(403);
    expect((await call('POST', path, 'accountant', { body, key: null })).status).toBe(400);
    expect(
      (
        await call('POST', `/bank-rec/lines/${foreign.lineId}/transaction`, 'accountant', {
          body: { company_id: f.companyId, lines: [{ account_id: acct('6110'), amount: '10.00' }] },
        })
      ).status,
    ).toBe(404);

    const r = await call('POST', path, 'accountant', { body, key: 'fee-1' });
    expect(r.status).toBe(201);
    const created = await json(r);
    expect(created).toMatchObject({ replayed: false });
    expect(String(created['entry_no'])).toMatch(/^MJ-/);
    const replay = await call('POST', path, 'accountant', { body, key: 'fee-1' });
    expect(replay.status).toBe(200);
    expect(await json(replay)).toMatchObject({
      entry_id: created['entry_id'],
      match_id: created['match_id'],
      replayed: true,
    });
    const after = await lineBy('Account fee');
    expect(after.status).toBe('matched');
    expect(after.match).toMatchObject({
      journal_entry_id: created['entry_id'],
      entry_no: created['entry_no'],
      method: 'rule',
    });
    expect(after.suggestions).toEqual([]);
    expect(await audits('bank_transaction')).toBe(1);
  });

  it('creates the other lines from counter lines; above the approval threshold the answer is 422 APPROVAL_REQUIRED', async () => {
    for (const l of await lines()) {
      if (l.status !== 'unmatched') continue;
      const out = l.amount.startsWith('-');
      const r = await call('POST', `/bank-rec/lines/${l.id}/transaction`, 'accountant', {
        body: {
          company_id: f.companyId,
          lines: [
            { account_id: acct(out ? '6110' : '4900'), amount: out ? l.amount.slice(1) : l.amount },
          ],
        },
      });
      if (l.description === 'Deposit Harbour & Co Pty Ltd') {
        expect(r.status).toBe(422);
        expect(await json(r)).toMatchObject({ error: 'APPROVAL_REQUIRED' });
      } else {
        expect(r.status, l.description).toBe(201);
      }
    }
    const left = (await lines()).filter((l) => l.status === 'unmatched');
    expect(left.map((l) => l.description)).toEqual(['Deposit Harbour & Co Pty Ltd']);
    const bad = await call(
      'POST',
      `/bank-rec/lines/${left[0]?.id ?? ''}/transaction`,
      'accountant',
      {
        body: { company_id: f.companyId, lines: [{ account_id: acct('4900'), amount: 10 }] },
      },
    );
    expect(bad.status).toBe(400);
  });

  it('SS-UC08-06 the report ties with the deposit listed as unreconciled (decimal strings); 404 for another tenant', async () => {
    const r = await call(
      'GET',
      `/bank-rec/statements/${statementId}/report?company_id=${f.companyId}&closing_balance=8394.43`,
      'auditor',
    );
    expect(r.status).toBe(200);
    const report = await json(r);
    expect(report).toMatchObject({
      statement_id: statementId,
      bank_account_id: bankAccountId,
      currency: 'AUD',
      as_of: '2026-11-30',
      statement_closing_balance: '8394.4300',
      book_balance: '-1605.5700',
      unreconciled_lines_total: '10000.0000',
      unreconciled_book_total: '0.0000',
      adjusted_statement_balance: '-1605.5700',
      difference: '0.0000',
      balanced: true,
      unreconciled_count: 1,
      reconciliation_id: null,
    });
    expect(report['unreconciled_lines']).toEqual([
      expect.objectContaining({
        posted_on: '2026-11-30',
        description: 'Deposit Harbour & Co Pty Ltd',
        amount: '10000.0000',
        status: 'unmatched',
      }),
    ]);
    const none = await call(
      'GET',
      `/bank-rec/statements/${statementId}/report?company_id=${f.companyId}`,
      'accountant',
    );
    expect(none.status).toBe(422);
    expect(await json(none)).toMatchObject({ error: 'CLOSING_BALANCE_REQUIRED' });
    expect(
      (
        await call(
          'GET',
          `/bank-rec/statements/${foreign.statementId}/report?company_id=${f.companyId}&closing_balance=1.00`,
          'accountant',
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          'GET',
          `/bank-rec/statements/${statementId}/report?company_id=${f.companyId}&closing_balance=1.00`,
          'clerk',
        )
      ).status,
    ).toBe(403);
  });

  it('unmatching needs bank.reconcile and a key; a replay by the same user is 200', async () => {
    const fee = await lineBy('Account fee');
    const path = `/bank-rec/lines/${fee.id}/unmatch`;
    const body = { company_id: f.companyId };
    expect((await call('POST', path, 'auditor', { body })).status).toBe(403);
    expect((await call('POST', path, 'accountant', { body, key: null })).status).toBe(400);
    const r = await call('POST', path, 'accountant', { body, key: 'un-1' });
    expect(r.status).toBe(200);
    const done = await json(r);
    expect(done).toMatchObject({ match_id: fee.match?.id, replayed: false });
    const replay = await call('POST', path, 'accountant', { body, key: 'un-1' });
    expect(replay.status).toBe(200);
    expect(await json(replay)).toMatchObject({ match_id: fee.match?.id, replayed: true });
    const other = await call('POST', path, 'accountant2', { body });
    expect(other.status).toBe(409);
    expect(await json(other)).toMatchObject({ error: 'NOT_MATCHED' });
    expect((await lineBy('Account fee')).status).toBe('unmatched');
    expect(await audits('bank_match')).toBe(1);
  });

  it('SS-UC08-06 completing: 422 when it does not tie, 201 when it does, replay 200, 409 for another user; covered lines cannot be unmatched', async () => {
    const path = `/bank-rec/statements/${statementId}/reconciliation`;
    expect(
      (
        await call('POST', path, 'auditor', {
          body: { company_id: f.companyId, closing_balance: '8394.43' },
        })
      ).status,
    ).toBe(403);
    const off = await call('POST', path, 'accountant', {
      body: { company_id: f.companyId, closing_balance: '8000.00' },
    });
    expect(off.status).toBe(422);
    expect(await json(off)).toMatchObject({ error: 'NOT_BALANCED' });

    const body = { company_id: f.companyId, closing_balance: '8394.43' };
    const r = await call('POST', path, 'accountant', { body, key: 'rec-1' });
    expect(r.status).toBe(201);
    const done = await json<{ reconciliation_id: string; report: Record<string, unknown> }>(r);
    expect(done.report).toMatchObject({
      balanced: true,
      // The deposit and the unmatched fee line, plus the fee's posted entry as an outstanding book item.
      unreconciled_count: 3,
      reconciliation_id: done.reconciliation_id,
    });
    const replay = await call('POST', path, 'accountant', { body, key: 'rec-1' });
    expect(replay.status).toBe(200);
    expect(await json(replay)).toMatchObject({
      reconciliation_id: done.reconciliation_id,
      replayed: true,
    });
    const other = await call('POST', path, 'accountant2', { body });
    expect(other.status).toBe(409);
    expect(await json(other)).toMatchObject({ error: 'ALREADY_RECONCILED' });
    expect(await audits('bank_reconciliation')).toBe(1);

    const rent = await lineBy('BPAY Office Rent Pty');
    const refused = await call('POST', `/bank-rec/lines/${rent.id}/unmatch`, 'accountant', {
      body: { company_id: f.companyId },
    });
    expect(refused.status).toBe(422);
    expect(await json(refused)).toMatchObject({ error: 'RECONCILED' });
    const statements = await json<{ statements: { reconciliation_id: string | null }[] }>(
      await call(
        'GET',
        `/bank-rec/accounts/${bankAccountId}/statements?company_id=${f.companyId}`,
        'accountant',
      ),
    );
    expect(statements.statements[0]?.reconciliation_id).toBe(done.reconciliation_id);
  });
});

describe('T-0160: accept a candidate suggestion over HTTP', () => {
  const DECEMBER = Buffer.from(
    [
      'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
      '03/12/2026,Deposit Acme 01 Pty Ltd,CAP-02,,500.00,"500.00",202612030001',
      '',
    ].join('\n'),
  );
  let deposit: LineView | undefined;
  const receipts: { receiptId: string; entryId: string }[] = [];

  beforeAll(async () => {
    const profiles = await seedBillingCompany(f);
    const [acme = ''] = await seedBillableCustomers(f, profiles, {
      count: 1,
      prefix: 'Acme',
      billDate: '2026-12-01',
    });
    for (const key of ['cap-02-a', 'cap-02-b']) {
      receipts.push(
        await f.inTenant((trx) =>
          recordReceipt(trx, {
            companyId: f.companyId,
            partyId: acme,
            receiptDate: '2026-12-03',
            amount: '500.00',
            method: 'eft',
            depositTo: { accountId: acct('1010') },
            reference: 'CAP-02',
            idempotencyKey: key,
            allocations: [],
          }),
        ),
      );
    }
    const imp = await call('POST', `/bank-rec/accounts/${bankAccountId}/statements`, 'accountant', {
      body: importBody(DECEMBER, 'harbour-2026-12.csv'),
    });
    expect(imp.status).toBe(201);
    const run = await call(
      'POST',
      `/bank-rec/accounts/${bankAccountId}/matching-runs`,
      'accountant',
      {
        body: { company_id: f.companyId },
      },
    );
    // Two candidates for the December deposit, plus the rule suggestion of the unmatched fee line again.
    expect(await json(run)).toMatchObject({ auto_matched: 0, suggested: 3 });
    deposit = await lineBy('Deposit Acme 01 Pty Ltd');
  });

  it("T-0160 AC-2 lists both candidates; 403 without bank.reconcile, 400 without a key, 404 for another tenant's line", async () => {
    expect(deposit?.status).toBe('unmatched');
    expect(deposit?.suggestions).toEqual([
      expect.objectContaining({ kind: 'candidate', journal_entry_id: receipts[0]?.entryId }),
      expect.objectContaining({ kind: 'candidate', journal_entry_id: receipts[1]?.entryId }),
    ]);
    const s = deposit?.suggestions[0]?.id ?? '';
    const path = `/bank-rec/lines/${deposit?.id ?? ''}/suggestions/${s}/accept`;
    const body = { company_id: f.companyId };
    expect((await call('POST', path, 'auditor', { body })).status).toBe(403);
    expect((await call('POST', path, 'clerk', { body })).status).toBe(403);
    expect((await call('POST', path, 'accountant', { body, key: null })).status).toBe(400);
    expect(
      (
        await call(
          'POST',
          `/bank-rec/lines/${foreign.lineId}/suggestions/${s}/accept`,
          'accountant',
          {
            body,
          },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          'POST',
          `/bank-rec/lines/${deposit?.id ?? ''}/suggestions/nope/accept`,
          'accountant',
          { body },
        )
      ).status,
    ).toBe(400);
    expect((await lineBy('Deposit Acme 01 Pty Ltd')).status).toBe('unmatched');
    expect(await audits('bank_suggestion')).toBe(0);
  });

  it('T-0160 AC-2 accepting a candidate matches the line (200, audited, nothing posted); replay by the same user 200; a closed one 422 SUGGESTION_CLOSED', async () => {
    const [first, second] = deposit?.suggestions ?? [];
    const path = (id: string) => `/bank-rec/lines/${deposit?.id ?? ''}/suggestions/${id}/accept`;
    const body = { company_id: f.companyId };
    const entries = async () =>
      (
        await f.admin.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM app.journal_entry WHERE tenant_id = $1',
          [f.tenantId],
        )
      ).rows[0]?.n;
    const before = await entries();

    const r = await call('POST', path(second?.id ?? ''), 'accountant', { body, key: 'acc-1' });
    expect(r.status).toBe(200);
    const done = await json(r);
    expect(done).toEqual({
      statement_line_id: deposit?.id,
      suggestion_id: second?.id,
      match_id: expect.any(String) as unknown,
      journal_entry_id: receipts[1]?.entryId,
      source_kind: 'customer_receipt',
      source_id: receipts[1]?.receiptId,
      replayed: false,
    });
    expect(await entries()).toBe(before);
    const after = await lineBy('Deposit Acme 01 Pty Ltd');
    expect(after.status).toBe('matched');
    expect(after.match).toMatchObject({
      id: done['match_id'],
      journal_entry_id: receipts[1]?.entryId,
      method: 'suggestion',
    });
    expect(after.suggestions).toEqual([]);
    expect(await audits('bank_suggestion')).toBe(1);

    const replay = await call('POST', path(second?.id ?? ''), 'accountant', { body, key: 'acc-1' });
    expect(replay.status).toBe(200);
    expect(await json(replay)).toEqual({ ...done, replayed: true });

    const other = await call('POST', path(second?.id ?? ''), 'accountant2', { body });
    expect(other.status).toBe(422);
    expect(await json(other)).toMatchObject({ error: 'SUGGESTION_CLOSED' });
    const dismissed = await call('POST', path(first?.id ?? ''), 'accountant', { body });
    expect(dismissed.status).toBe(422);
    expect(await json(dismissed)).toMatchObject({ error: 'SUGGESTION_CLOSED' });
    expect(await audits('bank_suggestion')).toBe(1);
    expect(await entries()).toBe(before);
  });
});

describe('T-0403: Stripe payout suggestions over HTTP (SS-PLAT-396, SS-PLAT-397)', () => {
  const STRIPE_LINE = Buffer.from(
    [
      'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
      '10/12/2026,STRIPE,,,777.00,"777.00",202612100001',
      '',
    ].join('\n'),
  );
  const entryOf: Record<string, string> = {};
  let generic: LineView | undefined;

  beforeAll(async () => {
    await f.inTenant(async (trx) => {
      const p = await trx
        .insertInto('app.party')
        .values({
          company_id: f.companyId,
          legal_name: 'Stripe Payments Australia Pty Ltd',
          status: 'active',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('app.party_role')
        .values({ company_id: f.companyId, party_id: p.id, role: 'supplier' })
        .execute();
      await setStripeSettings(trx, f.companyId, {
        clearingAccountId: acct('1210'),
        feeAccountId: acct('6120'),
        payoutAccountId: acct('1010'),
        stripePartyId: p.id,
      });
    });
    // Two payouts of 777.00 (gross 787.00, fee 10.00 incl. 0.91 GST) with no reference on the line.
    for (const [id, day] of [
      ['po_1T0403HttpPay001', '2026-12-09'],
      ['po_1T0403HttpPay002', '2026-12-10'],
    ] as const) {
      const out = await f.inTenant((trx) =>
        processStripePayout(trx, {
          companyId: f.companyId,
          payout: {
            id,
            amountCents: 77700,
            currency: 'aud',
            arrivalDate: day,
            statementDescriptor: null,
            traceId: null,
          },
          balanceTransactions: [
            {
              id: `txn_${id.slice(3)}C`,
              type: 'charge',
              amount: 78700,
              fee: 1000,
              net: 77700,
              currency: 'aud',
              fee_details: [
                {
                  amount: 909,
                  currency: 'aud',
                  description: 'Stripe processing fees',
                  type: 'stripe_fee',
                  application: null,
                },
                { amount: 91, currency: 'aud', description: 'GST', type: 'tax', application: null },
              ],
            },
            {
              id: `txn_${id.slice(3)}P`,
              type: 'payout',
              amount: -77700,
              fee: 0,
              net: -77700,
              currency: 'aud',
              fee_details: [],
            },
          ],
        }),
      );
      entryOf[id] = out.entryId;
    }
    const imp = await call('POST', `/bank-rec/accounts/${bankAccountId}/statements`, 'accountant', {
      body: importBody(STRIPE_LINE, 'harbour-2026-12-stripe.csv'),
    });
    expect(imp.status).toBe(201);
    const run = await call(
      'POST',
      `/bank-rec/accounts/${bankAccountId}/matching-runs`,
      'accountant',
      {
        body: { company_id: f.companyId },
      },
    );
    expect(run.status).toBe(200);
    generic = await lineBy('STRIPE');
  });

  it('SS-PLAT-396 the reference-less line lists both payouts as candidate suggestions with basis amount', () => {
    expect(generic?.status).toBe('unmatched');
    expect(generic?.suggestions).toEqual([
      expect.objectContaining({
        kind: 'candidate',
        source_kind: 'stripe_payout',
        journal_entry_id: entryOf['po_1T0403HttpPay001'],
        basis: 'amount',
      }),
      expect.objectContaining({
        kind: 'candidate',
        source_kind: 'stripe_payout',
        journal_entry_id: entryOf['po_1T0403HttpPay002'],
        basis: 'amount',
      }),
    ]);
  });

  it('SS-PLAT-397 accepting a payout suggestion matches the line to the payout entry (200, audited, nothing posted); replay 200; the other 422', async () => {
    const [first, second] = generic?.suggestions ?? [];
    const path = (id: string) => `/bank-rec/lines/${generic?.id ?? ''}/suggestions/${id}/accept`;
    const body = { company_id: f.companyId };
    const before = await f.countEntries();
    const audited = await audits('bank_suggestion');
    const entry = entryOf['po_1T0403HttpPay001'];

    const r = await call('POST', path(first?.id ?? ''), 'accountant', { body, key: 'acc-po-1' });
    expect(r.status).toBe(200);
    const done = await json(r);
    expect(done).toEqual({
      statement_line_id: generic?.id,
      suggestion_id: first?.id,
      match_id: expect.any(String) as unknown,
      journal_entry_id: entry,
      source_kind: 'journal_entry',
      source_id: entry,
      replayed: false,
    });
    const after = await lineBy('STRIPE');
    expect(after.status).toBe('matched');
    expect(after.match).toMatchObject({ journal_entry_id: entry, method: 'suggestion' });
    expect(after.suggestions).toEqual([]);
    expect(await audits('bank_suggestion')).toBe((audited ?? 0) + 1);

    const replay = await call('POST', path(first?.id ?? ''), 'accountant', {
      body,
      key: 'acc-po-1',
    });
    expect(replay.status).toBe(200);
    expect(await json(replay)).toEqual({ ...done, replayed: true });
    const dismissed = await call('POST', path(second?.id ?? ''), 'accountant', { body });
    expect(dismissed.status).toBe(422);
    expect(await json(dismissed)).toMatchObject({ error: 'SUGGESTION_CLOSED' });
    expect(await f.countEntries()).toBe(before);
  });
});

describe('T-0161: large statement files over HTTP (route-scoped 10 MB JSON limit, ADR-0078)', () => {
  const MB = 1024 * 1024;
  /** A December CSV of `n` card purchases, each with its own bank transaction id. */
  const bigCsv = (n: number): Buffer => {
    const rows = ['Date,Description,Reference,Debit,Credit,Balance,Transaction ID'];
    for (let i = 1; i <= n; i += 1) {
      const day = String((i % 28) + 1).padStart(2, '0');
      const cents = String(i % 100).padStart(2, '0');
      rows.push(
        `${day}/12/2026,Card purchase Harbour supplier ${String(i)},T61-${String(i)},${String(1 + (i % 50))}.${cents},,,61${String(i).padStart(10, '0')}`,
      );
    }
    return Buffer.from(`${rows.join('\n')}\n`);
  };
  const statementsCount = async () =>
    (
      await f.admin.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM app.bank_statement WHERE tenant_id = $1',
        [f.tenantId],
      )
    ).rows[0]?.n;
  const importPath = () => `/bank-rec/accounts/${bankAccountId}/statements`;

  it('T-0161 AC-1 a CSV of 30,000 lines (a request of a few MB) imports with 201, audited once; the same file again is duplicate_file', async () => {
    const csv = bigCsv(30_000);
    const body = importBody(csv, 'harbour-2026-12-cards.csv');
    const size = Buffer.byteLength(JSON.stringify(body));
    expect(size).toBeGreaterThan(2 * MB);
    expect(size).toBeLessThan(10 * MB);
    const auditsBefore = await audits('bank_statement');

    const r = await call('POST', importPath(), 'accountant', { body, key: 'big-1' });
    expect(r.status).toBe(201);
    const done = await json(r);
    expect(done).toMatchObject({
      outcome: 'imported',
      lines_in_file: 30_000,
      lines_created: 30_000,
      lines_duplicate: 0,
      replayed: false,
    });
    expect(await audits('bank_statement')).toBe((auditsBefore ?? 0) + 1);

    const replay = await call('POST', importPath(), 'accountant', { body, key: 'big-1' });
    expect(replay.status).toBe(200);
    expect(await json(replay)).toMatchObject({
      outcome: 'duplicate_file',
      statement_id: done['statement_id'],
      lines_created: 0,
      replayed: true,
    });
    expect(await audits('bank_statement')).toBe((auditsBefore ?? 0) + 1);
  }, 120_000);

  it('T-0161 AC-2 a body over 10 MB to the import route is refused with 413 and nothing is imported', async () => {
    const before = await statementsCount();
    const body = importBody(bigCsv(110_000), 'harbour-too-big.csv');
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(10 * MB);
    const r = await call('POST', importPath(), 'accountant', { body });
    expect(r.status).toBe(413);
    expect(await json(r)).toEqual({ error: 'payload_too_large' });
    expect(await statementsCount()).toBe(before);
  }, 120_000);

  it('T-0161 AC-2 other routes keep the 100 kB default: a 200 kB body is 413, also to the transaction preview of a line', async () => {
    const big = 'x'.repeat(200 * 1024);
    const run = await call(
      'POST',
      `/bank-rec/accounts/${bankAccountId}/matching-runs`,
      'accountant',
      {
        body: { company_id: f.companyId, padding: big },
      },
    );
    expect(run.status).toBe(413);
    const fee = await lineBy('Account fee');
    const preview = await call(
      'POST',
      `/bank-rec/lines/${fee.id}/transaction/preview`,
      'accountant',
      {
        body: { company_id: f.companyId, memo: big },
      },
    );
    expect(preview.status).toBe(413);
    // A path that only starts like the import route keeps the default too.
    const other = await call('POST', `${importPath()}/extra`, 'accountant', {
      body: { company_id: f.companyId, padding: big },
    });
    expect(other.status).toBe(413);
    // The same 200 kB to the import route passes the size check (and is refused as a statement).
    const imp = await call('POST', importPath(), 'accountant', {
      body: { company_id: f.companyId, content_base64: Buffer.from(big).toString('base64') },
    });
    expect(imp.status).toBe(422);
    expect(await json(imp)).toMatchObject({ error: 'STATEMENT_REFUSED' });
  });

  it('T-0161 AC-2 the import route refuses malformed JSON with 400 and still needs bank.statement.import (403)', async () => {
    const c = cookies.get('accountant') ?? '';
    const bad = await fetch(`${api.url}${importPath()}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `lf_session=${c}`,
        'sec-fetch-site': 'same-origin',
        'idempotency-key': nextKey(),
      },
      body: '{"company_id": ',
    });
    expect(bad.status).toBe(400);
    expect(await json(bad)).toEqual({ error: 'invalid_json' });
    const clerk = await call('POST', importPath(), 'clerk', {
      body: importBody(bigCsv(5_000), 'harbour-clerk.csv'),
    });
    expect(clerk.status).toBe(403);
  });
});
