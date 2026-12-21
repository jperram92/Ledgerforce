/**
 * Failed Stripe payouts over HTTP (T-0447, T-0446; RQ-0251, ADR-0142 amendments 1 and 2;
 * SS-PLAT-435) against a real PostgreSQL as lf_app, with real sessions.
 * - The reconciliation report lists a failed payout whose GP-027 and GP-061 are both outstanding
 *   (`failed_payout_pairs`) and, once paired, under `reconciled_pairs`. Money as decimal strings.
 * - `POST /bank-rec/accounts/:id/failed-payouts/:payoutId/reconcile` and `.../undo` need
 *   bank.reconcile **and** a fresh step-up (T-0436 security review L2), an Idempotency-Key, are
 *   audited, replay with 200, and map module refusals (422, 409 for an undo by someone else).
 * Payout P (600.00, 05/11, failed 09/11) is posted through the connector's own path; it never
 * reached the bank. The statement has two interest lines (04/11, 10/11).
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import { createCompanyBankAccount, importStatement, validateCsvMapping } from '@ledgerforce/bank';
import {
  processPayoutObject,
  setStripeSettings,
  type RetrievedBalanceTransaction,
  type StripeBalanceTransaction,
} from '@ledgerforce/connector-stripe';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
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
const MAPPING = validateCsvMapping(
  JSON.parse(readFileSync(resolve(FIXTURES, 'harbour-csv-mapping.json')).toString('utf8')),
);
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const P = 'po_1T0447HttpP0001';
const NOV = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '04/11/2026,INTEREST,,,1.00,"1.00",202611040201',
    '10/11/2026,INTEREST 2,,,2.00,"3.00",202611100202',
    '',
  ].join('\n'),
);

let f: LedgerFixture;
let api: Api;
let bankAccountId = '';
let statementId = '';
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  accountant: { id: randomUUID(), roles: ['accountant'] },
  accountant2: { id: randomUUID(), roles: ['accountant'] },
  clerk: { id: randomUUID(), roles: ['ar_clerk'] },
};
let keyNo = 0;
const nextKey = () => `failed-payout-${String((keyNo += 1))}`;

function call(method: string, path: string, who: string, o: { key?: string | null } = {}) {
  const c = cookies.get(who);
  const key = o.key === undefined ? (method === 'POST' ? nextKey() : null) : o.key;
  return fetch(`${api.url}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(c ? { cookie: `lf_session=${c}`, 'sec-fetch-site': 'same-origin' } : {}),
      ...(key ? { 'idempotency-key': key } : {}),
    },
    ...(method === 'POST' ? { body: JSON.stringify({ company_id: f.companyId }) } : {}),
  });
}
const json = async <T = Record<string, unknown>>(r: Response): Promise<T> => (await r.json()) as T;

/** Step-up: a new MFA authentication recorded on the same session (as the IdP callback does). */
async function stepUp(who: string) {
  const sessionId = cookies.get(who)?.split('.')[1] ?? '';
  await f.inTenant(
    (trx) =>
      api.sessions?.reauthenticateInTx(trx, sessionId, {
        amr: ['pwd', 'otp'],
        acr: null,
        authTime: new Date(),
      }) ?? Promise.resolve(),
  );
}
const reconcilePath = (payout = P, bank = () => bankAccountId) =>
  `/bank-rec/accounts/${bank()}/failed-payouts/${payout}/reconcile`;
const undoPath = (payout = P) =>
  `/bank-rec/accounts/${bankAccountId}/failed-payouts/${payout}/undo`;
const report = async () => {
  const r = await call(
    'GET',
    `/bank-rec/statements/${statementId}/report?company_id=${f.companyId}&closing_balance=3.00`,
    'accountant',
  );
  expect(r.status).toBe(200);
  return json<{
    balanced: boolean;
    failed_payout_pairs: Record<string, unknown>[];
    reconciled_pairs: Record<string, unknown>[];
  }>(r);
};
const audits = async (action: string) =>
  (
    await f.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM audit.audit_log WHERE tenant_id = $1 AND action = $2',
      [f.tenantId, action],
    )
  ).rows[0]?.n;

const epoch = (d: string) => Date.parse(`${d}T09:00:00Z`) / 1000;
const failedOnOf: Record<string, string> = {};
const entryOf: Record<string, string> = {};
const failureEntryOf: Record<string, string> = {};

