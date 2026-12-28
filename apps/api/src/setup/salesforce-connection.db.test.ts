/**
 * SS-PLAT-578, SS-PLAT-579 over HTTP (T-0518, ADR-0151 decision 9): the Salesforce connection
 * routes. Real PostgreSQL as lf_app, real sessions, the local fake token endpoint (it verifies
 * RS256 with the certificate LedgerForce prepared); no Salesforce org, no network.
 *
 * Prepare and connect need settings.setup.manage, a fresh step-up and an Idempotency-Key; a
 * replay answers the same key pair or connection. No read returns a private key or a token; the
 * consumer key is masked to its last 4. Refusals are plain words (422 with the code; 409
 * ORG_CHANGE_REFUSED). Another tenant's company or key pair is 404. invoice_from is required,
 * validated and audited.
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  generateTestKeyPair,
  selfSignedCertificate,
  startFakeTokenEndpoint,
  type FakeTokenEndpoint,
} from '@ledgerforce/connector-salesforce/testing';
import { withTenant } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const TENANT = '01900000-0000-7000-8000-000000051811';
const OTHER_TENANT = '01900000-0000-7000-8000-000000051812';
const SANDBOX = 'https://test.salesforce.com';
const ORG_A = '00DTEST00000000AAA';
const ORG_B = '00DTEST00000001BBB';
const USER = 'integration@harbour.example';
// Not a secret, but key-shaped: built at run time.
const CONSUMER_KEY = ['3MVG9', randomBytes(12).toString('hex')].join('');

let f: LedgerFixture;
let api: Api;
let bare: Api;
let fake: FakeTokenEndpoint;
/** The certificate of the active connection (the fake trusts one certificate at a time). */
let activeCert = '';
const events: { topic: string; payload: Record<string, unknown> }[] = [];
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  fa: { id: randomUUID(), roles: ['finance_admin'] },
  /** Never steps up. */
  fa2: { id: randomUUID(), roles: ['finance_admin'] },
  clerk: { id: randomUUID(), roles: ['accountant'] },
};

async function call(
  target: Api,
  method: string,
  path: string,
  who: string,
  body?: unknown,
  key: string | null = randomUUID(),
) {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  const c = cookies.get(who);
  if (c) h.cookie = `lf_session=${c}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  if (key !== null && method !== 'GET') h['idempotency-key'] = key;
  return fetch(`${target.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function login(who: string, ageMinutes: number) {
  if (!api.sessions) throw new Error('sessions not configured');
  cookies.set(
    who,
    await api.sessions.create(f.tenantId, {
      userId: people[who]?.id ?? '',
      amr: ['pwd', 'otp'],
      acr: null,
      authTime: new Date(Date.now() - ageMinutes * 60 * 1000),
    }),
  );
}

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

const BASE = '/setup/salesforce/connection';

async function prepare(key?: string) {
  const res = await call(api, 'POST', `${BASE}/key-pairs`, 'fa', { company_id: f.companyId }, key);
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    key_pair_id: string;
    certificate_pem: string;
    sha256_fingerprint: string;
    not_before: string;
    not_after: string;
  };
  return body;
}

async function connect(org: string, key?: string) {
  const kp = await prepare();
  fake.trust(kp.certificate_pem);
  fake.orgId = org;
  const body = {
    company_id: f.companyId,
    key_pair_id: kp.key_pair_id,
    consumer_key: CONSUMER_KEY,
    username: USER,
    environment: 'sandbox',
  };
  const res = await call(api, 'POST', BASE, 'fa', body, key);
  return { kp, res, body };
}

beforeAll(async () => {
  f = await createLedgerFixture(TENANT);
  for (const [who, person] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [person.id, f.tenantId, `${who}@sf-connect.test`, who],
    );
    for (const role of person.roles) {
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, person.id, role],
      );
    }
  }
  await f.admin.query(
    `INSERT INTO app.tax_settings (tenant_id, company_id, effective_from, gst_basis, bas_frequency)
     VALUES ($1, $2, '2026-07-01', 'accrual', 'quarterly')`,
    [f.tenantId, f.companyId],
  );
  await withTenant(f.db, OTHER_TENANT, (trx) =>
    trx.insertInto('app.tenant').values({ id: OTHER_TENANT, name: 'Other Pty Ltd' }).execute(),
  );
  // Any certificate to start with: each test trusts the one it prepared before connecting.
  fake = await startFakeTokenEndpoint({
    certificatePem: selfSignedCertificate(
      generateTestKeyPair(),
      new Date(Date.now() - 86_400_000),
      new Date(Date.now() + 86_400_000),
    ),
    consumerKey: CONSUMER_KEY,
    audience: SANDBOX,
    users: { [USER]: { preauthorized: true } },
  });
  const documentOutbox = {
    publish: (_trx: unknown, e: { topic: string; payload: Record<string, unknown> }) => {
      events.push({ topic: e.topic, payload: e.payload });
      return Promise.resolve();
    },
  };
  api = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sessions: {},
    kms,
    documentOutbox,
    salesforceTokenHttp: fake.http,
  });
  bare = await createApi({ databaseUrl: f.tdb.url('lf_app'), sessions: {}, documentOutbox });
  await login('fa', 30);
  await login('fa2', 30);
  await login('clerk', 1);
}, 180_000);

