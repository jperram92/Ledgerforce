/**
 * SS-PLAT-577 — a fresh self-hosted install to a nil BAS, end to end (T-0516, ADR-0150, DL-1822).
 * Nothing is inserted by hand: every step is the product's own path, as lf_app under RLS.
 *
 *  1. First start: `runSetup` (apps/worker, as the install runs it) migrates the database, creates
 *     the tenant and invites the Owner at the identity provider (a FakeIdp account admin).
 *  2. The Owner signs in for the first time through a real OpenID Provider (`oidc-provider`,
 *     in-process, as auth/oidc.db.test.ts), with MFA: the invitation completes, a session starts.
 *  3. `GET /companies` is empty; `POST /companies` creates the company (monthly BAS, the first BAS
 *     period being last month, so that it has ended and can be recorded today).
 *  4. A bank account (`POST /setup/bank-accounts`) and the billing settings (the invoice series
 *     the owner chooses, `PUT /setup/billing/series`).
 *  5. Small-team mode (`POST /sod/settings`), then a manual journal (owner's capital paid into the
 *     bank) created, submitted, approved with the recorded small-team exception, and posted
 *     through `/manual-journals`.
 *  6. Last month's bank statement imported (`POST /bank-rec/accounts/:id/statements`, OFX). The
 *     fee line becomes a transaction and is matched (`POST /bank-rec/lines/:id/transaction`).
 *  7. Last month's BAS prepared (`GET /tax/bas/single-supply`): every label is nil; it is recorded
 *     as lodged today (`POST /tax/bas/lodgements`).
 *  8. The trial balance (`GET /gl/trial-balance`) balances: debits equal credits.
 *
 * Known limit, carried to the report (not hidden): the deposit line cannot be matched to the
 * manual journal already posted, because the matcher's candidates are customer receipts, supplier
 * payment batches and Stripe payouts only (packages/modules/bank/src/matching.ts). The test
 * asserts it stays unmatched. T-0518 to T-0520 extend this journey with Salesforce.
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import http, { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import Provider from 'oidc-provider';
import { createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { ledgerOutbox } from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSetup, type IdentityAdmin } from '../../../worker/src/setup/setup.ts';
import { createApi, type Api } from '../app.ts';

const CLIENT_ID = 'ledgerforce-test';
const CLIENT_SECRET = randomBytes(24).toString('base64url'); // runtime only, never committed
const MFA = 'urn:ledgerforce:loa:mfa';
const SLUG = 'harbour-first';

/** The identity provider's account admin, as setup drives it (no real Keycloak). */
class FakeIdp implements IdentityAdmin {
  readonly users = new Map<string, string>();
  ensureUser(u: { email: string; displayName: string }) {
    const key = u.email.toLowerCase();
    const existing = this.users.get(key);
    if (existing) return Promise.resolve({ subject: existing, created: false });
    const subject = `kc-${String(this.users.size + 1)}`;
    this.users.set(key, subject);
    return Promise.resolve({ subject, created: true });
  }
  setOneTimePassword() {
    return Promise.resolve();
  }
}

let tdb: TestDatabase;
let api: Api;
let outbox: OutboxHarness;
let idpServer: http.Server;
let issuer = '';
let tenantId = '';
let cookie = '';
const fakeIdp = new FakeIdp();
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);

/** GET through node:http with exactly these headers (a browser navigation; see oidc tests). */
function navigate(url: string, headers: Record<string, string>): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers))
          for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) h.append(k, one);
        const status = res.statusCode ?? 0;
        resolve(
          new Response(status === 204 ? null : Buffer.concat(chunks), { status, headers: h }),
        );
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const cookieValue = (res: Response, name: string) => {
  const c = res.headers.getSetCookie().find((x) => x.startsWith(`${name}=`));
  const kv = c?.split(';')[0] ?? '';
  return c === undefined ? undefined : kv.slice(kv.indexOf('=') + 1);
};

