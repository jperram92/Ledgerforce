/**
 * SS-PLAT-563 and SS-PLAT-564 (API, T-0499, DL-1786) against a real PostgreSQL as lf_app:
 * - `PUT /setup/tax` answers 422 BASIS_CHANGE_REFUSED, with the plain reason, for a change of GST
 *   basis once the company has a contract (or a coded document, or a recorded BAS); nothing is
 *   written or audited; a frequency change is still saved.
 * - `POST /tax/bas/lodgements` answers 409 BASIS_CHANGED for a period that ends on or after a change
 *   of basis already in the settings; a period before it is recorded (201).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createSingleSupplyContract } from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let f: LedgerFixture;
let api: Api;
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  fa: { id: randomUUID(), roles: ['finance_admin'] },
  accountant: { id: randomUUID(), roles: ['accountant'] },
};

function call(method: string, path: string, who: string, body?: unknown) {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  const cookie = cookies.get(who);
  if (cookie) h.cookie = `lf_session=${cookie}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  if (method !== 'GET') h['idempotency-key'] = ['k', randomUUID()].join('-');
  return fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const rows = async () =>
  (
    await f.admin.query<{ effective_from: string; gst_basis: string; bas_frequency: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, gst_basis, bas_frequency
         FROM app.tax_settings WHERE company_id = $1 ORDER BY effective_from`,
      [f.companyId],
    )
  ).rows.map((r) => [r.effective_from, r.gst_basis, r.bas_frequency]);
const audits = async () =>
  Number(
    (
      await f.admin.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM audit.audit_log
          WHERE entity_type = 'tax_settings' AND tenant_id = $1`,
        [f.tenantId],
      )
    ).rows[0]?.n,
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000049913');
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
  const owner = await f.addUser('owner');
  const profiles = await seedBillingCompany(f);
  const [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Basis',
    billDate: '2026-07-01',
  });
  await f.inTenant(async (trx) => {
    // A change written before anything a BAS reports (allowed), as an earlier version did.
    for (const [effectiveFrom, gstBasis] of [
      ['2026-07-01', 'accrual'],
      ['2026-10-01', 'cash'],
    ] as const)
      await setTaxSettings(trx, {
        companyId: f.companyId,
        effectiveFrom,
        gstBasis,
        basFrequency: 'monthly',
      });
  });
  // Its own transaction: the database checks the settings at commit, with the contract then in.
  await f.inTenant(async (trx) => {
    await createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference: 'BASIS-1',
      contractDate: '2026-11-01',
      knownNet: '10000.00',
      confirmedBy: owner,
      idempotencyKey: 'basis-api-contract',
    });
  });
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

describe('SS-PLAT-563 PUT /setup/tax refuses a change of GST basis [T-0499]', () => {
  it('422 BASIS_CHANGE_REFUSED with the plain reason, nothing written or audited; a frequency change is saved', async () => {
    const before = await audits();
    const r = await call('PUT', '/setup/tax', 'fa', {
      company_id: f.companyId,
      effective_from: '2027-01-01',
      gst_basis: 'accrual',
      bas_frequency: 'monthly',
    });
    expect(r.status).toBe(422);
    const body = await json(r);
    expect(body['error']).toBe('BASIS_CHANGE_REFUSED');
    expect(String(body['message'])).toContain(
      'cannot yet move documents between the cash and accruals methods',
    );
    expect(String(body['message'])).toContain('registered tax or BAS agent');
    expect(await audits()).toBe(before);
    const freq = await call('PUT', '/setup/tax', 'fa', {
      company_id: f.companyId,
      effective_from: '2027-01-01',
      gst_basis: 'cash',
      bas_frequency: 'quarterly',
    });
    expect(freq.status).toBe(200);
    expect(await rows()).toEqual([
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'cash', 'monthly'],
      ['2027-01-01', 'cash', 'quarterly'],
    ]);
  });
});

describe('SS-PLAT-564 POST /tax/bas/lodgements refuses a period after a change of basis [T-0499]', () => {
  it('September records (201); October answers 409 BASIS_CHANGED naming the day', async () => {
    const sep = await call('POST', '/tax/bas/lodgements', 'accountant', {
      company_id: f.companyId,
      from: '2026-09-01',
      to: '2026-09-30',
      lodged_on: '2026-10-21',
    });
    expect(sep.status).toBe(201);
    const oct = await call('POST', '/tax/bas/lodgements', 'accountant', {
      company_id: f.companyId,
      from: '2026-10-01',
      to: '2026-10-31',
      lodged_on: '2026-11-21',
    });
    expect(oct.status).toBe(409);
    const body = await json(oct);
    expect(body['error']).toBe('BASIS_CHANGED');
    expect(String(body['message'])).toContain('1 Oct 2026');
    expect(String(body['message'])).toContain('registered tax or BAS agent');
  });
});
