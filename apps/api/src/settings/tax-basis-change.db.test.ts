/**
 * SS-PLAT-548 (T-0499, ADR-0146 Proposed, DL-1763): before a change of GST basis is saved,
 * `GET /setup/tax/basis-change` lists the documents dated before the change and open at it, with
 * the GST the BAS would count twice or never. Against a real PostgreSQL as lf_app.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { post } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings, taxCodeIdOn } from '@ledgerforce/tax';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let f: LedgerFixture;
let api: Api;
let invoice = '';
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  fa: { id: randomUUID(), roles: ['finance_admin'] },
  accountant: { id: randomUUID(), roles: ['accountant'] },
};

const get = (q: string, who = 'fa') =>
  fetch(`${api.url}/setup/tax/basis-change?company_id=${f.companyId}&${q}`, {
    headers: { 'sec-fetch-site': 'same-origin', cookie: `lf_session=${cookies.get(who) ?? ''}` },
  });
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000049904');
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@basis.test`, who],
    );
    for (const role of p.roles)
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, p.id, role],
      );
  }
  const [acme = ''] = await seedBillableCustomers(f, await seedBillingCompany(f), {
    count: 1,
    prefix: 'Basis',
    billDate: '2026-09-01',
  });
  invoice = await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    });
    const gst = (await taxCodeIdOn(trx, f.companyId, 'GST', '2026-09-10')) ?? '';
    return (
      await post(trx, {
        companyId: f.companyId,
        idempotencyKey: 'basis-preview-invoice',
        entryDate: '2026-09-10',
        sourceType: 'ar_invoice',
        lines: [
          { account: { role: 'AR_CONTROL' }, debit: '1100.00', partyId: acme },
          {
            account: { id: f.acct['4110'] ?? '' },
            credit: '1000.00',
            taxCodeId: gst,
            taxAmount: '100.00',
          },
          { account: { role: 'GST_COLLECTED' }, credit: '100.00', taxCodeId: gst },
        ],
      })
    ).entryId;
  });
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
}, 300_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-548: the settings screen can see what a change of GST basis will affect [T-0499]', () => {
  it('a change to cash from 1 October lists the open invoice and the GST total', async () => {
    const r = await get('effective_from=2026-10-01&gst_basis=cash');
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({
      company_id: f.companyId,
      change: { effective_from: '2026-10-01', from_basis: 'accrual', to_basis: 'cash' },
      items: [
        expect.objectContaining({
          entry_id: invoice,
          source_type: 'ar_invoice',
          entry_date: '2026-09-10',
          effect: 'reported_again',
          open_at_change: '1100.0000',
          gst_open_at_change: { '1A': '100.0000', '1B': '0.0000' },
        }),
      ],
      gst_open_at_change: { '1A': '100.0000', '1B': '0.0000' },
    });
  });

  it('the same basis lists nothing; bad parameters are 400; an Accountant is 403', async () => {
    const same = await json(await get('effective_from=2026-10-01&gst_basis=accrual'));
    expect(same).toMatchObject({ change: null, items: [] });
    expect((await get('effective_from=2026-10-15&gst_basis=cash')).status).toBe(400);
    expect((await get('effective_from=2026-10-01&gst_basis=weekly')).status).toBe(400);
    expect((await get('effective_from=2026-10-01&gst_basis=cash', 'accountant')).status).toBe(403);
  });
});
