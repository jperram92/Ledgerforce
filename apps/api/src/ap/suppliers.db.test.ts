/**
 * T-0538 AC-5 on the real routes (SS-PLAT-585, ADR-0153 point 1, DL-1852): suppliers added in
 * LedgerForce, in a company made by POST /companies (createFirstCompany, T-0516), so the domestic
 * supplier profile comes from the real setup. Real PostgreSQL as lf_app, real sessions.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createDb, withTenant, type Database } from '@ledgerforce/db';
import { createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let tdb: TestDatabase;
let db: Kysely<Database>;
let api: Api;
let tenant = '';
let companyId = '';
const cookies = new Map<string, string>();

async function call(method: string, path: string, who: string, body?: unknown, key?: string) {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  const c = cookies.get(who);
  if (c) h.cookie = `lf_session=${c}`;
  if (method !== 'GET') h['idempotency-key'] = key ?? randomUUID();
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  db = createDb(tdb.url('lf_app'), 2);
  api = await createApi({ databaseUrl: tdb.url('lf_app'), sessions: {} });
  tenant = randomUUID();
  const people: Record<string, string> = {};
  await withTenant(db, tenant, async (trx) => {
    await trx.insertInto('app.tenant').values({ id: tenant, name: 'Suppliers tenant' }).execute();
    for (const [name, role] of [
      ['owner', 'owner'],
      ['clerk', 'ap_clerk'],
      ['viewer', 'auditor'],
    ] as const) {
      const id = randomUUID();
      await trx
        .insertInto('app.app_user')
        .values({ id, email: `${name}@suppliers.test`, display_name: name, status: 'active' })
        .execute();
      await trx.insertInto('app.user_role').values({ user_id: id, role }).execute();
      people[name] = id;
    }
  });
  if (!api.sessions) throw new Error('no sessions');
  for (const [name, id] of Object.entries(people)) {
    cookies.set(
      name,
      await api.sessions.create(tenant, {
        userId: id,
        amr: ['pwd', 'otp'],
        acr: 'urn:ledgerforce:loa:mfa',
        authTime: new Date(),
      }),
    );
  }
  const o = await call(
    'GET',
    '/companies/setup-options?fiscal_year_start_month=7&bas_frequency=quarterly',
    'owner',
  );
  const first = (o.body['first_bas_periods'] as { from: string }[])[0]?.from;
  const c = await call('POST', '/companies', 'owner', {
    legal_name: 'Northwind Consulting Pty Ltd',
    trading_name: 'Northwind',
    abn: '51824753556',
    fiscal_year_start_month: 7,
    gst_registered: true,
    gst_basis: 'accrual',
    bas_frequency: 'quarterly',
    first_bas_period_from: first,
  });
  expect(c.status).toBe(201);
  companyId = c.body['company_id'] as string;
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (db as Kysely<Database> | undefined)?.destroy();
  await (tdb as TestDatabase | undefined)?.close();
});

const ADD = () => ({
  company_id: companyId,
  legal_name: 'Bluegum Supplies Pty Ltd',
  trading_name: 'Bluegum',
  abn: '53 004 085 616',
  address: { line1: '1 George St', city: 'Sydney', state: 'NSW', postcode: '2000' },
  remittance_contact: { name: 'Accounts', email: 'accounts@bluegum.example' },
});
let bluegum = '';

describe('SS-PLAT-585 suppliers on the real routes', () => {
  it('SS-PLAT-585 an AP clerk adds a supplier (201, audited); a repeat of the key answers 200 with the same supplier', async () => {
    const key = randomUUID();
    const r = await call('POST', '/suppliers', 'clerk', ADD(), key);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      legal_name: 'Bluegum Supplies Pty Ltd',
      abn: '53004085616',
      abn_missing: false,
      roles: ['supplier'],
      status: 'active',
      posting_profile: 'DOMESTIC_SUPPLIER',
      remittance_contact: { name: 'Accounts', email: 'accounts@bluegum.example' },
      replayed: false,
    });
    bluegum = r.body['id'] as string;
    const again = await call('POST', '/suppliers', 'clerk', ADD(), key);
    expect(again).toMatchObject({ status: 200, body: { id: bluegum, replayed: true } });
    const audit = await tdb.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit.audit_log
        WHERE tenant_id = $1 AND entity_type = 'party' AND entity_id = $2`,
      [tenant, bluegum],
    );
    expect(audit.rows[0]?.n).toBe(1);
  });

  it('SS-PLAT-585 the same ABN answers 409 party_exists with the existing record; a name match can be confirmed', async () => {
    const dup = await call('POST', '/suppliers', 'clerk', {
      ...ADD(),
      legal_name: 'Other Name Pty Ltd',
      confirm_different_business: true,
    });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({
      error: 'party_exists',
      matches: [{ party_id: bluegum, match: 'abn', roles: ['supplier'] }],
    });
    const name = await call('POST', '/suppliers', 'clerk', {
      company_id: companyId,
      legal_name: 'Bluegum',
    });
    expect(name).toMatchObject({ status: 409, body: { matches: [{ match: 'name' }] } });
    const ok = await call('POST', '/suppliers', 'clerk', {
      company_id: companyId,
      legal_name: 'Bluegum',
      confirm_different_business: true,
    });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ abn_missing: true });
    // A division or GST branch with the same ABN: added with a reason, which is shown and audited.
    const branch = await call('POST', '/suppliers', 'clerk', {
      ...ADD(),
      legal_name: 'Bluegum Supplies North',
      same_abn_reason: 'GST branch 001 with its own bank account',
    });
    expect(branch.status).toBe(201);
    expect(branch.body).toMatchObject({
      abn: '53004085616',
      same_abn_reason: 'GST branch 001 with its own bank account',
    });
    const audit = await tdb.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit.audit_log
        WHERE tenant_id = $1 AND after->>'same_abn_reason' = 'GST branch 001 with its own bank account'`,
      [tenant],
    );
    expect(audit.rows[0]?.n).toBe(1);
  });

  it('SS-PLAT-585 refusals: no key 400, bad ABN 422 with the problem, a reader 403, no session 401', async () => {
    const h = { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
    const noKey = await fetch(`${api.url}/suppliers`, {
      method: 'POST',
      headers: { ...h, cookie: `lf_session=${cookies.get('clerk') ?? ''}` },
      body: JSON.stringify(ADD()),
    });
    expect(noKey.status).toBe(400);
    const badAbn = await call('POST', '/suppliers', 'clerk', {
      company_id: companyId,
      legal_name: 'Wrong ABN Co',
      abn: '53 004 085 617',
    });
    expect(badAbn).toMatchObject({
      status: 422,
      body: { error: 'invalid_supplier', problems: [expect.stringMatching(/ABN/)] },
    });
    expect((await call('POST', '/suppliers', 'viewer', ADD())).status).toBe(403);
    expect((await call('GET', `/suppliers?company_id=${companyId}`, 'nobody')).status).toBe(401);
  });

  it('SS-PLAT-585 lists, reads, edits, archives and restores; a reader can list', async () => {
    const list = await call('GET', `/suppliers?company_id=${companyId}`, 'viewer');
    expect(list.status).toBe(200);
    expect((list.body['suppliers'] as { id: string }[]).map((s) => s.id)).toContain(bluegum);
    const edit = await call('PATCH', `/suppliers/${bluegum}`, 'clerk', {
      company_id: companyId,
      trading_name: 'Bluegum Supplies',
    });
    expect(edit).toMatchObject({ status: 200, body: { trading_name: 'Bluegum Supplies' } });
    const arch = await call(
      'POST',
      `/suppliers/${bluegum}/archive?company_id=${companyId}`,
      'clerk',
    );
    expect(arch).toMatchObject({ status: 200, body: { status: 'archived' } });
    const hidden = await call('GET', `/suppliers?company_id=${companyId}`, 'viewer');
    expect((hidden.body['suppliers'] as { id: string }[]).map((s) => s.id)).not.toContain(bluegum);
    const back = await call(
      'POST',
      `/suppliers/${bluegum}/restore?company_id=${companyId}`,
      'clerk',
    );
    expect(back).toMatchObject({ status: 200, body: { status: 'active' } });
    const status = await call(
      'GET',
      `/suppliers/${bluegum}/bank-status?company_id=${companyId}`,
      'clerk',
    );
    expect(status).toMatchObject({ status: 200, body: { state: 'none', last3: null } });
    expect(
      (await call('GET', `/suppliers/${randomUUID()}?company_id=${companyId}`, 'viewer')).status,
    ).toBe(404);
  });

  it('SS-PLAT-585 a customer gets the supplier role instead of a second record', async () => {
    const id = await withTenant(db, tenant, async (trx) => {
      const p = await trx
        .insertInto('app.party')
        .values({ company_id: companyId, legal_name: 'Acme Retail Pty Ltd' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('app.party_role')
        .values({ company_id: companyId, party_id: p.id, role: 'customer' })
        .execute();
      return p.id;
    });
    // Not without the person confirming the record shown to them.
    const unconfirmed = await call('POST', `/suppliers/${id}/supplier-role`, 'clerk', {
      company_id: companyId,
    });
    expect(unconfirmed).toMatchObject({ status: 422, body: { error: 'confirm_record' } });
    const r = await call('POST', `/suppliers/${id}/supplier-role`, 'clerk', {
      company_id: companyId,
      confirm_legal_name: 'Acme Retail Pty Ltd',
    });
    expect(r).toMatchObject({
      status: 200,
      body: { id, roles: ['customer', 'supplier'], posting_profile: 'DOMESTIC_SUPPLIER' },
    });
  });
});
