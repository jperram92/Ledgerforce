/**
 * POST /companies and GET /companies/setup-options over HTTP (T-0516, SS-PLAT-574, SS-PLAT-575,
 * ADR-0150, DL-1820, DL-1821). The Owner of a tenant with no company creates it: permission
 * settings.company.create (Owner only), step-up within 300 s, Idempotency-Key (201 new, 200 replay,
 * 422 the same key with other answers), audited; a second company is 409 COMPANY_LIMIT, also when
 * two requests race. The invoice series the company starts with can still be changed (billing
 * settings, before the first number). Another tenant sees nothing.
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { createDb, withTenant, type Database } from '@ledgerforce/db';
import { createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let tdb: TestDatabase;
let db: Kysely<Database>;
let api: Api;
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);

interface Person {
  id: string;
  tenant: string;
  cookie: string;
}

async function tenantWith(roles: Record<string, string>): Promise<Record<string, Person>> {
  const tenant = randomUUID();
  const people: Record<string, Person> = {};
  await withTenant(db, tenant, async (trx) => {
    await trx
      .insertInto('app.tenant')
      .values({ id: tenant, name: `T ${tenant}` })
      .execute();
    for (const [name, role] of Object.entries(roles)) {
      const id = randomUUID();
      await trx
        .insertInto('app.app_user')
        .values({ id, email: `${name}@${tenant}.test`, display_name: name, status: 'active' })
        .execute();
      await trx.insertInto('app.user_role').values({ user_id: id, role }).execute();
      people[name] = { id, tenant, cookie: '' };
    }
  });
  for (const p of Object.values(people)) p.cookie = await session(p, new Date());
  return people;
}

async function session(p: Pick<Person, 'id' | 'tenant'>, authTime: Date): Promise<string> {
  if (!api.sessions) throw new Error('no sessions');
  return api.sessions.create(p.tenant, {
    userId: p.id,
    amr: ['pwd', 'otp'],
    acr: 'urn:ledgerforce:loa:mfa',
    authTime,
  });
}

async function call(
  method: string,
  path: string,
  who: Pick<Person, 'cookie'>,
  body?: unknown,
  key: string | null = randomUUID(),
) {
  const h: Record<string, string> = {
    'sec-fetch-site': 'same-origin',
    cookie: `lf_session=${who.cookie}`,
  };
  if (method !== 'GET' && key !== null) h['idempotency-key'] = key;
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

/** The answers, with the first BAS period the server offers first (the current one). */
async function answers(owner: Person, over: Record<string, unknown> = {}) {
  const o = await call(
    'GET',
    '/companies/setup-options?fiscal_year_start_month=7&bas_frequency=quarterly',
    owner,
  );
  expect(o.status).toBe(200);
  const first = (o.body['first_bas_periods'] as { from: string }[])[0]?.from;
  return {
    legal_name: 'Harbour Co Pty Ltd',
    trading_name: 'Harbour Co',
    abn: '51824753556',
    fiscal_year_start_month: 7,
    gst_registered: true,
    gst_basis: 'accrual',
    bas_frequency: 'quarterly',
    first_bas_period_from: first,
    ...over,
  };
}

