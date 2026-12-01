/**
 * SS-PLAT-206..208 — the bills mailbox settings API (T-0237, ADR-0111, RQ-0193, DL-0990..DL-0993)
 * against a real PostgreSQL as lf_app with real sessions, the in-process fake IMAP server behind
 * an injected lookup and transport (the destination guard itself is the production one), and
 * recorded OAuth token responses (no network).
 * - 206: GET lists mailboxes without secrets and the inbound address (full only for managers);
 *   PUT a password mailbox needs settings.setup.manage + step-up + Idempotency-Key, refuses
 *   localhost / private IP literals, supersedes, replays by state, never returns or audits the
 *   password.
 * - 207: Test connection reports the fixed class for password and OAuth mailboxes, read-only;
 *   a host resolving to a private address answers like an unresolvable one (connect_failed, r13
 *   F4) unless the install switch allows it; Tests cannot exhaust the pool (r13 F1: one
 *   connection per Test, at most 2 at once and 1 per company, 429 beyond) and are limited per
 *   company per minute, as are saves (r13 F6).
 * - 219/220 (T-0251, ADR-0117): after a poll the settings show a stored private IP literal as
 *   host_not_allowed, and a name resolving into the private network as connect_failed (no
 *   internal-name oracle, r13 F4), never an address.
 * - 208: create / rotate the inbound address (manage + step-up + key, bound to the replaced
 *   address, audited without the token; the old address stops routing).
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { duplexPair } from 'node:stream';
import {
  guardedImapConnector,
  pollBillsMailbox,
  saveBillsMailbox,
  saveOAuthBillsMailbox,
  type MailboxOAuthConfig,
} from '@ledgerforce/ap';
import { FakeImapServer } from '@ledgerforce/ap/testing/imap';
import { mailgunForward } from '@ledgerforce/ap/testing/mailgun';
import { recordedBody, recordedTokenFetch } from '@ledgerforce/ap/testing/oauth';
import { withTenant } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms, openField } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const TENANT = '01900000-0000-7000-8000-000000023701';
const OTHER_TENANT = '01900000-0000-7000-8000-000000023702';
const DOMAIN = 'in.ledgerforce.example';
const MAILGUN_KEY = 'mailgun-signing-key-for-t0237';
const PASSWORD = 'imap-app-password-1';
const PASSWORD_2 = 'imap-app-password-2';
const OAUTH_REFRESH = 'oauth-refresh-token-from-the-code-exchange';
const MS_ACCESS = String(recordedBody('microsoft_refresh').access_token);
const MS_REFRESH_2 = String(recordedBody('microsoft_refresh').refresh_token);

let f: LedgerFixture;
let api: Api;
let lenient: Api;
let stalled: Api;
let limited: Api;
let common: Parameters<typeof createApi>[0];
/** T-0265: a manager of OTHER_TENANT, its company with an active mailbox, and its session. */
const INTRUDER = randomUUID();
let otherTenantCompany = '';
const tok = recordedTokenFetch();
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  fa: { id: randomUUID(), roles: ['finance_admin'] },
  accountant: { id: randomUUID(), roles: ['accountant'] },
};

const imap = new FakeImapServer({
  user: 'bills@harbour.example',
  pass: PASSWORD,
  folders: { INBOX: { uidValidity: 7, messages: [] } },
});
const outlook = new FakeImapServer({
  user: 'bills@harbour.example',
  pass: 'unused',
  accessToken: MS_ACCESS,
  folders: { INBOX: { uidValidity: 9, messages: [] } },
});
imap.deliver('INBOX', 'Message-ID: <x@paperco.example>\r\nSubject: Invoice\r\n\r\nbody\r\n');

/** DNS as the test sees it: two public names and one that resolves into the private network. */
const DNS: Record<string, string[]> = {
  'imap.harbour.example': ['52.97.10.1'],
  'outlook.office365.com': ['52.97.10.2'],
  'intranet.harbour.example': ['10.0.0.5'],
};
const transportCalls: { address: string; host: string; port: number }[] = [];
const billsMailbox = (allowPrivateHosts: boolean) => ({
  allowPrivateHosts,
  // These tests call Test and PUT many times a minute; the defaults are tested on `limited`.
  limits: { testsPerMinute: 1000, savesPerMinute: 1000 },
  lookup: (host: string) => {
    const a = DNS[host];
    return a
      ? Promise.resolve(a.map((address) => ({ address, family: 4 })))
      : Promise.reject(new Error('ENOTFOUND'));
  },
  transport: (t: { address: string; host: string; port: number }) => {
    transportCalls.push(t);
    if (t.address === '52.97.10.2') return outlook.connect();
    if (t.address === '52.97.10.1' || t.address === '10.0.0.5') return imap.connect();
    return Promise.resolve(duplexPair()[0]);
  },
});

