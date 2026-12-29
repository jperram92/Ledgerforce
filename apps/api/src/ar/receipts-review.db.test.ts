/**
 * T-0537 accounting review 1 and security review 1 (DL-1872), over HTTP, against a company whose
 * books start on 1 Nov 2026 (opening balance at 31 Oct: Acme's INV-0991 1,375.00 and a USD invoice)
 * with a bank account and a statement crossing the conversion.
 *
 * - acc M1: a payment dated on or before the opening balance date is refused; so is a bank entry
 *   from a statement line dated then.
 * - acc M2: a money-in line lists unmatched receipts of its amount into its bank account within
 *   14 days, whoever the customer; acc M4: matching one needs bank.reconcile only.
 * - acc M3: "Is this the same payment?" also names bank lines already entered as transactions.
 * - acc M5: open items carry their currency; a foreign item is left out of the amount check.
 * - sec M1: a repeated Idempotency-Key with other details is 422 IDEMPOTENCY_CONFLICT; sec L1: two
 *   equal requests at once give 201 and 200; sec L2: the bank line payment's audit row says what
 *   was recorded; sec L4: bad input is 400, a reversed receipt is neither offered nor matched.
 * - open items: a page limit with a "more" flag; the line payment returns the unallocated rest.
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createCompanyBankAccount, importStatement, validateCsvMapping } from '@ledgerforce/bank';
import { entrySeriesFor, reverse, SOURCE_TYPES } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { ledgerOutbox } from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { parseOpenItemsCsv, parseTrialBalanceCsv, postOpeningBalance } from '@ledgerforce/setup';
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
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
let f: LedgerFixture;
let api: Api;
let outboxHarness: OutboxHarness;
const parties = new Map<string, string>();
const items = new Map<string, string>();
const lines = new Map<string, string>();
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  owner: { id: randomUUID(), roles: ['owner'] },
  accountant: { id: randomUUID(), roles: ['accountant'] },
  clerk: { id: randomUUID(), roles: ['ar_clerk'] },
};

async function call(method: string, path: string, who: string, body?: unknown, key?: string) {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  const c = cookies.get(who);
  if (c) h.cookie = `lf_session=${c}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  if (key) h['idempotency-key'] = key;
  return fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;

const TB_CSV = [
  'account_code,account_name,debit,credit',
  '1010,Operating account,10000.00,',
  '1200,Trade debtors,2913.46,',
  '2310,GST collected,,125.00',
  '3200,Retained earnings,,8000.00',
  '4110,Professional services,,4788.46',
].join('\n');
const AR_CSV = [
  'party,document_no,document_date,due_date,amount,gst_amount,currency,currency_amount,fx_rate',
  'Acme Pty Ltd,INV-0991,2026-09-15,2026-10-15,1375.00,125.00,,,',
  'Acme Pty Ltd,INV-2001,2026-09-20,2026-10-20,1538.46,0,USD,1000.00,1.53846154',
].join('\n');
// A statement crossing the conversion: one line before the books start.
const STATEMENT = [
  'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
  '30/10/2026,Deposit before the books start,,,70.00,"10,070.00",202610300001',
  '02/11/2026,Direct credit Acme Pty Ltd,INV-0991,,"1,375.00","11,445.00",202611020001',
  '05/11/2026,Deposit Beta,,,500.00,"11,945.00",202611050001',
  '06/11/2026,Transfer in,,,250.00,"12,195.00",202611060001',
  '09/11/2026,Deposit Beta again,,,40.00,"12,235.00",202611090001',
].join('\n');

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000053703');
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@receipts-review.test`, who],
    );
    for (const role of p.roles)
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, p.id, role],
      );
  }
  await f.inTenant(async (trx) => {
    const series = [
      ...new Set([
        ...Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)),
        'ar_receipt_document',
      ]),
    ];
    for (const [i, code] of series.entries())
      await trx
        .insertInto('app.number_series')
        .values({ company_id: f.companyId, code, prefix: `V${String(i)}-` })
        .onConflict((oc) => oc.doNothing())
        .execute();
    for (const name of ['Acme', 'Beta']) {
      const p = await trx
        .insertInto('app.party')
        .values({ company_id: f.companyId, legal_name: `${name} Pty Ltd`, status: 'active' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('app.party_role')
        .values({ company_id: f.companyId, party_id: p.id, role: 'customer' })
        .execute();
      parties.set(name, p.id);
    }
  });
  const ob = await f.inTenant((trx) =>
    postOpeningBalance(trx, {
      companyId: f.companyId,
      conversionDate: '2026-11-01',
      trialBalance: parseTrialBalanceCsv(TB_CSV),
      items: parseOpenItemsCsv(AR_CSV, 'ar'),
      idempotencyKey: 'opening-review',
    }),
  );
  for (const i of ob.items) items.set(i.documentNo, i.id);
  await f.inTenant(async (trx) => {
    const bankAccountId = await createCompanyBankAccount(trx, kms, f.companyId, {
      name: 'Operating',
      bsb: '062000',
      accountNumber: '12345678',
      accountName: 'Harbour & Co Pty Ltd',
      currency: 'AUD',
      glAccountId: f.acct['1010'] ?? '',
      csvMapping: validateCsvMapping(
        JSON.parse(readFileSync(resolve(FIXTURES, 'harbour-csv-mapping.json'), 'utf8')),
      ),
    });
    const imp = await importStatement(trx, { bankAccountId, content: Buffer.from(STATEMENT) });
    const rows = await trx
      .selectFrom('app.bank_statement_line')
      .select(['id', 'description'])
      .where('statement_id', '=', imp.statementId)
      .execute();
    for (const r of rows) lines.set(r.description, r.id);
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
        authTime: new Date(Date.now() - 30 * 60 * 1000),
      }),
    );
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (outboxHarness as OutboxHarness | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

const receipt = (over: Record<string, unknown> = {}) => ({
  company_id: f.companyId,
  party_id: parties.get('Acme'),
  receipt_date: '2026-11-10',
  amount: '100.00',
  method: 'eft',
  deposit_to: { account_id: f.acct['1010'] },
  allocations: [],
  ...over,
});
const line = (d: string) => lines.get(d) ?? '';

describe('acc M1 money the opening balances already hold [T-0537 review 1, DL-1872]', () => {
  it('refuses a payment dated on or before the opening balance date, in plain words', async () => {
    for (const [date, allocations] of [
      ['2026-10-31', [{ opening_item_id: items.get('INV-0991'), amount: '100.00' }]],
      ['2026-10-20', []],
    ] as const) {
      const res = await call(
        'POST',
        '/ar/receipts',
        'clerk',
        receipt({ receipt_date: date, allocations }),
        `m1-${date}`,
      );
      expect(res.status).toBe(422);
      expect(await json(res)).toMatchObject({
        error: 'BEFORE_OPENING_BALANCE',
        message:
          'Payments up to 31 Oct 2026 are already in your opening balances. If the invoice was still owed then, the payment came later: check the date.',
      });
    }
  });

  it('refuses a bank entry or a payment from a statement line dated on or before it', async () => {
    const id = line('Deposit before the books start');
    const txn = await call(
      'POST',
      `/bank-rec/lines/${id}/transaction`,
      'owner',
      { company_id: f.companyId, lines: [{ account_id: f.acct['4110'], amount: '70.00' }] },
      'm1-txn',
    );
    expect(txn.status).toBe(422);
    expect(await json(txn)).toMatchObject({
      message: expect.stringContaining(
        'This bank line is dated 30 Oct 2026: money up to 31 Oct 2026 is already in your opening balances',
      ),
    });
    const pay = await call(
      'POST',
      `/bank-rec/lines/${id}/receipt`,
      'owner',
      { company_id: f.companyId, party_id: parties.get('Beta'), allocations: [] },
      'm1-pay',
    );
    expect(pay.status).toBe(422);
    expect(await json(pay)).toMatchObject({ error: 'BEFORE_OPENING_BALANCE' });
  });
});

describe('sec M1, L1 the Idempotency-Key [T-0537 security review 1, DL-1872]', () => {
  it('a repeated key with other details is 422 IDEMPOTENCY_CONFLICT; the same details replay', async () => {
    const first = await call('POST', '/ar/receipts', 'clerk', receipt(), 'k-conflict');
    expect(first.status).toBe(201);
    for (const other of [
      { party_id: parties.get('Beta') },
      { amount: '999.00' },
      { receipt_date: '2026-11-11' },
      { reference: 'another' },
      { allocations: [{ opening_item_id: items.get('INV-0991'), amount: '100.00' }] },
    ]) {
      const res = await call('POST', '/ar/receipts', 'clerk', receipt(other), 'k-conflict');
      expect(res.status, JSON.stringify(other)).toBe(422);
      expect(await json(res)).toMatchObject({
        error: 'IDEMPOTENCY_CONFLICT',
        message:
          'A payment was already recorded by this form with other details. Check the Receipts page before you record another.',
      });
    }
    const again = await call('POST', '/ar/receipts', 'clerk', receipt(), 'k-conflict');
    expect(again.status).toBe(200);
  });

  it('two equal requests at once record one payment: 201 and 200', async () => {
    const body = receipt({ amount: '12.00', receipt_date: '2026-11-12' });
    const res = await Promise.all([
      call('POST', '/ar/receipts', 'clerk', body, 'k-race'),
      call('POST', '/ar/receipts', 'clerk', body, 'k-race'),
    ]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 201]);
  });
});

describe('sec L4 plain input errors [T-0537 security review 1]', () => {
  it('answers 400 for a reference too long or with a NUL, and an impossible date', async () => {
    for (const reference of ['x'.repeat(201), `a${String.fromCharCode(0)}b`]) {
      const res = await call(
        'POST',
        '/ar/receipts',
        'clerk',
        receipt({ reference }),
        `l4-${reference.length}`,
      );
      expect(res.status).toBe(400);
    }
    const similar = await call(
      'GET',
      `/ar/receipts/similar?company_id=${f.companyId}&party_id=${parties.get('Acme') ?? ''}&amount=1.00&date=2026-02-31`,
      'clerk',
    );
    expect(similar.status).toBe(400);
  });
});

describe('acc M2, M4 a payment recorded first, its bank line later [T-0537 review 1]', () => {
  let betaReceipt = '';
  it('lists unmatched receipts of the line amount into its account within 14 days, whoever the customer (bank.reconcile)', async () => {
    const r = await call(
      'POST',
      '/ar/receipts',
      'clerk',
      receipt({ party_id: parties.get('Beta'), amount: '500.00', receipt_date: '2026-11-03' }),
      'm2-beta',
    );
    expect(r.status).toBe(201);
    betaReceipt = String((await json(r))['id']);
    const res = await call(
      'GET',
      `/bank-rec/lines/${line('Deposit Beta')}/receipts?company_id=${f.companyId}`,
      'accountant',
    );
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      receipts: [
        {
          id: betaReceipt,
          receipt_no: expect.any(String),
          receipt_date: '2026-11-03',
          party_name: 'Beta Pty Ltd',
          amount: '500.0000',
          reference: null,
        },
      ],
    });
  });

  it('matching it needs bank.reconcile only; recording a new one still needs both', async () => {
    const denied = await call(
      'POST',
      `/bank-rec/lines/${line('Deposit Beta')}/receipt`,
      'accountant',
      { company_id: f.companyId, party_id: parties.get('Beta'), allocations: [] },
      'm4-new',
    );
    expect(denied.status).toBe(403);
    expect(await json(denied)).toEqual({ error: 'forbidden', permission: 'ar.receipt.record' });
    const clerk = await call(
      'POST',
      `/bank-rec/lines/${line('Deposit Beta')}/match-receipt`,
      'clerk',
      { company_id: f.companyId, receipt_id: betaReceipt },
      'm4-clerk',
    );
    expect(clerk.status).toBe(403);
    const ok = await call(
      'POST',
      `/bank-rec/lines/${line('Deposit Beta')}/match-receipt`,
      'accountant',
      { company_id: f.companyId, receipt_id: betaReceipt },
      'm4-match',
    );
    expect(ok.status).toBe(201);
    expect(await json(ok)).toMatchObject({ receipt_id: betaReceipt, replayed: false });
    const after = await call(
      'GET',
      `/bank-rec/lines/${line('Deposit Beta')}/receipts?company_id=${f.companyId}`,
      'accountant',
    );
    expect((await json(after))['receipts']).toEqual([]);
  });

  it('a reversed receipt is neither listed nor matched', async () => {
    const r = await call(
      'POST',
      '/ar/receipts',
      'clerk',
      receipt({ party_id: parties.get('Beta'), amount: '40.00', receipt_date: '2026-11-08' }),
      'l4-reversed',
    );
    const view = await json(r);
    await f.inTenant((trx) =>
      reverse(trx, {
        companyId: f.companyId,
        entryId: String(view['entry_id']),
        entryDate: '2026-11-08',
        memo: 'entered by mistake',
        idempotencyKey: 'reverse-l4',
      }),
    );
    const listed = await call(
      'GET',
      `/bank-rec/lines/${line('Deposit Beta again')}/receipts?company_id=${f.companyId}`,
      'accountant',
    );
    expect((await json(listed))['receipts']).toEqual([]);
    const similar = await call(
      'GET',
      `/ar/receipts/similar?company_id=${f.companyId}&party_id=${parties.get('Beta') ?? ''}&amount=40.00&date=2026-11-08`,
      'clerk',
    );
    expect((await json(similar))['receipts']).toEqual([]);
    const match = await call(
      'POST',
      `/bank-rec/lines/${line('Deposit Beta again')}/match-receipt`,
      'accountant',
      { company_id: f.companyId, receipt_id: view['id'] },
      'l4-match',
    );
    expect(match.status).toBe(422);
  });
});

describe('acc M3 the bank line was entered as income first [T-0537 review 1]', () => {
  it('"Is this the same payment?" names a deposit of that amount already entered as a bank transaction on that account', async () => {
    const txn = await call(
      'POST',
      `/bank-rec/lines/${line('Transfer in')}/transaction`,
      'owner',
      { company_id: f.companyId, lines: [{ account_id: f.acct['4110'], amount: '250.00' }] },
      'm3-txn',
    );
    expect(txn.status).toBe(201);
    const entryNo = (await json(txn))['entry_no'];
    const res = await call(
      'GET',
      `/ar/receipts/similar?company_id=${f.companyId}&party_id=${parties.get('Acme') ?? ''}&amount=250.00&date=2026-11-09&deposit_account_id=${f.acct['1010'] ?? ''}`,
      'clerk',
    );
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      receipts: [],
      bank_entries: [
        {
          entry_no: entryNo,
          date: '2026-11-06',
          amount: '250.0000',
          account_code: '4110',
          account_name: expect.any(String),
        },
      ],
    });
  });
});

describe('acc M5, open items page [T-0537 review 1, security review I2]', () => {
  it('open items carry their currency; the amount check leaves a foreign item out', async () => {
    const res = await call(
      'GET',
      `/ar/open-items?company_id=${f.companyId}&party_id=${parties.get('Acme') ?? ''}`,
      'clerk',
    );
    const body = (await json(res)) as {
      items: { document_no: string; currency: string; open: string }[];
    };
    expect(body.items.map((i) => [i.document_no, i.currency, i.open])).toEqual([
      ['INV-0991', 'AUD', '1375.0000'],
      ['INV-2001', 'USD', '1000.0000'],
    ]);
    const usd = await call(
      'GET',
      `/ar/open-items?company_id=${f.companyId}&amount=1000.00`,
      'clerk',
    );
    expect((await json(usd))['items']).toEqual([]);
  });

  it('pages: limit and a "more" flag', async () => {
    const res = await call('GET', `/ar/open-items?company_id=${f.companyId}&limit=1`, 'clerk');
    const body = (await json(res)) as { items: unknown[]; more: boolean };
    expect(body.items).toHaveLength(1);
    expect(body.more).toBe(true);
    const all = (await json(
      await call('GET', `/ar/open-items?company_id=${f.companyId}`, 'clerk'),
    )) as { more: boolean };
    expect(all.more).toBe(false);
  });
});

describe('sec L2, m8 a payment from a bank line [T-0537 reviews]', () => {
  it('the audit row says what was recorded; the answer gives the unallocated rest', async () => {
    const res = await call(
      'POST',
      `/bank-rec/lines/${line('Direct credit Acme Pty Ltd')}/receipt`,
      'owner',
      {
        company_id: f.companyId,
        party_id: parties.get('Acme'),
        allocations: [{ opening_item_id: items.get('INV-0991'), amount: '1000.00' }],
      },
      'l2-line',
    );
    expect(res.status).toBe(201);
    const view = await json(res);
    expect(view).toMatchObject({ unallocated: '375.0000' });
    const audit = await f.admin.query<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit.audit_log WHERE tenant_id = $1 AND entity_type = 'bank_match' AND entity_id = $2`,
      [f.tenantId, view['match_id']],
    );
    expect(audit.rows[0]?.after).toMatchObject({
      method: 'created',
      receipt_no: expect.any(String),
      party_id: parties.get('Acme'),
      amount: '1375.0000',
      receipt_date: '2026-11-02',
      allocations: [{ opening_item_id: items.get('INV-0991'), amount: '1000.00' }],
    });
  });
});