const count = async (tenant: string, table: string) =>
  (
    await tdb.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`,
      [tenant],
    )
  ).rows[0]?.n;

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  db = createDb(tdb.url('lf_app'), 2);
  api = await createApi({ databaseUrl: tdb.url('lf_app'), sessions: {}, kms });
});
afterAll(async () => {
  await api?.close();
  await db?.destroy();
  await tdb?.close();
});

describe('SS-PLAT-574 POST /companies [T-0516]', () => {
  it('the Owner creates the first company: 201, everything set up, audited; GET /companies lists it', async () => {
    const { owner } = await tenantWith({ owner: 'owner' });
    const o = owner as Person;
    expect((await call('GET', '/companies', o)).body).toEqual([]);
    const opts = await call(
      'GET',
      '/companies/setup-options?fiscal_year_start_month=7&bas_frequency=quarterly',
      o,
    );
    expect(opts.body).toMatchObject({
      can_create: true,
      has_company: false,
      fiscal_year: { start: expect.stringMatching(/-07-01$/) as unknown },
    });
    const body = await answers(o);
    const r = await call('POST', '/companies', o, body);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      replayed: false,
      name: 'Harbour Co',
      legal_name: 'Harbour Co Pty Ltd',
      abn: '51824753556',
      base_currency: 'AUD',
      gst_basis: 'accrual',
      bas_frequency: 'quarterly',
      first_bas_period: { from: body.first_bas_period_from },
      wizard_steps_complete: [1, 2, 3],
    });
    const id = r.body['company_id'] as string;
    expect((await call('GET', '/companies', o)).body).toEqual([
      { id, name: 'Harbour Co', base_currency: 'AUD' },
    ]);
    const audit = await tdb.admin.query<{ action: string; actor_user_id: string; after: unknown }>(
      `SELECT action, actor_user_id::text, after FROM audit.audit_log
        WHERE tenant_id = $1 AND entity_type = 'company' AND entity_id = $2`,
      [o.tenant, id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.actor_user_id).toBe(o.id);
    const wizard = await call(
      'GET',
      `/setup/wizard?company_id=${id}&as_of=${String(opts.body['today'])}`,
      o,
    );
    expect(wizard.status).toBe(200);
    expect(
      (wizard.body['steps'] as { step: number; status: string }[])
        .filter((s) => s.status === 'complete')
        .map((s) => s.step),
    ).toEqual([1, 2, 3]);
  });

  it('replay: the same key and answers give 200 and the same body; other answers under it are 422', async () => {
    const { owner } = await tenantWith({ owner: 'owner' });
    const o = owner as Person;
    const key = randomUUID();
    const body = await answers(o);
    const first = await call('POST', '/companies', o, body, key);
    expect(first.status).toBe(201);
    const again = await call('POST', '/companies', o, body, key);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...first.body, replayed: true });
    const other = await call('POST', '/companies', o, { ...body, gst_basis: 'cash' }, key);
    expect(other.status).toBe(422);
    expect(other.body['error']).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await count(o.tenant, 'app.company')).toBe(1);
  });

  it('SS-PLAT-575 a second company is 409 COMPANY_LIMIT; two racing requests give one 201 and one 409', async () => {
    const { owner } = await tenantWith({ owner: 'owner' });
    const o = owner as Person;
    expect((await call('POST', '/companies', o, await answers(o))).status).toBe(201);
    const second = await call('POST', '/companies', o, await answers(o));
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ error: 'COMPANY_LIMIT' });
    expect(String(second.body['message'])).toMatch(/already has its company/);

    const race = (await tenantWith({ owner: 'owner' })).owner as Person;
    const body = await answers(race);
    const results = await Promise.all([
      call('POST', '/companies', race, body),
      call('POST', '/companies', race, body),
    ]);
    expect(results.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(await count(race.tenant, 'app.company')).toBe(1);
  });

  it('only the Owner, with a fresh step-up and an Idempotency-Key', async () => {
    const people = await tenantWith({ owner: 'owner', fa: 'finance_admin', auditor: 'auditor' });
    const o = people['owner'] as Person;
    const body = await answers(o);
    for (const who of ['fa', 'auditor']) {
      const r = await call('POST', '/companies', people[who] as Person, body);
      expect(r.status).toBe(403);
    }
    const fa = await call(
      'GET',
      '/companies/setup-options?fiscal_year_start_month=7&bas_frequency=quarterly',
      people['fa'] as Person,
    );
    expect(fa.body).toMatchObject({ can_create: false, has_company: false });
    const stale = { cookie: await session(o, new Date(Date.now() - 3_600_000)) };
    const s = await call('POST', '/companies', stale, body);
    expect(s.status).toBe(401);
    expect(s.body['error']).toBe('step_up_required');
    const noKey = await call('POST', '/companies', o, body, null);
    expect(noKey.status).toBe(400);
    expect(await count(o.tenant, 'app.company')).toBe(0);
  });

  it('refuses bad answers with 422 in plain words and writes nothing', async () => {
    const { owner } = await tenantWith({ owner: 'owner' });
    const o = owner as Person;
    const base = await answers(o);
    const cases: [Record<string, unknown>, string][] = [
      [{ abn: '74625118903' }, 'INVALID_ABN'],
      [{ gst_registered: false }, 'NOT_GST_REGISTERED'],
      [{ gst_basis: undefined }, 'INVALID_COMPANY'],
      [{ first_bas_period_from: '2099-01-01' }, 'INVALID_FIRST_BAS_PERIOD'],
      [{ fiscal_year_start_month: 0 }, 'INVALID_COMPANY'],
    ];
    for (const [over, code] of cases) {
      const r = await call('POST', '/companies', o, { ...base, ...over });
      expect(r.status, code).toBe(422);
      expect(r.body['error']).toBe(code);
      expect(typeof r.body['message']).toBe('string');
    }
    expect(await count(o.tenant, 'app.company')).toBe(0);
    expect(await count(o.tenant, 'app.tax_settings')).toBe(0);
  });

  it('the invoice series the company starts with can still be changed before the first number', async () => {
    const { owner } = await tenantWith({ owner: 'owner' });
    const o = owner as Person;
    const r = await call('POST', '/companies', o, await answers(o));
    const id = r.body['company_id'] as string;
    const s = await call('PUT', '/setup/billing/series', o, {
      company_id: id,
      code: 'ar_invoice_document',
      prefix: 'HC-',
      pad_width: 5,
    });
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ changed: true, series: { prefix: 'HC-' } });
  });

  it('another tenant sees neither the company nor its creation', async () => {
    const a = (await tenantWith({ owner: 'owner' })).owner as Person;
    const b = (await tenantWith({ owner: 'owner' })).owner as Person;
    const r = await call('POST', '/companies', a, await answers(a));
    const id = r.body['company_id'] as string;
    expect((await call('GET', '/companies', b)).body).toEqual([]);
    expect((await call('GET', `/setup/company?company_id=${id}`, b)).status).toBe(404);
    const opts = await call(
      'GET',
      '/companies/setup-options?fiscal_year_start_month=7&bas_frequency=quarterly',
      b,
    );
    expect(opts.body).toMatchObject({ has_company: false, can_create: true });
  });
});