/** One charge of `cents` + 10.00 with a 10.00 fee (0.91 GST), and the payout of `cents`. */
function txns(id: string, cents: number): StripeBalanceTransaction[] {
  const gross = cents + 1000;
  return [
    {
      id: `txn_${id}C`,
      type: 'charge',
      amount: gross,
      fee: 1000,
      net: cents,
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
      id: `txn_${id}P`,
      type: 'payout',
      amount: -cents,
      fee: 0,
      net: -cents,
      currency: 'aud',
      fee_details: [],
    },
  ];
}

const centsOf: Record<string, number> = {};
const client = {
  listPayoutBalanceTransactions: (id: string) =>
    Promise.resolve(txns(id.slice(3), centsOf[id] ?? 0)),
  retrieveBalanceTransaction: (txn: string): Promise<RetrievedBalanceTransaction> => {
    const id = `po_${txn.slice(4, -1)}`;
    const cents = centsOf[id] ?? 0;
    return Promise.resolve({
      id: txn,
      type: 'payout_failure',
      amount: cents,
      fee: 0,
      net: cents,
      currency: 'aud',
      fee_details: [],
      created: epoch(failedOnOf[id] ?? '2026-11-30'),
      source: id,
    });
  },
};

function payoutObject(id: string, arrival: string, failed: boolean, trace: string | null) {
  return {
    id,
    object: 'payout',
    amount: centsOf[id],
    arrival_date: epoch(arrival),
    automatic: true,
    balance_transaction: `txn_${id.slice(3)}P`,
    created: epoch(arrival) - 86_400,
    currency: 'aud',
    description: 'STRIPE PAYOUT',
    failure_balance_transaction: failed ? `txn_${id.slice(3)}F` : null,
    failure_code: failed ? 'account_closed' : null,
    failure_message: null,
    livemode: false,
    metadata: {},
    method: 'standard',
    reconciliation_status: 'completed',
    source_type: 'card',
    statement_descriptor: null,
    status: failed ? 'failed' : 'paid',
    trace_id: trace ? { status: 'supported', value: trace } : null,
    type: 'bank_account',
  };
}