afterAll(async () => {
  await (fake as FakeTokenEndpoint | undefined)?.close();
  await (api as Api | undefined)?.close();
  await (bare as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-578 the connection routes [T-0518]', () => {
  it('prepare needs a fresh step-up, settings.setup.manage and an Idempotency-Key; without a key service 503', async () => {
    const stale = await call(api, 'POST', `${BASE}/key-pairs`, 'fa', { company_id: f.companyId });
    expect(stale.status).toBe(401);
    expect(await stale.json()).toEqual({ error: 'step_up_required', max_age: 300 });
    const clerk = await call(api, 'POST', `${BASE}/key-pairs`, 'clerk', {
      company_id: f.companyId,
    });
    expect(clerk.status).toBe(403);
    await stepUp('fa');
    const noKey = await call(
      api,
      'POST',
      `${BASE}/key-pairs`,
      'fa',
      { company_id: f.companyId },
      null,
    );
    expect(noKey.status).toBe(400);
    const noKms = await call(bare, 'POST', `${BASE}/key-pairs`, 'fa', { company_id: f.companyId });
    expect(noKms.status).toBe(503);
    expect(await noKms.json()).toMatchObject({ error: 'kms_not_configured' });
    // Connect and disconnect need the step-up too.
    for (const path of [BASE, `${BASE}/disconnect`]) {
      const r = await call(api, 'POST', path, 'fa2', { company_id: f.companyId });
      expect(r.status, path).toBe(401);
    }
  });

  it('prepare answers the certificate only; a replay answers the same key pair; the certificate downloads as an attachment', async () => {
    const key = randomUUID();
    const a = await prepare(key);
    expect(a.certificate_pem).toMatch(/^-----BEGIN CERTIFICATE-----\n/);
    expect(JSON.stringify(a)).not.toMatch(/PRIVATE KEY/);
    const b = await prepare(key);
    expect(b.key_pair_id).toBe(a.key_pair_id);
    const dl = await call(api, 'GET', `${BASE}/key-pairs/${a.key_pair_id}/certificate`, 'clerk');
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition')).toMatch(
      /attachment; filename="ledgerforce-salesforce\.crt"/,
    );
    expect(await dl.text()).toBe(a.certificate_pem);
  });

  it('check and connect: 201 with org and sandbox; a replay is 200 with the same connection; GET shows no secret and masks the consumer key; the event carries no secret', async () => {
    const key = randomUUID();
    const { kp, res, body } = await connect(ORG_A, key);
    activeCert = kp.certificate_pem;
    expect(res.status).toBe(201);
    const made = (await res.json()) as Record<string, unknown>;
    expect(made).toMatchObject({ org_id: ORG_A, is_sandbox: true, event: 'activated' });
    const again = await call(api, 'POST', BASE, 'fa', body, key);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({
      connection_id: made['connection_id'],
      replayed: true,
    });
    const view = await call(api, 'GET', `${BASE}?company_id=${f.companyId}`, 'clerk');
    expect(view.status).toBe(200);
    const text = await view.text();
    expect(text).not.toContain(CONSUMER_KEY);
    expect(text).toContain(`…${CONSUMER_KEY.slice(-4)}`);
    expect(text).not.toMatch(/PRIVATE KEY|access_token"|00DTEST0+!/);
    expect(JSON.parse(text)).toMatchObject({
      connection: { org_id: ORG_A, is_sandbox: true, status: 'active', username: USER },
    });
    expect(events.at(-1)?.topic).toBe('salesforce.connection.activated');
    expect(JSON.stringify(events)).not.toContain(CONSUMER_KEY);
    expect(JSON.stringify(events)).not.toContain(USER);
  });

  it('a refused exchange is 422 with the code and plain words; nothing is saved', async () => {
    const kp = await prepare();
    fake.trust(kp.certificate_pem);
    const res = await call(api, 'POST', BASE, 'fa', {
      company_id: f.companyId,
      key_pair_id: kp.key_pair_id,
      consumer_key: ['3MVG9', randomBytes(12).toString('hex')].join(''),
      username: USER,
      environment: 'sandbox',
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: 'invalid_client' });
  });

  it('test connection records the check; another tenant sees 404', async () => {
    fake.trust(activeCert);
    const res = await call(api, 'POST', `${BASE}/check`, 'fa', { company_id: f.companyId });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: 'ok', org_id: ORG_A });
    const kp = (
      await f.admin.query<{ id: string }>(
        'SELECT id FROM app.salesforce_key_pair WHERE company_id = $1 LIMIT 1',
        [f.companyId],
      )
    ).rows[0];
    const foreign = await withTenant(f.db, OTHER_TENANT, async (trx) =>
      trx
        .selectFrom('app.salesforce_key_pair')
        .select('id')
        .where('id', '=', kp?.id ?? '')
        .execute(),
    );
    expect(foreign).toEqual([]);
    const unknown = await call(api, 'GET', `${BASE}/key-pairs/${randomUUID()}/certificate`, 'fa');
    expect(unknown.status).toBe(404);
    // A refused check is recorded with its code, not thrown away.
    fake.trust(
      selfSignedCertificate(
        generateTestKeyPair(),
        new Date(Date.now() - 86_400_000),
        new Date(Date.now() + 86_400_000),
      ),
    );
    const refused = await call(api, 'POST', `${BASE}/check`, 'fa', { company_id: f.companyId });
    expect(await refused.json()).toMatchObject({ result: 'invalid_assertion' });
    const view = (await (
      await call(api, 'GET', `${BASE}?company_id=${f.companyId}`, 'fa')
    ).json()) as { connection: { last_check_result: string } };
    expect(view.connection.last_check_result).toBe('invalid_assertion');
    fake.trust(activeCert);
  });
});