const oauth: MailboxOAuthConfig = {
  redirectUri: 'https://books.harbour.example/api/setup/bills-mailbox/oauth/callback',
  microsoft: { clientId: 'ms-client-id', clientSecret: 'ms-client-secret' },
  fetch: tok.fetch,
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
  const res = await fetch(`${target.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, json: (text ? JSON.parse(text) : null) as never };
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

const BASE = '/setup/bills-mailbox';
const view = (who = 'fa') => call(api, 'GET', `${BASE}?company_id=${f.companyId}`, who);
const save = (extra: Record<string, unknown> = {}, who = 'fa', key: string | null = randomUUID()) =>
  call(
    api,
    'PUT',
    BASE,
    who,
    {
      company_id: f.companyId,
      host: 'imap.harbour.example',
      username: 'bills@harbour.example',
      password: PASSWORD,
      ...extra,
    },
    key,
  );
const test = (target: Api = api, who = 'fa') =>
  call(target, 'POST', `${BASE}/test`, who, { company_id: f.companyId });
const rotate = (addressId: string | null, who = 'fa') =>
  call(api, 'POST', `${BASE}/inbound-address/rotate`, who, {
    company_id: f.companyId,
    address_id: addressId,
  });

const mailboxRows = async () =>
  (
    await f.admin.query<{
      id: string;
      status: string;
      auth_method: string;
      host: string;
      port: number;
      folder: string;
      last_uid: string;
      last_error: string | null;
      last_polled_at: Date | null;
    }>(
      'SELECT id, status, auth_method, host, port, folder, last_uid::text, last_error, last_polled_at FROM app.bill_inbox_mailbox WHERE company_id = $1 ORDER BY created_at, id',
      [f.companyId],
    )
  ).rows;

const audits = async (like: string) =>
  (
    await f.admin.query<{ action: string; entity_type: string; entity_id: string; after: unknown }>(
      'SELECT action, entity_type, entity_id, after FROM audit.audit_log WHERE tenant_id = $1 AND action LIKE $2 ORDER BY id',
      [f.tenantId, like],
    )
  ).rows;

const inbound = async (recipient: string) => {
  const m = mailgunForward({ key: MAILGUN_KEY, recipient });
  const res = await fetch(`${api.url}/webhooks/mailgun/messages.mime`, {
    method: 'POST',
    headers: { 'content-type': m.contentType },
    body: new Uint8Array(m.body),
  });
  return { status: res.status, json: (await res.json()) as unknown };
};

beforeAll(async () => {
  f = await createLedgerFixture(TENANT);
  for (const [who, person] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [person.id, f.tenantId, `${who}@mailbox.test`, who],
    );
    for (const role of person.roles) {
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, person.id, role],
      );
    }
  }
  await withTenant(f.db, OTHER_TENANT, (trx) =>
    trx.insertInto('app.tenant').values({ id: OTHER_TENANT, name: 'Other Pty Ltd' }).execute(),
  );
  common = {
    databaseUrl: f.tdb.url('lf_app'),
    sessions: {},
    kms,
    mailboxOAuth: oauth,
    mailgunInbound: { signingKeys: [MAILGUN_KEY], inboundDomain: DOMAIN },
  };
  api = await createApi({ ...common, billsMailbox: billsMailbox(false) });
  lenient = await createApi({ ...common, billsMailbox: billsMailbox(true) });
  // A small pool and a mail server that never greets (r13 F1).
  stalled = await createApi({
    ...common,
    poolSize: 3,
    billsMailbox: {
      lookup: billsMailbox(false).lookup,
      transport: () => Promise.resolve(duplexPair()[0]),
      commandTimeoutMs: 1_500,
    },
  });
  // Default limits, fast fake server (r13 F6).
  limited = await createApi({
    ...common,
    billsMailbox: { lookup: billsMailbox(false).lookup, transport: billsMailbox(false).transport },
  });
  await login('fa', 30);
  await login('accountant', 1);
  // T-0265: another tenant with a manager, a company and an active password mailbox.
  otherTenantCompany = await withTenant(f.db, OTHER_TENANT, async (trx) => {
    await trx
      .insertInto('app.app_user')
      .values({ id: INTRUDER, email: 'manager@other.test', display_name: 'O', status: 'active' })
      .execute();
    await trx
      .insertInto('app.user_role')
      .values({ user_id: INTRUDER, role: 'finance_admin' })
      .execute();
    const c = await trx
      .insertInto('app.company')
      .values({ name: 'Other Co Pty Ltd', base_currency: 'AUD' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await saveBillsMailbox(trx, kms, c.id, {
      host: 'imap.harbour.example',
      username: 'bills@other-tenant.example',
      password: PASSWORD,
    });
    return c.id;
  });
  if (!api.sessions) throw new Error('sessions not configured');
  cookies.set(
    'intruder',
    await api.sessions.create(OTHER_TENANT, {
      userId: INTRUDER,
      amr: ['pwd', 'otp'],
      acr: null,
      authTime: new Date(Date.now() - 30 * 60 * 1000),
    }),
  );
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (lenient as Api | undefined)?.close();
  await (stalled as Api | undefined)?.close();
  await (limited as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-206: read the settings and save a password mailbox', () => {
  it('SS-PLAT-206 an empty company: no mailbox, no address, what is configured', async () => {
    const r = await view('accountant');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      company_id: f.companyId,
      mailboxes: [],
      inbound_address: null,
      inbound_configured: true,
      oauth_providers: ['microsoft'],
      kms_configured: true,
      allow_private_hosts: false,
    });
    // A GET never creates the address.
    expect(await audits('ap.inbox_address.%')).toEqual([]);
    const other = await call(api, 'GET', `${BASE}?company_id=${OTHER_TENANT}`, 'fa');
    expect(other.status).toBe(404);
    const bad = await call(api, 'GET', `${BASE}?company_id=nope`, 'fa');
    expect(bad.status).toBe(400);
  });

  it('SS-PLAT-206 saving needs settings.setup.manage, a fresh step-up, an Idempotency-Key and valid input', async () => {
    const stale = await save();
    expect(stale.status).toBe(401);
    expect(stale.json).toEqual({ error: 'step_up_required', max_age: 300 });
    const reader = await save({}, 'accountant');
    expect(reader.status).toBe(403);
    expect(reader.json).toMatchObject({ error: 'forbidden', permission: 'settings.setup.manage' });
    await stepUp('fa');
    const noKey = await save({}, 'fa', null);
    expect(noKey.status).toBe(400);
    expect(noKey.json).toEqual({ error: 'idempotency_key_required' });
    for (const extra of [
      { host: 'localhost' },
      { host: '127.0.0.1' },
      { host: '10.0.0.5' },
      { host: '169.254.169.254' },
      { host: 'imap.harbour.example:143' },
      { host: 'imap harbour' },
      { port: 143 },
      { password: '' },
      { password: 'a\r\nb' },
      { username: '' },
      { folder: 'Bills\r\nX' },
      { company_id: 'nope' },
    ]) {
      const r = await save(extra);
      expect(r.status, JSON.stringify(extra)).toBe(400);
      expect(r.text).not.toContain(PASSWORD);
    }
    const other = await save({ company_id: OTHER_TENANT });
    expect(other.status).toBe(404);
    expect(await mailboxRows()).toEqual([]);
  });

  it('SS-PLAT-206 saves at port 993, never returns or audits the password, and a repeat replays', async () => {
    const r = await save({ folder: 'Bills' });
    expect(r.status).toBe(201);
    expect(r.text).not.toContain(PASSWORD);
    const body = r.json as { mailbox: { id: string }; replayed: boolean };
    expect(body.replayed).toBe(false);
    expect(body.mailbox).toMatchObject({
      auth_method: 'password',
      provider: null,
      host: 'imap.harbour.example',
      port: 993,
      username: 'bills@harbour.example',
      folder: 'Bills',
      status: 'active',
      last_polled_at: null,
      last_error: null,
    });
    const rows = await mailboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ port: 993, status: 'active', auth_method: 'password' });
    const again = await save({ folder: 'Bills' });
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ replayed: true, mailbox: { id: body.mailbox.id } });
    expect(await mailboxRows()).toHaveLength(1);
    const all = await audits('PUT %bills-mailbox');
    // The replay is audited as a plain request; only the save describes the mailbox.
    expect(all.map((x) => x.entity_type)).toEqual(['bill_inbox_mailbox', 'request']);
    const a = all.filter((x) => x.entity_type === 'bill_inbox_mailbox');
    expect(a[0]?.entity_type).toBe('bill_inbox_mailbox');
    expect(a[0]?.entity_id).toBe(body.mailbox.id);
    expect(a[0]?.after).toEqual({
      company_id: f.companyId,
      auth_method: 'password',
      host: 'imap.harbour.example',
      username: 'bills@harbour.example',
      folder: 'Bills',
    });
    expect(JSON.stringify(a)).not.toContain(PASSWORD);
  });

  it('SS-PLAT-206 a changed password supersedes the active mailbox; the sealed secret opens to the new one', async () => {
    const r = await save({ folder: 'INBOX', password: PASSWORD_2 });
    expect(r.status).toBe(201);
    const id = (r.json as { mailbox: { id: string } }).mailbox.id;
    const rows = await mailboxRows();
    expect(rows.map((x) => x.status)).toEqual(['superseded', 'active']);
    const sealed = (
      await f.admin.query<{
        password_ct: Buffer;
        password_iv: Buffer;
        password_tag: Buffer;
        password_dek_wrapped: Buffer;
        password_kek_id: string;
        password_enc_version: number;
      }>('SELECT * FROM app.bill_inbox_mailbox WHERE id = $1', [id])
    ).rows[0];
    if (!sealed) throw new Error('no row');
    const open = await openField(
      kms,
      {
        ciphertext: sealed.password_ct,
        iv: sealed.password_iv,
        tag: sealed.password_tag,
        wrappedDek: sealed.password_dek_wrapped,
        keyId: sealed.password_kek_id,
        version: sealed.password_enc_version,
      },
      `lf-field-v1|${f.tenantId}|${f.companyId}|app.bill_inbox_mailbox|${id}|password`,
    );
    expect(open).toBe(PASSWORD_2);
    // Back to the right password for the connection tests below.
    expect((await save({ password: PASSWORD })).status).toBe(201);
  });

  it('SS-PLAT-206 the settings list every mailbox newest first, without any secret', async () => {
    const r = await view('accountant');
    expect(r.status).toBe(200);
    for (const secret of [PASSWORD, PASSWORD_2]) expect(r.text).not.toContain(secret);
    expect(r.text).not.toMatch(/password_|ciphertext|wrapped/);
    const v = r.json as { mailboxes: { status: string; folder: string }[] };
    expect(v.mailboxes.map((m) => [m.status, m.folder])).toEqual([
      ['active', 'INBOX'],
      ['superseded', 'INBOX'],
      ['superseded', 'Bills'],
    ]);
  });
});

describe('SS-PLAT-207: Test connection', () => {
  it('SS-PLAT-207 needs settings.setup.manage and an Idempotency-Key, not a step-up', async () => {
    const reader = await test(api, 'accountant');
    expect(reader.status).toBe(403);
    const noKey = await call(api, 'POST', `${BASE}/test`, 'fa', { company_id: f.companyId }, null);
    expect(noKey.status).toBe(400);
    expect(noKey.json).toEqual({ error: 'idempotency_key_required' });
  });

  it('SS-PLAT-207 tests the active password mailbox read-only at the checked address on 993', async () => {
    const before = await mailboxRows();
    transportCalls.length = 0;
    imap.commands.length = 0;
    const r = await test();
    expect(r.status).toBe(200);
    const active = before.find((m) => m.status === 'active');
    expect(r.json).toEqual({ mailbox_id: active?.id, result: 'ok' });
    expect(transportCalls).toEqual([
      { address: '52.97.10.1', host: 'imap.harbour.example', port: 993 },
    ]);
    expect(imap.commands.map((c) => c.split(' ')[0])).toEqual(['LOGIN', 'EXAMINE', 'LOGOUT']);
    // Nothing ingested, cursor and status untouched (the poller owns them).
    expect(await mailboxRows()).toEqual(before);
    const items = await f.admin.query('SELECT 1 FROM app.bill_inbox_item WHERE tenant_id = $1', [
      f.tenantId,
    ]);
    expect(items.rowCount).toBe(0);
  });

  it('SS-PLAT-207 a wrong password and a missing folder are fixed classes without server text', async () => {
    await stepUp('fa');
    expect((await save({ password: 'wrong-password' })).status).toBe(201);
    const auth = await test();
    expect(auth.json).toMatchObject({ result: 'auth_failed' });
    expect((await save({ password: PASSWORD, folder: 'Nope' })).status).toBe(201);
    const folder = await test();
    expect(folder.json).toMatchObject({ result: 'folder_missing' });
    expect(folder.text).not.toMatch(/NO |BAD /);
    expect((await save({ password: PASSWORD, folder: 'INBOX' })).status).toBe(201);
  });

  it('SS-PLAT-207 a host that resolves into the private network answers like an unresolvable one and nothing connects; the install switch allows it', async () => {
    expect((await save({ host: 'intranet.harbour.example' })).status).toBe(201);
    transportCalls.length = 0;
    const refused = await test();
    expect(refused.status).toBe(200);
    // Security review r13 F4: the same class as a name that does not resolve.
    expect(refused.json).toMatchObject({ result: 'connect_failed' });
    expect(refused.text).not.toContain('10.0.0.5');
    expect(transportCalls).toEqual([]);
    const allowed = await test(lenient);
    expect(allowed.json).toMatchObject({ result: 'ok' });
    expect(transportCalls).toEqual([
      { address: '10.0.0.5', host: 'intranet.harbour.example', port: 993 },
    ]);
    // The lenient install also accepts a private IP literal at save time.
    const literal = await call(lenient, 'PUT', BASE, 'fa', {
      company_id: f.companyId,
      host: '10.0.0.5',
      username: 'bills@harbour.example',
      password: PASSWORD,
    });
    expect(literal.status).toBe(201);
    expect((await save({ host: 'imap.harbour.example' })).status).toBe(201);
  });

  it('SS-PLAT-207 an OAuth mailbox refreshes, keeps a rotated refresh token and signs in at the provider host', async () => {
    await f.inTenant((trx) =>
      saveOAuthBillsMailbox(trx, kms, f.companyId, {
        provider: 'microsoft',
        username: 'bills@harbour.example',
        refreshToken: OAUTH_REFRESH,
      }),
    );
    tok.queue('microsoft_refresh');
    transportCalls.length = 0;
    outlook.commands.length = 0;
    const r = await test();
    expect(r.json).toMatchObject({ result: 'ok' });
    expect(r.text).not.toContain(MS_ACCESS);
    expect(transportCalls).toEqual([
      { address: '52.97.10.2', host: 'outlook.office365.com', port: 993 },
    ]);
    expect(outlook.commands[0]).toMatch(/^AUTHENTICATE XOAUTH2 /);
    const rotated = (
      await f.admin.query<{ secret_rotated_at: Date | null }>(
        `SELECT secret_rotated_at FROM app.bill_inbox_mailbox WHERE company_id = $1 AND status = 'active'`,
        [f.companyId],
      )
    ).rows[0];
    expect(rotated?.secret_rotated_at).not.toBeNull();
    // The next refresh uses the rotated token; a refused grant is auth_failed (Reconnect).
    tok.queue('microsoft_invalid_grant');
    const refused = await test();
    expect(refused.json).toMatchObject({ result: 'auth_failed' });
    expect(tok.seen.at(-1)?.form['refresh_token']).toBe(MS_REFRESH_2);
    const v = await view();
    expect(v.text).not.toContain(OAUTH_REFRESH);
    expect(v.text).not.toContain(MS_REFRESH_2);
    expect((v.json as { mailboxes: unknown[] }).mailboxes[0]).toMatchObject({
      auth_method: 'oauth2',
      provider: 'microsoft',
      host: 'outlook.office365.com',
    });
  });

  it('SS-PLAT-207 without an active mailbox it is 404 NO_MAILBOX', async () => {
    await f.admin.query(
      `UPDATE app.bill_inbox_mailbox SET status = 'disabled' WHERE company_id = $1 AND status = 'active'`,
      [f.companyId],
    );
    const r = await test();
    expect(r.status).toBe(404);
    expect(r.json).toMatchObject({ error: 'NO_MAILBOX' });
  });
});

describe('SS-PLAT-207: Test connection cannot freeze the API (security review r13 F1, F6)', () => {
  it('SS-PLAT-207 SS-PLAT-223 twice poolSize parallel Tests on a stalled server from two tenants: at most 2 run (1 per tenant), the rest are 429, the API keeps answering', async () => {
    // Both companies get an active password mailbox on the (stalled) public server.
    await f.inTenant((trx) =>
      saveBillsMailbox(trx, kms, f.companyId, {
        host: 'imap.harbour.example',
        username: 'bills@harbour.example',
        password: PASSWORD,
      }),
    );
    await f.inTenant((trx) =>
      saveBillsMailbox(trx, kms, f.otherCompanyId, {
        host: 'imap.harbour.example',
        username: 'bills@other.example',
        password: PASSWORD,
      }),
    );
    // Three from this tenant (over its two companies) and three from the other tenant.
    const from = [
      ['fa', f.companyId],
      ['intruder', otherTenantCompany],
      ['fa', f.otherCompanyId],
      ['intruder', otherTenantCompany],
      ['fa', f.companyId],
      ['intruder', otherTenantCompany],
    ] as const;
    const runs = from.map(([who, company]) =>
      call(stalled, 'POST', `${BASE}/test`, who, { company_id: company }),
    );
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    const health = await fetch(`${stalled.url}/health`);
    expect(health.status).toBe(200);
    const v = await call(stalled, 'GET', `${BASE}?company_id=${f.companyId}`, 'fa');
    expect(v.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(1_000);
    const done = await Promise.all(runs);
    expect(done.map((r) => r.status).sort()).toEqual([200, 200, 429, 429, 429, 429]);
    // One Test per tenant ran (T-0265 R3).
    const ranFor = from.filter((_, i) => done[i]?.status === 200).map(([who]) => who);
    expect(ranFor.sort()).toEqual(['fa', 'intruder']);
    for (const r of done.filter((x) => x.status === 200)) {
      expect(r.json).toMatchObject({ result: 'timeout' });
    }
    // r15 I1: all four 429s are the concurrency cap, never a rate limit.
    expect(
      done.filter((x) => x.status === 429).map((x) => (x.json as { error: string }).error),
    ).toEqual(['test_in_progress', 'test_in_progress', 'test_in_progress', 'test_in_progress']);
    for (const r of done.filter((x) => x.status === 429)) {
      expect(r.json).toEqual({ error: 'test_in_progress' });
    }
  }, 60_000);

  it('SS-PLAT-207 per company: the 7th Test and the 7th save within a minute are 429 with Retry-After', async () => {
    for (let i = 0; i < 6; i++) {
      const r = await call(limited, 'POST', `${BASE}/test`, 'fa', { company_id: f.companyId });
      expect(r.status, `test ${String(i)}`).toBe(200);
    }
    const res = await fetch(`${limited.url}${BASE}/test`, {
      method: 'POST',
      headers: {
        'sec-fetch-site': 'same-origin',
        cookie: `lf_session=${cookies.get('fa') ?? ''}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({ company_id: f.companyId }),
    });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await res.json()).toMatchObject({ error: 'rate_limited' });
    // Another company is not affected.
    const other = await call(limited, 'POST', `${BASE}/test`, 'fa', {
      company_id: f.otherCompanyId,
    });
    expect(other.status).toBe(200);
    await stepUp('fa');
    const put = (n: number) =>
      call(limited, 'PUT', BASE, 'fa', {
        company_id: f.companyId,
        host: 'imap.harbour.example',
        username: 'bills@harbour.example',
        password: `${PASSWORD}-${String(n)}`,
      });
    for (let i = 0; i < 6; i++) expect((await put(i)).status, `save ${String(i)}`).toBe(201);
    const seventh = await put(6);
    expect(seventh.status).toBe(429);
    expect(seventh.json).toMatchObject({ error: 'rate_limited' });
    expect(seventh.text).not.toContain(PASSWORD);
  }, 60_000);
});

