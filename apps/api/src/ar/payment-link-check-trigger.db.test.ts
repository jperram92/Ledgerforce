/**
 * T-0501 AC-4 (RQ-0265 F9, ADR-0147 item 3, DL-1773): the API asks the worker to check the
 * company's payment links after a change that can make a link already emailed wrong without posting
 * an entry: allocating a receipt later (`POST /ar/receipts/:id/allocations`), and changing the
 * accepted payment methods (`PUT /setup/billing/invoice`). The event is `stripe.payment_link.check`
 * on the company, in the same transaction. A replay, or a save that changes nothing, asks nothing.
 *
 * SS-PLAT-554 (API triggers).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import {
  approveInvoice,
  createDraftInvoice,
  recordReceipt,
  type DocumentEvent,
} from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const CHECK = 'stripe.payment_link.check';
let f: LedgerFixture;
let api: Api;
let invoiceId = '';
let receiptId = '';
const published: DocumentEvent[] = [];
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  arClerk: { id: randomUUID(), roles: ['ar_clerk'] },
  fa: { id: randomUUID(), roles: ['finance_admin'] },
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

const checks = () => published.filter((e) => e.topic === CHECK);

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000055401');
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@plink.test`, who],
    );
    for (const role of p.roles)
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, p.id, role],
      );
  }
  const profiles = await seedBillingCompany(f);
  const [party = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Harbour',
    billDate: '2026-11-01',
  });
  ({ invoiceId, receiptId } = await f.inTenant(async (trx) => {
    const outbox = { publish: async () => {} };
    const d = await createDraftInvoice(
      trx,
      {
        companyId: f.companyId,
        partyId: party,
        issueDate: '2026-11-05',
        lines: [
          {
            productProfileId: profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
            description: 'Professional services',
            quantity: '1',
            unitPrice: '1250.00',
          },
        ],
      },
      { outbox },
    );
    const inv = await approveInvoice(
      trx,
      { companyId: f.companyId, invoiceId: d.invoiceId },
      { outbox },
    );
    const r = await recordReceipt(trx, {
      companyId: f.companyId,
      partyId: party,
      receiptDate: '2026-11-15',
      amount: '400.00',
      method: 'eft',
      depositTo: { accountId: f.acct['1010'] ?? '' },
      idempotencyKey: 'seed-plink',
      allocations: [],
    });
    return { invoiceId: inv.invoiceId, receiptId: r.receiptId };
  }));
  api = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sessions: {},
    documentOutbox: {
      publish: async (_trx, e) => {
        published.push(e);
      },
    },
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
}, 240_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-554 the API asks for a payment-link check after changes that post nothing [T-0501]', () => {
  it('SS-PLAT-554 allocating a receipt later publishes stripe.payment_link.check for the company; a replay does not', async () => {
    published.length = 0;
    const body = {
      company_id: f.companyId,
      invoice_id: invoiceId,
      amount: '400.00',
      allocation_date: '2026-11-15',
    };
    const path = `/ar/receipts/${receiptId}/allocations`;
    expect((await call('POST', path, 'arClerk', body, 'plink-1')).status).toBe(200);
    expect(checks()).toEqual([
      expect.objectContaining({
        companyId: f.companyId,
        aggregateType: 'company',
        aggregateId: f.companyId,
      }),
    ]);
    expect((await call('POST', path, 'arClerk', body, 'plink-1')).status).toBe(200);
    expect(checks()).toHaveLength(1);
  });

  it('SS-PLAT-554 changing the accepted payment methods publishes the check; saving the same methods again does not', async () => {
    published.length = 0;
    const save = (methods: string[], key: string) =>
      call(
        'PUT',
        '/setup/billing/invoice',
        'fa',
        {
          company_id: f.companyId,
          brand_colour: '#0a5c8a',
          default_payment_terms_days: 14,
          accepted_payment_methods: methods,
        },
        key,
      );
    expect((await save(['bank_transfer', 'stripe'], 'm-1')).status).toBe(200);
    expect(checks()).toHaveLength(1);
    expect((await save(['bank_transfer'], 'm-2')).status).toBe(200);
    expect(checks()).toHaveLength(2);
    expect((await save(['bank_transfer'], 'm-3')).status).toBe(200);
    expect(checks()).toHaveLength(2);
  });
});