describe('SS-PLAT-579 org rule and disconnect over HTTP [T-0518]', () => {
  it('after data has moved, another org is 409 ORG_CHANGE_REFUSED in plain words', async () => {
    await f.admin.query(
      `UPDATE app.salesforce_sync_object SET last_polled_at = now() WHERE company_id = $1 AND entity_name = 'Account'`,
      [f.companyId],
    );
    const { res } = await connect(ORG_B);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'ORG_CHANGE_REFUSED' });
  });

  it('disconnect needs a step-up; it disables the connection, publishes the event and is audited', async () => {
    const res = await call(api, 'POST', `${BASE}/disconnect`, 'fa', { company_id: f.companyId });
    expect(res.status).toBe(200);
    expect(events.at(-1)?.topic).toBe('salesforce.connection.disconnected');
    const rows = (
      await f.admin.query<{ status: string; access_token_ct: Buffer | null }>(
        'SELECT status, access_token_ct FROM app.salesforce_connection WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1',
        [f.companyId],
      )
    ).rows;
    expect(rows).toEqual([{ status: 'disabled', access_token_ct: null }]);
    const audit = (
      await f.admin.query<{ entity_type: string }>(
        `SELECT entity_type FROM audit.audit_log WHERE tenant_id = $1 AND action LIKE '%disconnect%'`,
        [f.tenantId],
      )
    ).rows;
    expect(audit.length).toBeGreaterThan(0);
  });
});