async function payout(
  id: string,
  cents: number,
  arrival: string,
  failedOn: string | null,
  trace: string | null = null,
) {
  centsOf[id] = cents;
  if (failedOn) failedOnOf[id] = failedOn;
  const out = await processPayoutObject(
    f.db,
    payoutObject(id, arrival, failedOn !== null, trace),
    {
      mode: 'test',
      payouts: { tenantId: f.tenantId, companyId: f.companyId, client },
      log: () => undefined,
    },
    { stripeEventId: null, via: 'sweep' },
  );
  if (out.kind !== 'payout_posted' && out.kind !== 'payout_failure_posted') {
    throw new Error(`payout ${id}: ${JSON.stringify(out)}`);
  }
  entryOf[id] = out.entryId;
  if (out.kind === 'payout_failure_posted') failureEntryOf[id] = out.failureEntryId;
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000014471');
  await seedBillingCompany(f);
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@failed-payout.test`, who],
    );
    for (const role of p.roles) {
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, p.id, role],
      );
    }
  }
  bankAccountId = await f.inTenant(async (trx) => {
    const party = await trx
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
      .values({ company_id: f.companyId, party_id: party.id, role: 'supplier' })
      .execute();
    await setStripeSettings(trx, f.companyId, {
      clearingAccountId: f.acct['1210'] ?? '',
      feeAccountId: f.acct['6120'] ?? '',
      payoutAccountId: f.acct['1010'] ?? '',
      stripePartyId: party.id,
    });
    return createCompanyBankAccount(trx, kms, f.companyId, {
      name: 'Operating',
      bsb: '062000',
      accountNumber: '12345678',
      accountName: 'Harbour & Co Pty Ltd',
      currency: 'AUD',
      glAccountId: f.acct['1010'] ?? '',
      csvMapping: MAPPING,
    });
  });
  await payout(P, 60000, '2026-11-05', '2026-11-09');
  statementId = await f.inTenant(
    async (trx) =>
      (await importStatement(trx, { bankAccountId, content: NOV, fileName: 'harbour-nov.csv' }))
        .statementId,
  );
  api = await createApi({ databaseUrl: f.tdb.url('lf_app'), sessions: {} });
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
  await (api as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-435: failed Stripe payouts over HTTP [T-0447, T-0446]', () => {
  it('SS-PLAT-435 the report lists P with both entries as decimal strings', async () => {
    const r = await report();
    expect(r.balanced).toBe(true);
    expect(r.failed_payout_pairs).toEqual([
      {
        stripe_payout_id: P,
        failed_on: '2026-11-09',
        amount: '600.0000',
        payout_entry: {
          entry_id: entryOf[P],
          entry_no: expect.any(String) as unknown,
          entry_date: '2026-11-05',
          amount: '600.0000',
        },
        failure_entry: {
          entry_id: failureEntryOf[P],
          entry_no: expect.any(String) as unknown,
          entry_date: '2026-11-09',
          amount: '-600.0000',
        },
      },
    ]);
    expect(r.reconciled_pairs).toEqual([]);
  });

  it('SS-PLAT-435 reconcile needs bank.reconcile (403) and a fresh step-up (401) before anything else', async () => {
    expect((await call('POST', reconcilePath(), 'clerk')).status).toBe(403);
    const stale = await call('POST', reconcilePath(), 'accountant');
    expect(stale.status).toBe(401);
    expect(await json(stale)).toEqual({ error: 'step_up_required', max_age: 300 });
    expect(await f.countEntries()).toBeGreaterThan(0);
    expect((await report()).reconciled_pairs).toEqual([]);
  });

  it('SS-PLAT-435 after step-up: an Idempotency-Key is needed (400); reconciled (201, audited, nothing posted), a replay is 200, refusals are 404/422', async () => {
    await stepUp('accountant');
    expect((await call('POST', reconcilePath(), 'accountant', { key: null })).status).toBe(400);
    const before = await f.countEntries();
    const key = nextKey();
    const r = await call('POST', reconcilePath(), 'accountant', { key });
    expect(r.status).toBe(201);
    const body = await json(r);
    expect(body).toEqual({
      offset_id: expect.any(String) as unknown,
      stripe_payout_id: P,
      payout_entry_id: entryOf[P],
      failure_entry_id: failureEntryOf[P],
      replayed: false,
    });
    expect(await f.countEntries()).toBe(before);
    expect(await audits('bank.failed_payout_pair_reconciled')).toBe(1);
    const again = await call('POST', reconcilePath(), 'accountant');
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual({ ...body, replayed: true });
    const unknown = await call('POST', reconcilePath('po_1T0447NoSuchPay1'), 'accountant');
    expect(unknown.status).toBe(422);
    expect(await json(unknown)).toMatchObject({ error: 'NOT_FOUND' });
    expect((await call('POST', reconcilePath('not-a-payout'), 'accountant')).status).toBe(400);
    expect(
      (
        await call(
          'POST',
          reconcilePath(P, () => randomUUID()),
          'accountant',
        )
      ).status,
    ).toBe(404);
    const rep = await report();
    expect(rep.failed_payout_pairs).toEqual([]);
    expect(rep.reconciled_pairs).toEqual([
      expect.objectContaining({ offset_id: body['offset_id'], stripe_payout_id: P }),
    ]);
  });

  it('SS-PLAT-435 undo needs bank.reconcile and step-up; undone (200, audited); same user replays 200, another gets 409', async () => {
    expect((await call('POST', undoPath(), 'clerk')).status).toBe(403);
    expect((await call('POST', undoPath(), 'accountant2')).status).toBe(401);
    const r = await call('POST', undoPath(), 'accountant');
    expect(r.status).toBe(200);
    const body = await json(r);
    expect(body).toEqual({
      offset_id: expect.any(String) as unknown,
      stripe_payout_id: P,
      payout_entry_id: entryOf[P],
      failure_entry_id: failureEntryOf[P],
      replayed: false,
    });
    expect(await audits('bank.failed_payout_pair_undone')).toBe(1);
    const replay = await call('POST', undoPath(), 'accountant');
    expect(replay.status).toBe(200);
    expect(await json(replay)).toMatchObject({ offset_id: body['offset_id'], replayed: true });
    await stepUp('accountant2');
    const other = await call('POST', undoPath(), 'accountant2');
    expect(other.status).toBe(409);
    expect(await json(other)).toMatchObject({ error: 'NOT_MATCHED' });
    expect((await report()).failed_payout_pairs.map((p) => p['stripe_payout_id'])).toEqual([P]);
  });

  it('SS-PLAT-435 an undo under a completed reconciliation is 422 RECONCILED', async () => {
    expect((await call('POST', reconcilePath(), 'accountant')).status).toBe(201);
    const done = await fetch(`${api.url}/bank-rec/statements/${statementId}/reconciliation`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `lf_session=${cookies.get('accountant') ?? ''}`,
        'sec-fetch-site': 'same-origin',
        'idempotency-key': nextKey(),
      },
      body: JSON.stringify({ company_id: f.companyId, closing_balance: '3.00' }),
    });
    expect(done.status).toBe(201);
    const r = await call('POST', undoPath(), 'accountant');
    expect(r.status).toBe(422);
    expect(await json(r)).toMatchObject({ error: 'RECONCILED' });
  });
});
