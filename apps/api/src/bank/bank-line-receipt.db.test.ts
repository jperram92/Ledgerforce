/**
 * SS-PLAT-590 (T-0537 AC-2, AC-4; DL-1856, RQ-0274): a customer payment recorded from a money-in
 * statement line and matched to it in one step, over HTTP.
 * - POST /bank-rec/lines/:id/receipt with party_id: a receipt dated on the line, for its amount,
 *   deposited to its bank account, allocated as asked, matched (method `created`); a repeat of
 *   the Idempotency-Key replays one receipt (double click, lost answer).
 * - POST /bank-rec/lines/:id/match-receipt: a receipt recorded earlier is matched instead (method `manual`; bank.reconcile only, review 1 M4, DL-1872).
 * - The receipt's entry raises ledger.entry.posted (payment links and Salesforce, T-0501).
 * - SS-PLAT-589: the route needs bank.reconcile AND ar.receipt.record; each missing one is named,
 *   for a session and for an API token whose scopes leave one out.
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { recordReceipt } from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { createCompanyBankAccount, importStatement, validateCsvMapping } from '@ledgerforce/bank';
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
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);

let f: LedgerFixture;
let api: Api;
let outboxHarness: OutboxHarness;
let acme = '';
const lineIds = new Map<string, string>();
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  owner: { id: randomUUID(), roles: ['owner'] },
  accountant: { id: randomUUID(), roles: ['accountant'] },
  clerk: { id: randomUUID(), roles: ['ar_clerk'] },
};

function call(path: string, who: string, body: unknown, key: string | null, bearer?: string) {
  const c = cookies.get(who);
  return fetch(`${api.url}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(bearer
        ? { authorization: `Bearer ${bearer}` }
        : c
          ? { cookie: `lf_session=${c}`, 'sec-fetch-site': 'same-origin' }
          : {}),
      ...(key ? { 'idempotency-key': key } : {}),
    },
    body: JSON.stringify(body),
  });
}
const line = (d: string) => lineIds.get(d) ?? '';

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000053701');
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@line-receipt.test`, who],
    );
    for (const role of p.roles)
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, p.id, role],
      );
  }
  const profiles = await seedBillingCompany(f);
  [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-11-01',
  });
  await f.inTenant(async (trx) => {
    const bankAccountId = await createCompanyBankAccount(trx, kms, f.companyId, {
      name: 'Operating',
      bsb: '062000',
      accountNumber: '12345678',
      accountName: 'Harbour & Co Pty Ltd',
      currency: 'AUD',
      glAccountId: f.acct['1010'] ?? '',
      csvMapping: validateCsvMapping(
        JSON.parse(fixture('harbour-csv-mapping.json').toString('utf8')),
      ),
    });
    const imp = await importStatement(trx, {
      bankAccountId,
      content: fixture('harbour-2026-11.csv'),
    });
    const rows = await trx
      .selectFrom('app.bank_statement_line')
      .select(['id', 'description'])
      .where('statement_id', '=', imp.statementId)
      .execute();
    for (const r of rows) if (!lineIds.has(r.description)) lineIds.set(r.description, r.id);
  });
  outboxHarness = await createOutboxHarness(f.tdb);
  api = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sessions: {},
    postingOutbox: ledgerOutbox(await outboxHarness.startRuntime()),
  });
  if (!api.sessions) throw new Error('sessions not configured');
  for (const [who, p] of Object.entries(people))
    cookies.set(
      who,
      await api.sessions.create(f.tenantId, {
        userId: p.id,
        amr: ['pwd', 'otp'],
        acr: null,
        authTime: new Date(),
      }),
    );
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (outboxHarness as OutboxHarness | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-590 a customer payment recorded from a bank statement line [T-0537 AC-2, AC-4]', () => {
  it('records a receipt dated on the line for its amount, matches the line, raises ledger.entry.posted; a repeat is one receipt', async () => {
    const body = { company_id: f.companyId, party_id: acme, reference: 'INV-000123' };
    const res = await call(
      `/bank-rec/lines/${line('Direct credit Acme Pty Ltd')}/receipt`,
      'owner',
      body,
      'lr-1',
    );
    expect(res.status, await res.clone().text()).toBe(201);
    const v = (await res.json()) as {
      match_id: string;
      receipt_id: string;
      entry_id: string;
      replayed: boolean;
    };
    expect(v.replayed).toBe(false);
    const again = await call(
      `/bank-rec/lines/${line('Direct credit Acme Pty Ltd')}/receipt`,
      'owner',
      body,
      'lr-1',
    );
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ...v, replayed: true });
    const r = await f.admin.query<{
      n: number;
      receipt_date: string;
      amount: string;
      account: boolean;
    }>(
      `SELECT count(*) OVER ()::int AS n, to_char(receipt_date, 'YYYY-MM-DD') AS receipt_date,
              amount::text, account_id = $2 AS account
         FROM app.customer_receipt WHERE tenant_id = $1`,
      [f.tenantId, f.acct['1010']],
    );
    expect(r.rows).toEqual([
      { n: 1, receipt_date: '2026-11-02', amount: '1375.0000', account: true },
    ]);
    const m = await f.admin.query<{ method: string; source_kind: string; status: string }>(
      `SELECT m.method, m.source_kind, l.status FROM app.bank_match m
         JOIN app.bank_statement_line l ON l.id = m.statement_line_id WHERE m.id = $1`,
      [v.match_id],
    );
    expect(m.rows).toEqual([
      { method: 'created', source_kind: 'customer_receipt', status: 'matched' },
    ]);
    const events = await f.admin.query(
      `SELECT id FROM app.outbox_event WHERE tenant_id = $1 AND aggregate_id = $2 AND topic = 'ledger.entry.posted'`,
      [f.tenantId, v.entry_id],
    );
    expect(events.rows).toHaveLength(1);
  });

  it('matches a receipt recorded earlier instead ("Is this the same payment?"); refuses a receipt that does not fit', async () => {
    const earlier = await f.inTenant((trx) =>
      recordReceipt(trx, {
        companyId: f.companyId,
        partyId: acme,
        receiptDate: '2026-11-19',
        amount: '12.34',
        method: 'eft',
        depositTo: { accountId: f.acct['1010'] ?? '' },
        idempotencyKey: 'earlier-12',
        allocations: [],
      }),
    );
    const wrong = await call(
      `/bank-rec/lines/${line('Stripe payout')}/match-receipt`,
      'owner',
      { company_id: f.companyId, receipt_id: earlier.receiptId },
      'lr-2',
    );
    expect(wrong.status).toBe(422);
    expect(await wrong.json()).toMatchObject({ error: 'RECEIPT_NOT_THIS_LINE' });
    const res = await call(
      `/bank-rec/lines/${line('Interest')}/match-receipt`,
      'owner',
      { company_id: f.companyId, receipt_id: earlier.receiptId },
      'lr-3',
    );
    expect(res.status).toBe(201);
    const v = (await res.json()) as { match_id: string; receipt_id: string };
    expect(v.receipt_id).toBe(earlier.receiptId);
    const m = await f.admin.query<{ method: string }>(
      'SELECT method FROM app.bank_match WHERE id = $1',
      [v.match_id],
    );
    expect(m.rows).toEqual([{ method: 'manual' }]);
  });

  it('a money-out line is refused; an Idempotency-Key is required', async () => {
    const out = await call(
      `/bank-rec/lines/${line('Account fee')}/receipt`,
      'owner',
      { company_id: f.companyId, party_id: acme },
      'lr-4',
    );
    expect(out.status).toBe(422);
    expect(await out.json()).toMatchObject({ error: 'RECEIPT_NOT_THIS_LINE' });
    const nokey = await call(
      `/bank-rec/lines/${line('Account fee')}/receipt`,
      'owner',
      { company_id: f.companyId, party_id: acme },
      null,
    );
    expect(nokey.status).toBe(400);
    const method = await call(
      `/bank-rec/lines/${line('Interest')}/receipt`,
      'owner',
      { company_id: f.companyId, party_id: acme, method: 'barter' },
      'lr-5',
    );
    expect(method.status).toBe(400);
    expect(await method.json()).toMatchObject({
      message: expect.stringContaining('method must be one of eft, cheque, cash, card'),
    });
  });
});

describe('SS-PLAT-589 the route needs both permissions [T-0537]', () => {
  const path = () => `/bank-rec/lines/${line('Deposit Harbour & Co Pty Ltd')}/receipt`;
  const body = () => ({ company_id: f.companyId, party_id: acme });
  it('an AR clerk lacks bank.reconcile; an accountant lacks ar.receipt.record', async () => {
    const clerk = await call(path(), 'clerk', body(), 'p-1');
    expect(clerk.status).toBe(403);
    expect(await clerk.json()).toEqual({ error: 'forbidden', permission: 'bank.reconcile' });
    const accountant = await call(path(), 'accountant', body(), 'p-2');
    expect(accountant.status).toBe(403);
    expect(await accountant.json()).toEqual({
      error: 'forbidden',
      permission: 'ar.receipt.record',
    });
  });

  it("an owner's API token whose scopes leave one out is refused, naming it", async () => {
    for (const [scopes, missing] of [
      [['bank.reconcile'], 'ar.receipt.record'],
      [['ar.receipt.record'], 'bank.reconcile'],
    ] as const) {
      const issued = await fetch(`${api.url}/api-tokens`, {
        method: 'POST',
        headers: {
          cookie: `lf_session=${cookies.get('owner') ?? ''}`,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: `only ${scopes[0]}`, scopes }),
      });
      expect(issued.status, await issued.clone().text()).toBe(201);
      const { token } = (await issued.json()) as { token: string };
      const res = await call(path(), 'owner', body(), `p-token-${missing}`, token);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden', permission: missing });
    }
    // Nothing was recorded on that line.
    const n = await f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.bank_match WHERE statement_line_id = $1`,
      [line('Deposit Harbour & Co Pty Ltd')],
    );
    expect(n.rows[0]?.n).toBe(0);
  });
});