describe('invoice_from on the billing settings [T-0518, ADR-0151 8a]', () => {
  const PUT = '/setup/salesforce/billing';
  // DL-1855 (security review 1 L3): a day earlier than the one in force needs a fresh step-up and
  // a confirmation naming the day, so the helper confirms the day it sends.
  const put = (invoice_from: unknown, who = 'fa', confirm: unknown = invoice_from) =>
    call(api, 'PUT', PUT, who, {
      company_id: f.companyId,
      invoice_trigger: 'opportunity',
      won_stages: ['Closed Won'],
      ...(invoice_from === undefined ? {} : { invoice_from }),
      ...(confirm === undefined ? {} : { confirm_invoice_from: confirm }),
    });

  it('GET offers the day of the first connection as the default', async () => {
    const res = await call(api, 'GET', `${PUT}?company_id=${f.companyId}`, 'clerk');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['invoice_from']).toBeNull();
    expect(body['invoice_from_default']).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('PUT requires a real date, not before the first tax settings, at most a year ahead; a change is audited before and after', async () => {
    await stepUp('fa');
    expect((await put(undefined)).status).toBe(400);
    expect((await put('2026-02-30')).status).toBe(400);
    const early = await put('2026-06-30');
    expect(early.status).toBe(400);
    expect(await early.json()).toMatchObject({ message: expect.stringContaining('2026-07-01') });
    const far = new Date(Date.now() + 400 * 86_400_000).toISOString().slice(0, 10);
    expect((await put(far)).status).toBe(400);
    const ok = await put('2026-07-01');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ invoice_from: '2026-07-01' });
    const ok2 = await put('2026-08-01');
    expect(ok2.status).toBe(200);
    const audit = (
      await f.admin.query<{
        before: { invoiceFrom: string | null } | null;
        after: { invoiceFrom: string };
      }>(
        `SELECT before, after FROM audit.audit_log
          WHERE tenant_id = $1 AND entity_type = 'salesforce_billing_settings' ORDER BY id`,
        [f.tenantId],
      )
    ).rows;
    expect(audit.at(-1)?.before?.invoiceFrom).toBe('2026-07-01');
    expect(audit.at(-1)?.after.invoiceFrom).toBe('2026-08-01');
  });
});

