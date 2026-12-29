/**
 * Customer payments against what a customer owes, over HTTP:
 * - T-0124 AC-1 (SS-PLAT-592, DL-1860): GET /ar/open-items lists posted invoices and the invoices
 *   brought over from the old system (opening AR items) with their open amounts; a receipt is
 *   allocated to an opening item by `opening_item_id`, at once or later.
 * - T-0537 (SS-PLAT-589, DL-1856): a payment dated after today anywhere is refused; an allocation
 *   dated before the invoice is refused, each in plain words with what to do.
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { recordReceipt } from '@ledgerforce/ar';
import { createCompanyBankAccount } from '@ledgerforce/bank';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { entrySeriesFor, SOURCE_TYPES } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { parseOpenItemsCsv, parseTrialBalanceCsv, postOpeningBalance } from '@ledgerforce/setup';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
let f: LedgerFixture;
let api: Api;
const parties = new Map<string, string>();
const items = new Map<string, string>();
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  arClerk: { id: randomUUID(), roles: ['ar_clerk'] },
  auditor: { id: randomUUID(), roles: ['auditor'] },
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

const TB_CSV = [
  'account_code,account_name,debit,credit',
  '1010,Operating account,12400.00,',
  '1200,Trade debtors,1925.00,',
  '1500,Office equipment,3000.00,',
  '1820,GST paid,120.00,',
  '6230,Office expenses,2515.00,',
  '2000,Trade creditors,,660.00',
  '2310,GST collected,,300.00',
  '3200,Retained earnings,,10000.00',
  '4110,Professional services,,9000.00',
].join('\n');
const AR_CSV = [
  'party,document_no,document_date,due_date,amount,gst_amount',
  'Acme Pty Ltd,INV-0991,2026-09-15,2026-10-15,1375.00,125.00',
  'Acme Pty Ltd,INV-1004,2026-10-15,2026-11-14,550.00,50.00',
].join('\n');
const AP_CSV = [
  'party,document_no,document_date,due_date,amount,gst_amount',
  'Supplier Pty Ltd,B-77,2026-10-08,2026-11-07,-660.00,-60.00',
].join('\n');

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000012403');
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@open-items.test`, who],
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
        .values({ company_id: f.companyId, code, prefix: `H${String(i)}-` })
        .onConflict((oc) => oc.doNothing())
        .execute();
    for (const [name, role] of [
      ['Acme', 'customer'],
      ['Supplier', 'supplier'],
    ] as const) {
      const p = await trx
        .insertInto('app.party')
        .values({ company_id: f.companyId, legal_name: `${name} Pty Ltd`, status: 'active' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('app.party_role')
        .values({ company_id: f.companyId, party_id: p.id, role })
        .execute();
      parties.set(name, p.id);
    }
  });
  const ob = await f.inTenant((trx) =>
    postOpeningBalance(trx, {
      companyId: f.companyId,
      conversionDate: '2026-11-01',
      trialBalance: parseTrialBalanceCsv(TB_CSV),
      items: [...parseOpenItemsCsv(AR_CSV, 'ar'), ...parseOpenItemsCsv(AP_CSV, 'ap')],
      idempotencyKey: 'opening-http',
    }),
  );
  for (const i of ob.items) items.set(i.documentNo, i.id);
  api = await createApi({ databaseUrl: f.tdb.url('lf_app'), sessions: {} });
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
  await (f as LedgerFixture | undefined)?.close();
});

const receipt = (over: Record<string, unknown> = {}) => ({
  company_id: f.companyId,
  party_id: parties.get('Acme'),
  receipt_date: '2026-11-20',
  amount: '1375.00',
  method: 'eft',
  deposit_to: { account_id: f.acct['1010'] },
  allocations: [],
  ...over,
});
const openItems = async (q = '') =>
  (
    (await (
      await call(
        'GET',
        `/ar/open-items?company_id=${f.companyId}&party_id=${parties.get('Acme') ?? ''}${q}`,
        'auditor',
      )
    ).json()) as { items: { document_no: string; open: string }[] }
  ).items;

describe('SS-PLAT-592 opening invoices are paid like invoices, over HTTP [T-0124 AC-1]', () => {
  it('GET /ar/open-items lists the opening invoices with their open amounts (ar.read); amount filters', async () => {
    const res = await call(
      'GET',
      `/ar/open-items?company_id=${f.companyId}&party_id=${parties.get('Acme') ?? ''}`,
      'auditor',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [
        {
          kind: 'opening',
          id: items.get('INV-0991'),
          document_no: 'INV-0991',
          document_date: '2026-09-15',
          due_date: '2026-10-15',
          party_id: parties.get('Acme'),
          party_name: 'Acme Pty Ltd',
          amount: '1375.0000',
          open: '1375.0000',
          currency: 'AUD',
        },
        expect.objectContaining({ document_no: 'INV-1004', open: '550.0000' }),
      ],
      more: false,
    });
    expect((await openItems('&amount=550.00')).map((i) => i.document_no)).toEqual(['INV-1004']);
    const bad = await call('GET', `/ar/open-items?company_id=${f.companyId}&amount=abc`, 'auditor');
    expect(bad.status).toBe(400);
  });

  it('a receipt allocated to an opening invoice by opening_item_id closes it; a replay is the same receipt', async () => {
    const body = receipt({
      allocations: [{ opening_item_id: items.get('INV-0991'), amount: '1375.00' }],
    });
    const res = await call('POST', '/ar/receipts', 'arClerk', body, 'oi-1');
    expect(res.status).toBe(201);
    const r = (await res.json()) as { id: string; unallocated: string };
    expect(r.unallocated).toBe('0.0000');
    const again = await call('POST', '/ar/receipts', 'arClerk', body, 'oi-1');
    expect(again.status).toBe(200);
    expect((await openItems()).map((i) => i.document_no)).toEqual(['INV-1004']);
  });

  it('allocated later by opening_item_id; an allocation naming both an invoice and an opening item is refused', async () => {
    const res = await call('POST', '/ar/receipts', 'arClerk', receipt({ amount: '50.00' }), 'oi-2');
    const r = (await res.json()) as { id: string };
    const later = await call(
      'POST',
      `/ar/receipts/${r.id}/allocations`,
      'arClerk',
      {
        company_id: f.companyId,
        opening_item_id: items.get('INV-1004'),
        amount: '50.00',
        allocation_date: '2026-11-20',
      },
      'oi-2-a',
    );
    expect(later.status).toBe(200);
    expect(await openItems()).toEqual([expect.objectContaining({ open: '500.0000' })]);
    const both = await call(
      'POST',
      '/ar/receipts',
      'arClerk',
      receipt({
        amount: '1.00',
        allocations: [
          {
            invoice_id: items.get('INV-1004'),
            opening_item_id: items.get('INV-1004'),
            amount: '1.00',
          },
        ],
      }),
      'oi-3',
    );
    expect(both.status).toBe(400);
    expect(await both.json()).toMatchObject({ error: 'invalid_receipt' });
  });
});

describe('SS-PLAT-589 payment dates [T-0537]', () => {
  it('a payment dated after today anywhere is refused with what to do; today is accepted', async () => {
    const future = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const res = await call(
      'POST',
      '/ar/receipts',
      'arClerk',
      receipt({ amount: '1.00', receipt_date: future }),
      'd-1',
    );
    expect(res.status).toBe(422);
    const b = (await res.json()) as { error: string; message: string };
    expect(b.error).toBe('RECEIPT_DATE_IN_FUTURE');
    expect(b.message).toMatch(/is after today\. Enter the day the money arrived\.$/);
    const today = new Date().toISOString().slice(0, 10);
    const ok = await call(
      'POST',
      '/ar/receipts',
      'arClerk',
      receipt({ amount: '1.00', receipt_date: today }),
      'd-2',
    );
    expect(ok.status).toBe(201);
  });

  it('a payment of an opening invoice dated before it is before the books start: refused as such (review 1 M1)', async () => {
    // INV-1004 (15 Oct 2026) is from the old system: any day before it is in the opening
    // balances, so the opening refusal comes first. The before-the-invoice words are tested in
    // packages/modules/ar/src/receipts.db.test.ts with an invoice issued in LedgerForce.
    const res = await call(
      'POST',
      '/ar/receipts',
      'arClerk',
      receipt({
        amount: '5.00',
        receipt_date: '2026-10-10',
        allocations: [{ opening_item_id: items.get('INV-1004'), amount: '5.00' }],
      }),
      'd-3',
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: 'BEFORE_OPENING_BALANCE',
      message:
        'Payments up to 31 Oct 2026 are already in your opening balances. If the invoice was still owed then, the payment came later: check the date.',
    });
  });
});

describe('SS-PLAT-591 the same payment entered twice is shown before saving [T-0537]', () => {
  it('lists receipts of the customer with the same amount within 7 days, Stripe included; not other amounts or days', async () => {
    const make = (key: string, over: Record<string, unknown>) =>
      call('POST', '/ar/receipts', 'arClerk', receipt(over), key);
    await make('s-1', { amount: '77.70', receipt_date: '2026-11-10' });
    await make('s-2', { amount: '77.70', receipt_date: '2026-11-25' }); // 8 days after 17 Nov
    await make('s-3', { amount: '77.71', receipt_date: '2026-11-17' });
    // A Stripe card payment of the same amount (source payments_stripe_charge).
    await f.inTenant((trx) =>
      recordReceipt(trx, {
        companyId: f.companyId,
        partyId: parties.get('Acme') ?? '',
        receiptDate: '2026-11-18',
        amount: '77.70',
        method: 'card',
        depositTo: { accountId: f.acct['1010'] ?? '' },
        idempotencyKey: 's-stripe',
        sourceType: 'payments_stripe_charge',
        allocations: [],
      }),
    );
    const res = await call(
      'GET',
      `/ar/receipts/similar?company_id=${f.companyId}&party_id=${parties.get('Acme') ?? ''}&amount=77.70&date=2026-11-17`,
      'auditor',
    );
    expect(res.status).toBe(200);
    const b = (await res.json()) as {
      receipts: { receipt_date: string; amount: string; stripe: boolean; matched: boolean }[];
    };
    expect(b.receipts.map((r) => [r.receipt_date, r.amount, r.stripe, r.matched])).toEqual([
      ['2026-11-18', '77.7000', true, false],
      ['2026-11-10', '77.7000', false, false],
    ]);
    const bad = await call(
      'GET',
      `/ar/receipts/similar?company_id=${f.companyId}&party_id=${parties.get('Acme') ?? ''}&amount=x&date=2026-11-17`,
      'auditor',
    );
    expect(bad.status).toBe(400);
  });
});

describe('SS-PLAT-589 where a payment can be deposited [T-0537]', () => {
  it('GET /ar/deposit-accounts lists the active bank accounts, masked, with their GL account (ar.receipt.record)', async () => {
    const id = await f.inTenant((trx) =>
      createCompanyBankAccount(trx, kms, f.companyId, {
        name: 'Operating',
        bsb: '062000',
        accountNumber: '12345678',
        accountName: 'Harbour & Co Pty Ltd',
        currency: 'AUD',
        glAccountId: f.acct['1010'] ?? '',
      }),
    );
    const res = await call('GET', `/ar/deposit-accounts?company_id=${f.companyId}`, 'arClerk');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accounts: [
        { id, name: 'Operating', account_number: '***678', gl_account_id: f.acct['1010'] },
      ],
    });
    const auditor = await call('GET', `/ar/deposit-accounts?company_id=${f.companyId}`, 'auditor');
    expect(auditor.status).toBe(403);
  });
});