/** Drives the IdP (cookie jar, manual redirects) until it redirects back to the API. */
async function authenticateAtIdp(authorize: URL): Promise<URL> {
  const jar = new Map<string, string>();
  let next = authorize;
  for (let hop = 0; hop < 10; hop++) {
    if (next.origin === new URL(api.url).origin) return next;
    const res = await fetch(next, {
      redirect: 'manual',
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    for (const c of res.headers.getSetCookie()) {
      const kv = c.split(';')[0] ?? '';
      jar.set(kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1));
    }
    const location = res.headers.get('location');
    if (!location) throw new Error(`IdP stopped at ${next.pathname} with ${String(res.status)}`);
    next = new URL(location, next);
  }
  throw new Error('IdP redirect loop');
}

async function call(method: string, path: string, body?: unknown) {
  const h: Record<string, string> = {
    'sec-fetch-site': 'same-origin',
    cookie: `lf_session=${cookie}`,
  };
  if (method !== 'GET') h['idempotency-key'] = `e2e-${randomUUID()}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, body: (text ? JSON.parse(text) : null) as Record<string, unknown> };
}

/** `call`, expecting `status`; the body otherwise in the failure message. */
async function ok<T = Record<string, unknown>>(
  status: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const r = await call(method, path, body);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.body)}`).toBe(status);
  return r.body as T;
}