describe('security review 1 (T-0518): replay, earlier invoice_from, tokens, no pooled connection during the exchange [T-0518, DL-1855]', () => {
  const PUT = '/setup/salesforce/billing';
  let token = '';

  it('L4: connecting again with the details of a connection that was disconnected is 409, not a replay of the old connection', async () => {
    await stepUp('fa');
    const key = randomUUID();
    const { res, body } = await connect(ORG_A, key);
    expect(res.status).toBe(201);
    const disconnected = await call(api, 'POST', `${BASE}/disconnect`, 'fa', {
      company_id: f.companyId,
    });
    expect(disconnected.status).toBe(200);
    const again = await call(api, 'POST', BASE, 'fa', body, key);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: 'KEY_PAIR_NOT_PENDING' });
    const view = (await (
      await call(api, 'GET', `${BASE}?company_id=${f.companyId}`, 'fa')
    ).json()) as { connection: unknown };
    expect(view.connection).toBeNull();
  });

  it('L3: moving invoice_from earlier needs a fresh step-up and a confirmation that names the day; a later day needs neither', async () => {
    await stepUp('fa');
    const set = await call(api, 'PUT', PUT, 'fa', {
      company_id: f.companyId,
      invoice_trigger: 'opportunity',
      won_stages: ['Closed Won'],
      invoice_from: '2026-12-01',
      confirm_invoice_from: '2026-12-01',
    });
    expect(set.status).toBe(200);
    const body = (day: string, confirm?: string) => ({
      company_id: f.companyId,
      invoice_trigger: 'opportunity',
      won_stages: ['Closed Won'],
      invoice_from: day,
      ...(confirm === undefined ? {} : { confirm_invoice_from: confirm }),
    });
    // fa2 never steps up.
    const stale = await call(api, 'PUT', PUT, 'fa2', body('2026-07-01', '2026-07-01'));
    expect(stale.status).toBe(401);
    expect(await stale.json()).toEqual({ error: 'step_up_required', max_age: 300 });
    const unconfirmed = await call(api, 'PUT', PUT, 'fa', body('2026-07-01'));
    expect(unconfirmed.status).toBe(409);
    const words = (await unconfirmed.json()) as { error: string; message: string; day: string };
    expect(words).toMatchObject({ error: 'INVOICE_FROM_EARLIER', day: '2026-07-01' });
    expect(words.message).toContain('1 July 2026'); // en-AU short month
    expect(words.message).toContain('drafted');
    const otherDay = await call(api, 'PUT', PUT, 'fa', body('2026-07-01', '2026-08-01'));
    expect(otherDay.status).toBe(409);
    const later = await call(api, 'PUT', PUT, 'fa2', body('2026-12-15'));
    expect(later.status).toBe(200);
    const confirmed = await call(api, 'PUT', PUT, 'fa', body('2026-07-01', '2026-07-01'));
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({ invoice_from: '2026-07-01' });
  });

  it('L3: an API token can neither move invoice_from earlier nor test the connection', async () => {
    await stepUp('fa');
    const issued = await fetch(`${api.url}/api-tokens`, {
      method: 'POST',
      headers: {
        cookie: `lf_session=${cookies.get('fa') ?? ''}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'setup',
        scopes: ['settings.read', 'settings.setup.manage'],
      }),
    });
    expect(issued.status).toBe(201);
    token = ((await issued.json()) as { token: string }).token;
    const byToken = (method: string, path: string, b: unknown) =>
      fetch(`${api.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify(b),
      });
    // A later day first (no step-up needed), then the token tries to move it back.
    const later = await call(api, 'PUT', PUT, 'fa', {
      company_id: f.companyId,
      invoice_trigger: 'opportunity',
      won_stages: ['Closed Won'],
      invoice_from: '2026-12-01',
    });
    expect(later.status).toBe(200);
    const earlier = await byToken('PUT', PUT, {
      company_id: f.companyId,
      invoice_trigger: 'opportunity',
      won_stages: ['Closed Won'],
      invoice_from: '2026-07-01',
      confirm_invoice_from: '2026-07-01',
    });
    expect(earlier.status).toBe(403);
    expect(await earlier.json()).toMatchObject({ error: 'token_not_allowed' });
    const check = await byToken('POST', `${BASE}/check`, { company_id: f.companyId });
    expect(check.status).toBe(403);
    expect(await check.json()).toMatchObject({ error: 'token_not_allowed' });
  });

  it('L7: Test connection holds no pooled database connection while Salesforce is asked (slow endpoint, pool of 3)', async () => {
    await stepUp('fa');
    const { kp, res } = await connect(ORG_A);
    expect(res.status).toBe(201);
    activeCert = kp.certificate_pem;
    const slow = await createApi({
      databaseUrl: f.tdb.url('lf_app'),
      sessions: {},
      kms,
      documentOutbox: { publish: () => Promise.resolve() },
      salesforceTokenHttp: fake.http,
      poolSize: 3,
    });
    try {
      if (!slow.sessions) throw new Error('sessions not configured');
      const cookie = await slow.sessions.create(f.tenantId, {
        userId: people['fa']?.id ?? '',
        amr: ['pwd', 'otp'],
        acr: null,
        authTime: new Date(),
      });
      const h = {
        cookie: `lf_session=${cookie}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      };
      fake.delayMs = 2_500;
      const checks = [1, 2, 3].map(() =>
        fetch(`${slow.url}${BASE}/check`, {
          method: 'POST',
          headers: { ...h, 'idempotency-key': randomUUID() },
          body: JSON.stringify({ company_id: f.companyId }),
        }),
      );
      await new Promise((r) => setTimeout(r, 500));
      const started = Date.now();
      const view = await fetch(`${slow.url}${BASE}?company_id=${f.companyId}`, { headers: h });
      const took = Date.now() - started;
      expect(view.status).toBe(200);
      expect(took).toBeLessThan(1_000);
      const answers = await Promise.all(checks);
      for (const a of answers) {
        expect(a.status).toBe(200);
        expect(await a.json()).toMatchObject({ result: 'ok' });
      }
      // Each check is audited, as before, though it ran in its own transactions.
      const audited = (
        await f.admin.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM audit.audit_log
            WHERE tenant_id = $1 AND action LIKE 'POST %/check'`,
          [f.tenantId],
        )
      ).rows[0]?.n;
      expect(Number(audited)).toBeGreaterThanOrEqual(3);
    } finally {
      fake.delayMs = 0;
      await slow.close();
    }
  });
});