describe('SS-PLAT-219/220: the settings show what the poller recorded (T-0251)', () => {
  const pollActive = async () => {
    const active = (await mailboxRows()).find((m) => m.status === 'active');
    if (!active) throw new Error('no active mailbox');
    const b = billsMailbox(false);
    transportCalls.length = 0;
    // The production guard with the install switch off, as the worker runs it.
    return pollBillsMailbox(
      f.db,
      {
        kms,
        connector: (m) =>
          guardedImapConnector(m.host, m.port, {
            allowPrivate: false,
            lookup: b.lookup,
            transport: b.transport,
          }),
      },
      { tenantId: f.tenantId, mailboxId: active.id },
    );
  };
  const shown = async () => {
    const r = await view('accountant');
    expect(r.status).toBe(200);
    return {
      r,
      active: (
        r.json as { mailboxes: { status: string; last_error: string | null }[] }
      ).mailboxes.find((m) => m.status === 'active'),
    };
  };

  it('SS-PLAT-219 a private IP literal saved while the install switch was on is shown as host_not_allowed after the poll', async () => {
    const literal = await call(lenient, 'PUT', BASE, 'fa', {
      company_id: f.companyId,
      host: '10.0.0.6',
      username: 'bills@harbour.example',
      password: PASSWORD,
    });
    expect(literal.status).toBe(201);
    expect(await pollActive()).toMatchObject({ status: 'failed', error: 'host_not_allowed' });
    expect(transportCalls).toEqual([]);
    const { active } = await shown();
    expect(active).toMatchObject({ last_error: 'host_not_allowed' });
  });

  it('SS-PLAT-220 a name resolving into the private network is shown as connect_failed, without its address', async () => {
    expect((await save({ host: 'intranet.harbour.example' })).status).toBe(201);
    expect(await pollActive()).toMatchObject({ status: 'failed', error: 'connect_failed' });
    expect(transportCalls).toEqual([]);
    const { r, active } = await shown();
    expect(active).toMatchObject({ last_error: 'connect_failed' });
    // The resolved address never shows (the list may still hold an older typed literal).
    expect(JSON.stringify(active)).not.toContain('10.0.0.5');
    expect(r.text).not.toContain('host_refused');
    expect((await save({ host: 'imap.harbour.example' })).status).toBe(201);
  });
});