const addMonths = (ym: string, n: number) => {
  const [y, m] = ym.split('-').map((x) => Number.parseInt(x, 10)) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${String(d.getUTCFullYear())}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

/** A two-line OFX statement for the bank account (format as packages/modules/bank/fixtures). */
const ofx = (month: string) => {
  const d = month.replace('-', '');
  return [
    'OFXHEADER:100',
    'DATA:OFXSGML',
    'VERSION:102',
    'SECURITY:NONE',
    'ENCODING:USASCII',
    'CHARSET:1252',
    'COMPRESSION:NONE',
    'OLDFILEUID:NONE',
    'NEWFILEUID:NONE',
    '',
    '<OFX><BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS><STMTRS>',
    '<CURDEF>AUD<BANKACCTFROM><BANKID>062000<ACCTID>12345678<ACCTTYPE>CHECKING</BANKACCTFROM>',
    `<BANKTRANLIST><DTSTART>${d}01<DTEND>${d}28`,
    `<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>${d}15<TRNAMT>1000.00<FITID>${d}0001<NAME>Capital from owner</STMTTRN>`,
    `<STMTTRN><TRNTYPE>FEE<DTPOSTED>${d}20<TRNAMT>-10.00<FITID>${d}0002<NAME>Account fee</STMTTRN>`,
    '</BANKTRANLIST><LEDGERBAL><BALAMT>990.00',
    `<DTASOF>${d}28</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`,
    '',
  ].join('\n');
};

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: false });
  idpServer = http.createServer();
  await new Promise<void>((r) => idpServer.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${String((idpServer.address() as AddressInfo).port)}`;

  // 1. First start, as the install runs it.
  const out: string[] = [];
  const setup = await runSetup(
    {
      migratorUrl: tdb.url('lf_migrator'),
      appUrl: tdb.url('lf_app'),
      publicUrl: 'http://ledgerforce.localhost:8080',
      issuer,
      tenant: { slug: SLUG, name: 'Harbour Co' },
      owner: { email: 'owner@harbour.test', displayName: 'Olivia Owner' },
    },
    fakeIdp,
    (l) => out.push(l),
  );
  expect(setup.kind).toBe('provisioned');
  tenantId = setup.tenantId;

  outbox = await createOutboxHarness(tdb);
  api = await createApi({
    databaseUrl: tdb.url('lf_app'),
    sessions: {},
    kms,
    postingOutbox: ledgerOutbox(await outbox.startRuntime()),
    oidc: { issuer, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, allowInsecureIssuer: true },
  });
  const subject = fakeIdp.users.get('owner@harbour.test') ?? '';
  const provider = new Provider(issuer, {
    clients: [
      {
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uris: [`${api.url}/auth/callback`],
      },
    ],
    features: { devInteractions: { enabled: false } },
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    acrValues: [MFA],
    claims: { openid: ['sub', 'acr', 'amr', 'auth_time'] },
    findAccount: (_ctx, sub) => ({ accountId: sub, claims: () => ({ sub }) }),
    loadExistingGrant: async (ctx) => {
      const clientId = ctx.oidc.client?.clientId;
      const accountId = ctx.oidc.session?.accountId;
      if (!clientId || !accountId) return undefined;
      const grant = new ctx.oidc.provider.Grant({ clientId, accountId });
      grant.addOIDCScope('openid');
      await grant.save();
      return grant;
    },
  });
  const handle = provider.callback();
  idpServer.on('request', (req, res) => {
    if (req.url?.startsWith('/interaction/')) {
      void provider.interactionFinished(
        req,
        res,
        { login: { accountId: subject, amr: ['pwd', 'otp'], acr: MFA } },
        { mergeWithLastSubmission: false },
      );
      return;
    }
    handle(req, res);
  });
}, 300_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (outbox as OutboxHarness | undefined)?.close();
  await new Promise((r) => (idpServer as http.Server | undefined)?.close(r) ?? r(0));
  await (tdb as TestDatabase | undefined)?.close();
});

describe('SS-PLAT-577 a fresh install to a nil BAS, through the product only [T-0516]', () => {
  it('SS-PLAT-577 setup, first sign-in, company, bank, billing, journal, statement, nil BAS, trial balance', async () => {
    // 2. The Owner's first sign-in completes the invitation.
    const click = {
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      'sec-fetch-user': '?1',
    };
    const login = await navigate(`${api.url}/t/${SLUG}/auth/login`, click);
    expect(login.status).toBe(302);
    const oidc = cookieValue(login, 'lf_oidc') ?? '';
    const back = await authenticateAtIdp(new URL(login.headers.get('location') ?? ''));
    const cb = await navigate(back.href, { ...click, cookie: `lf_oidc=${oidc}` });
    expect(cb.status).toBe(303);
    cookie = cookieValue(cb, 'lf_session') ?? '';
    expect(cookie.startsWith(`${tenantId}.`)).toBe(true);
    expect(
      (
        await tdb.admin.query<{ status: string }>(
          `SELECT status FROM app.app_user WHERE tenant_id = $1`,
          [tenantId],
        )
      ).rows,
    ).toEqual([{ status: 'active' }]);

    // 3. No company yet; the Owner creates it. Monthly BAS; the financial year starts two months
    //    before this month, so last month is in it and is offered as the first BAS period.
    expect(await ok(200, 'GET', '/companies')).toEqual([]);
    const probe = await ok<{ today: string }>(200, 'GET', '/companies/setup-options');
    const thisMonth = probe.today.slice(0, 7);
    const lastMonth = addMonths(thisMonth, -1);
    const startMonth = Number.parseInt(addMonths(thisMonth, -2).slice(5, 7), 10);
    const options = await ok<{ first_bas_periods: { from: string; to: string }[] }>(
      200,
      'GET',
      `/companies/setup-options?fiscal_year_start_month=${String(startMonth)}&bas_frequency=monthly`,
    );
    const period = options.first_bas_periods.find((p) => p.from === `${lastMonth}-01`);
    expect(period).toBeDefined();
    const from = period?.from ?? '';
    const to = period?.to ?? '';
    const company = await ok<{ company_id: string; first_bas_period: unknown }>(
      201,
      'POST',
      '/companies',
      {
        legal_name: 'Harbour Co Pty Ltd',
        trading_name: 'Harbour Co',
        abn: '51824753556',
        fiscal_year_start_month: startMonth,
        gst_registered: true,
        gst_basis: 'accrual',
        bas_frequency: 'monthly',
        first_bas_period_from: from,
      },
    );
    const co = company.company_id;
    expect(company.first_bas_period).toEqual({ from, to });

    // 4. Bank account and billing settings.
    const bank = await ok<{ gl_accounts: { id: string; code: string }[] }>(
      200,
      'GET',
      `/setup/bank-accounts?company_id=${co}`,
    );
    const bankGl = bank.gl_accounts.find((g) => g.code === '1010')?.id;
    const added = await ok<{ account: { id: string } } & { id?: string }>(
      201,
      'POST',
      '/setup/bank-accounts',
      {
        company_id: co,
        gl_account_id: bankGl,
        name: 'Operating account',
        bsb: '062-000',
        account_number: '12345678',
        account_name: 'Harbour Co Pty Ltd',
        currency: 'AUD',
        statement_timezone: 'Australia/Sydney',
      },
    );
    const bankAccountId = added.account?.id ?? added.id ?? '';
    expect(bankAccountId).toMatch(/^[0-9a-f-]{36}$/);
    const series = await ok<{ series: { prefix: string }; changed: boolean }>(
      200,
      'PUT',
      '/setup/billing/series',
      { company_id: co, code: 'ar_invoice_document', prefix: 'HC-', pad_width: 5 },
    );
    expect(series).toMatchObject({ series: { prefix: 'HC-' }, changed: true });

    // 5. Small-team mode, then the owner's capital through a manual journal.
    await ok(201, 'POST', '/sod/settings', {
      reason: 'One-person company; the outside accountant reviews monthly',
      small_team_mode: true,
    });
    const chart = await ok<{ accounts: { id: string; code: string; company_id: string }[] }>(
      200,
      'GET',
      '/accounts',
    );
    const acct = (code: string) =>
      chart.accounts.find((a) => a.code === code && a.company_id === co)?.id ?? '';
    const journal = await ok<{ id: string }>(201, 'POST', '/manual-journals', {
      company_id: co,
      entry_date: `${lastMonth}-15`,
      memo: 'Capital paid in by the owner',
      lines: [
        { account_id: acct('1010'), debit: '1000.00' },
        { account_id: acct('3000'), credit: '1000.00' },
      ],
    });
    await ok(200, 'POST', `/manual-journals/${journal.id}/submit`, {});
    await ok(200, 'POST', `/manual-journals/${journal.id}/approve`, {
      sod_exception: { reason: 'Sole director; reviewed by the outside accountant monthly' },
    });
    const posted = await ok<{ status: string }>(
      200,
      'POST',
      `/manual-journals/${journal.id}/post`,
      {},
    );
    expect(posted.status).toBe('posted');

    // 6. Last month's statement; the fee line becomes a transaction and is matched.
    const imp = await ok<{ statement_id: string; lines_created: number }>(
      201,
      'POST',
      `/bank-rec/accounts/${bankAccountId}/statements`,
      {
        company_id: co,
        file_name: `harbour-${lastMonth}.ofx`,
        format: 'ofx',
        content_base64: Buffer.from(ofx(lastMonth)).toString('base64'),
      },
    );
    expect(imp.lines_created).toBe(2);
    const lines = async () =>
      (
        await ok<{ lines: { id: string; amount: string; match: unknown }[] }>(
          200,
          'GET',
          `/bank-rec/accounts/${bankAccountId}/lines?company_id=${co}`,
        )
      ).lines;
    const fee = (await lines()).find((l) => /^-10\.0+$/.test(l.amount));
    const tx = await ok<{ entry_id: string }>(
      201,
      'POST',
      `/bank-rec/lines/${fee?.id ?? ''}/transaction`,
      {
        company_id: co,
        memo: 'Account fee',
        lines: [{ account_id: acct('6110'), amount: '10.00' }],
      },
    );
    expect(tx.entry_id).toMatch(/^[0-9a-f-]{36}$/);
    const after = await lines();
    expect(after.find((l) => /^-10\.0+$/.test(l.amount))?.match).toMatchObject({
      journal_entry_id: tx.entry_id,
    });
    // The known limit (see the header): the deposit cannot be matched to the posted journal.
    expect(after.find((l) => /^1000\.0+$/.test(l.amount))?.match).toBeNull();

    // 7. Last month's BAS is nil, and is recorded as lodged today.
    const bas = await ok<{ labels: Record<string, unknown>; basis: string }>(
      200,
      'GET',
      `/tax/bas/single-supply?company_id=${co}&from=${from}&to=${to}`,
    );
    expect(bas.basis).toBe('accrual');
    const amounts = JSON.stringify(bas.labels).match(/"-?\d+(\.\d+)?"/g) ?? [];
    expect(amounts.length).toBeGreaterThan(0);
    for (const a of amounts) expect(a, JSON.stringify(bas.labels)).toMatch(/^"0(\.0+)?"$/);
    const lodged = await ok<{ from: string; to: string; lodged_on: string }>(
      201,
      'POST',
      '/tax/bas/lodgements',
      { company_id: co, from, to, lodged_on: probe.today },
    );
    expect(lodged).toMatchObject({ from, to, lodged_on: probe.today });

    // 8. The trial balance balances.
    const tb = await ok<{ total_debit: string; total_credit: string }>(
      200,
      'GET',
      `/gl/trial-balance?company_id=${co}&to=${to}`,
    );
    expect(tb.total_debit).toBe(tb.total_credit);
    // Net balances: bank 990.00 and fees 10.00 debit, owner's capital 1,000.00 credit.
    expect(tb.total_debit).toMatch(/^1000\.0+$/);
  }, 240_000);
});