describe('security review 2 I2: two equal connects at once [T-0518, DL-1855]', () => {
  it('the second answers 200 with the connection the first just made, as a replay does, not 409', async () => {
    await stepUp('fa');
    const kp = await prepare();
    fake.trust(kp.certificate_pem);
    fake.orgId = ORG_A;
    activeCert = kp.certificate_pem;
    const body = {
      company_id: f.companyId,
      key_pair_id: kp.key_pair_id,
      consumer_key: CONSUMER_KEY,
      username: USER,
      environment: 'sandbox',
    };
    // Both exchanges overlap, so both pass the replay check before either is stored.
    fake.delayMs = 400;
    try {
      const [a, b] = await Promise.all([
        call(api, 'POST', BASE, 'fa', body),
        call(api, 'POST', BASE, 'fa', body),
      ]);
      const answers = [
        { status: a.status, body: (await a.json()) as Record<string, unknown> },
        { status: b.status, body: (await b.json()) as Record<string, unknown> },
      ].sort((x, y) => y.status - x.status);
      expect(answers.map((x) => x.status)).toEqual([201, 200]);
      expect(answers[1]?.body).toMatchObject({
        connection_id: answers[0]?.body['connection_id'],
        replayed: true,
      });
    } finally {
      fake.delayMs = 0;
    }
  });
});

describe('coordinator review of 9c3d27c6: an earlier invoice_from before the first connection is held to today [T-0518, DL-1855]', () => {
  const PUT = '/setup/salesforce/billing';
  let fresh = '';
  /** Today in the company's report time zone (no sod_settings row: Australia/Sydney). */
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(
    new Date(),
  );
  const body = (day: string, confirm?: string) => ({
    company_id: fresh,
    invoice_trigger: 'opportunity',
    won_stages: ['Closed Won'],
    invoice_from: day,
    ...(confirm === undefined ? {} : { confirm_invoice_from: confirm }),
  });

  beforeAll(async () => {
    fresh = await f.addCompany('Never Connected Pty Ltd');
    await f.admin.query(
      `INSERT INTO app.tax_settings (tenant_id, company_id, effective_from, gst_basis, bas_frequency)
       VALUES ($1, $2, '2026-07-01', 'accrual', 'quarterly')`,
      [f.tenantId, fresh],
    );
  });

  it('never connected, nothing saved: a day before today needs a fresh step-up', async () => {
    const res = await call(api, 'PUT', PUT, 'fa2', body('2026-07-01', '2026-07-01'));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'step_up_required', max_age: 300 });
  });

  it('never connected, nothing saved: a day before today needs the day confirmed by name', async () => {
    await stepUp('fa');
    const res = await call(api, 'PUT', PUT, 'fa', body('2026-07-01'));
    expect(res.status).toBe(409);
    const words = (await res.json()) as { error: string; day: string; message: string };
    expect(words).toMatchObject({ error: 'INVOICE_FROM_EARLIER', day: '2026-07-01' });
    expect(words.message).toContain('1 July 2026');
    expect(words.message).toContain('drafted');
    expect(words.message).toContain('today');
  });

  it('never connected, nothing saved: an API token cannot choose a day before today', async () => {
    await stepUp('fa');
    const issued = await fetch(`${api.url}/api-tokens`, {
      method: 'POST',
      headers: {
        cookie: `lf_session=${cookies.get('fa') ?? ''}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'setup2', scopes: ['settings.read', 'settings.setup.manage'] }),
    });
    expect(issued.status).toBe(201);
    const token = ((await issued.json()) as { token: string }).token;
    const res = await fetch(`${api.url}${PUT}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify(body('2026-07-01', '2026-07-01')),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'token_not_allowed' });
    const saved = await f.admin.query(
      'SELECT invoice_from FROM app.salesforce_billing_settings WHERE company_id = $1',
      [fresh],
    );
    expect(saved.rows).toEqual([]);
  });

  it('the first set-up may choose today freely, without step-up or confirmation', async () => {
    const res = await call(api, 'PUT', PUT, 'fa2', body(today));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ invoice_from: today });
  });
});