describe('SS-PLAT-221 / SS-PLAT-223: Test limits belong to the tenant (T-0265 R1, R3)', () => {
  let fresh: Api;
  beforeAll(async () => {
    // Default limits, fast fake server, a window nobody used yet.
    fresh = await createApi({
      ...common,
      billsMailbox: {
        lookup: billsMailbox(false).lookup,
        transport: billsMailbox(false).transport,
      },
    });
  });
  afterAll(async () => {
    await (fresh as Api | undefined)?.close();
  });

  it('SS-PLAT-221 another tenant naming this company cannot use up its Tests or saves: it gets 404 and the owner still gets 200/201', async () => {
    for (let i = 0; i < 8; i++) {
      const r = await call(fresh, 'POST', `${BASE}/test`, 'intruder', { company_id: f.companyId });
      expect([404, 429], `intruder test ${String(i)}`).toContain(r.status);
    }
    await stepUp('fa');
    const intruderSession = cookies.get('intruder')?.split('.')[1] ?? '';
    await withTenant(
      f.db,
      OTHER_TENANT,
      (trx) =>
        api.sessions?.reauthenticateInTx(trx, intruderSession, {
          amr: ['pwd', 'otp'],
          acr: null,
          authTime: new Date(),
        }) ?? Promise.resolve(),
    );
    for (let i = 0; i < 8; i++) {
      const r = await call(fresh, 'PUT', BASE, 'intruder', {
        company_id: f.companyId,
        host: 'imap.harbour.example',
        username: 'x@harbour.example',
        password: `guess-${String(i)}`,
      });
      expect([404, 429], `intruder save ${String(i)}`).toContain(r.status);
    }
    const mine = await call(fresh, 'POST', `${BASE}/test`, 'fa', { company_id: f.companyId });
    // Not 429: the Test ran (its class depends on the password an earlier test saved).
    expect(mine.status).toBe(200);
    expect(mine.json).toHaveProperty('result');
    const put = await call(fresh, 'PUT', BASE, 'fa', {
      company_id: f.companyId,
      host: 'imap.harbour.example',
      username: 'bills@harbour.example',
      password: PASSWORD,
    });
    expect([200, 201]).toContain(put.status);
  });

  it('SS-PLAT-223 one tenant cannot run two Tests at once, even for two companies; another tenant still can', async () => {
    let releaseServer!: () => void;
    const held = new Promise<void>((r) => {
      releaseServer = r;
    });
    let reached!: () => void;
    const connected = new Promise<void>((r) => {
      reached = r;
    });
    const slow = await createApi({
      ...common,
      billsMailbox: {
        lookup: billsMailbox(false).lookup,
        limits: { testsPerMinute: 1000 },
        transport: async () => {
          reached();
          await held;
          return imap.connect();
        },
      },
    });
    try {
      const first = call(slow, 'POST', `${BASE}/test`, 'fa', { company_id: f.companyId });
      await connected;
      const second = await call(slow, 'POST', `${BASE}/test`, 'fa', {
        company_id: f.otherCompanyId,
      });
      expect(second.status).toBe(429);
      expect(second.json).toEqual({ error: 'test_in_progress' });
      releaseServer();
      expect((await first).status).toBe(200);
      const other = await call(slow, 'POST', `${BASE}/test`, 'intruder', {
        company_id: otherTenantCompany,
      });
      expect(other.status).toBe(200);
    } finally {
      releaseServer();
      await slow.close();
    }
  }, 30_000);
});

describe('SS-PLAT-222: a rotated refresh token is committed before the IMAP part (T-0265 R2)', () => {
  it('SS-PLAT-222 the re-seal succeeds and the request then fails (its audit row cannot be written): the new token is kept and audited', async () => {
    await f.inTenant((trx) =>
      saveOAuthBillsMailbox(trx, kms, f.companyId, {
        provider: 'microsoft',
        username: 'bills@harbour.example',
        refreshToken: OAUTH_REFRESH,
      }),
    );
    const mailboxId = (
      await f.admin.query<{ id: string }>(
        `SELECT id FROM app.bill_inbox_mailbox WHERE company_id = $1 AND status = 'active'`,
        [f.companyId],
      )
    ).rows[0]?.id;
    // When the IMAP part starts, the request's final audit row is made to fail.
    let revoked = false;
    const failing = await createApi({
      ...common,
      billsMailbox: {
        lookup: billsMailbox(false).lookup,
        limits: { testsPerMinute: 1000 },
        transport: async (t: { address: string; host: string; port: number }) => {
          await f.admin.query('REVOKE INSERT ON audit.audit_log FROM lf_app');
          revoked = true;
          return billsMailbox(false).transport(t);
        },
      },
    });
    try {
      tok.queue('microsoft_refresh');
      const r = await call(failing, 'POST', `${BASE}/test`, 'fa', { company_id: f.companyId });
      expect(revoked).toBe(true);
      expect(r.status).toBe(500);
    } finally {
      await f.admin.query('GRANT INSERT ON audit.audit_log TO lf_app');
      await failing.close();
    }
    // The next refresh presents the rotated token, not the one it replaced.
    tok.queue('microsoft_invalid_grant');
    const next = await test();
    expect(next.json).toMatchObject({ result: 'auth_failed' });
    expect(tok.seen.at(-1)?.form['refresh_token']).toBe(MS_REFRESH_2);
    const rows = (await audits('POST /setup/bills-mailbox/test')).filter(
      (a) => a.entity_type === 'bill_inbox_mailbox',
    );
    expect(rows.at(-1)).toMatchObject({
      entity_id: mailboxId,
      after: { refresh_token_rotated: true, commit_point: true },
    });
    expect(JSON.stringify(rows)).not.toContain(MS_REFRESH_2);
  }, 30_000);
});

describe('SS-PLAT-208: show and rotate the inbound address', () => {
  let first = '';
  let firstId = '';

  it('SS-PLAT-208 creating needs settings.setup.manage, a fresh step-up and an Idempotency-Key', async () => {
    await login('fa', 30);
    const stale = await rotate(null);
    expect(stale.status).toBe(401);
    expect(stale.json).toEqual({ error: 'step_up_required', max_age: 300 });
    const reader = await rotate(null, 'accountant');
    expect(reader.status).toBe(403);
    await stepUp('fa');
    const noKey = await call(
      api,
      'POST',
      `${BASE}/inbound-address/rotate`,
      'fa',
      { company_id: f.companyId, address_id: null },
      null,
    );
    expect(noKey.status).toBe(400);
    const bad = await rotate('not-a-uuid');
    expect(bad.status).toBe(400);
  });

  it('SS-PLAT-208 creates the first address; a repeat is a replay; the manager sees it in full, a reader masked', async () => {
    const r = await rotate(null);
    expect(r.status).toBe(201);
    const a = (r.json as { inbound_address: { id: string; address: string; masked: boolean } })
      .inbound_address;
    expect(a.address).toMatch(/^bills-[a-z2-7]{26}@in\.ledgerforce\.example$/);
    expect(a.masked).toBe(false);
    first = a.address;
    firstId = a.id;
    const again = await rotate(null);
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ replayed: true, inbound_address: { address: first } });
    const managerView = await view('fa');
    expect((managerView.json as { inbound_address: unknown }).inbound_address).toMatchObject({
      id: firstId,
      address: first,
      masked: false,
    });
    const readerView = await view('accountant');
    expect(readerView.text).not.toContain(first);
    const masked = (readerView.json as { inbound_address: { address: string; masked: boolean } })
      .inbound_address;
    expect(masked.masked).toBe(true);
    expect(masked.address).toBe(`${first.slice(0, 10)}…@${DOMAIN}`);
  });

  it('SS-PLAT-208 rotating replaces it: the old address stops routing, the new one routes; audited without the token', async () => {
    expect((await inbound(first)).status).toBe(200);
    const r = await rotate(firstId);
    expect(r.status).toBe(201);
    const next = (r.json as { inbound_address: { id: string; address: string } }).inbound_address;
    expect(next.address).not.toBe(first);
    const replay = await rotate(firstId);
    expect(replay.status).toBe(200);
    expect(replay.json).toMatchObject({ replayed: true, inbound_address: { id: next.id } });
    const old = await inbound(first);
    expect(old.status).toBe(406);
    expect(old.json).toEqual({ error: 'unknown_recipient' });
    expect((await inbound(next.address)).status).toBe(200);
    const rows = [
      ...(await audits('ap.inbox_address.%')),
      ...(await audits('POST %rotate')).filter((x) => x.entity_type === 'bill_inbox_address'),
    ];
    expect(rows.map((x) => x.action).sort()).toEqual([
      'POST /setup/bills-mailbox/inbound-address/rotate',
      'POST /setup/bills-mailbox/inbound-address/rotate',
      'ap.inbox_address.created',
      'ap.inbox_address.rotated',
    ]);
    const text = JSON.stringify(rows);
    for (const addr of [first, next.address]) {
      expect(text).not.toContain(addr.slice(6, 32));
    }
  });
});
