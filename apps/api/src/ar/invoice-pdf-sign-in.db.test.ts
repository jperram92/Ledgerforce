/**
 * The sign-in round trip of a signed-out click on Salesforce's LF_PDF_Link__c (T-0441, DL-1607,
 * DL-1608, RQ-0250 addendum A2, ADR-0143 amendment 2), against a real PostgreSQL as lf_app and a
 * real OpenID Provider (`oidc-provider`, in-process on 127.0.0.1, as in auth/oidc.db.test.ts).
 *
 * SS-PLAT-429 — a signed-out top-level navigation to /ar/invoices/:id/pdf is sent to sign-in with a
 *   return path the API builds from the two validated ids (the web invoice page); the same answer
 *   for every id (no oracle). Fetches, API clients and requests without Fetch Metadata keep the
 *   401 JSON. After the IdP, the callback lands on that same-origin page even when the IdP returns
 *   by a script-submitted form (cross-site, no Sec-Fetch-User — T-0442 review F-4), and the
 *   "Download PDF" click from that page downloads the PDF. Straight back to the PDF route, the same
 *   cross-site chain would get the not-found 404 (DL-1587) — the reason for the landing page.
 * SS-PLAT-430 — the return path is accepted only as a same-origin relative path (T-0391 review
 *   I-4): the login route refuses anything else with 400 before contacting the IdP; the callback
 *   re-checks the stored value and goes to / for a forged one.
 * SS-PLAT-452 (T-0462, DL-1643, RQ-0250 addendum A3; T-0441 security review L-1, I-1) — the return
 *   path is bound to its login: `lf_return_to` is the SHA-256 of that login's OIDC state followed
 *   by the path, and the callback honours only a value bound to its own state. A cookie planted by
 *   a sibling subdomain (unbound, or bound to the attacker's own login), in any order, cannot
 *   choose the page; a failed callback clears `lf_oidc` and `lf_return_to`.
 *
 * Requests go through node:http: Node's fetch always sends its own `Sec-Fetch-Mode: cors`, so it
 * cannot stand in for a browser navigation (T-0442, RQ-0250 A1-S9).
 */
import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http, { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import Provider from 'oidc-provider';
import { storeInvoiceRendition } from '@ledgerforce/documents';
import {
  createPostedInvoiceFixture,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const CLIENT_ID = 'ledgerforce-test';
const CLIENT_SECRET = randomBytes(24).toString('base64url'); // runtime only, never committed
const MFA = 'urn:ledgerforce:loa:mfa';
const SLUG = 'harbour-pdf';
const SUB = 'sub-lena';

let fx: PostedInvoiceFixture;
let api: Api;
let idp: http.Server;
let issuer: string;
const pdfBytes = new TextEncoder().encode('%PDF-1.7\n% T-0441\n1 0 obj << >> endobj\n%%EOF\n');

/** A browser's click on a link on another site (Salesforce Lightning). */
const CROSS_SITE_CLICK = {
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-user': '?1',
};
/** A navigation started by script: a popup re-navigated, or an IdP's auto-submitted form. */
const CROSS_SITE_SCRIPTED = {
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
};
/** The user's click on "Download PDF" on the LedgerForce invoice page. */
const SAME_ORIGIN_CLICK = {
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-user': '?1',
};

const pdfPath = (invoiceId: string, companyId: string) =>
  `/ar/invoices/${invoiceId}/pdf?company_id=${companyId}`;
const invoicePage = (invoiceId: string, companyId: string) =>
  `/sales/invoices/${invoiceId}?company_id=${companyId}`;
const signInFor = (path: string) => `/sign-in?return_to=${encodeURIComponent(path)}`;

/** GET through node:http with exactly these headers; a WHATWG Response for the asserts. */
function get(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(url.startsWith('http') ? url : `${api.url}${url}`, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) h.append(k, one);
        }
        const status = res.statusCode ?? 0;
        const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
        resolve(new Response(body, { status, headers: h }));
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function setCookie(res: Response, name: string): string | undefined {
  return res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
}
function cookieValue(res: Response, name: string): string | undefined {
  const c = setCookie(res, name);
  if (c === undefined) return undefined;
  const kv = c.split(';')[0] ?? '';
  return kv.slice(kv.indexOf('=') + 1);
}
function cookieAttributes(res: Response, name: string): string[] {
  return (setCookie(res, name) ?? '')
    .split(';')
    .slice(1)
    .map((s) => s.trim().toLowerCase());
}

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
      const i = kv.indexOf('=');
      jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    const location = res.headers.get('location');
    if (!location) throw new Error(`IdP stopped at ${next.pathname} with ${String(res.status)}`);
    next = new URL(location, next);
  }
  throw new Error('IdP redirect loop');
}

/** The `lf_return_to` value of a login (T-0462, DL-1643): SHA-256 of its state, then the path. */
function boundTo(oidcCookie: string, path: string): string {
  const state = decodeURIComponent(oidcCookie).split('.').slice(1).join('.');
  return createHash('sha256').update(state).digest('base64url') + path;
}

/** A login started on the tenant's route; its cookies and the IdP authorization URL. */
async function startLogin(returnTo?: string) {
  const login = await get(
    `/t/${SLUG}/auth/login${returnTo === undefined ? '' : `?return_to=${encodeURIComponent(returnTo)}`}`,
    SAME_ORIGIN_CLICK,
  );
  expect(login.status).toBe(302);
  return {
    oidc: cookieValue(login, 'lf_oidc') ?? '',
    back: cookieValue(login, 'lf_return_to') ?? '',
    authorize: new URL(login.headers.get('location') ?? ''),
  };
}

async function authRequestCount(): Promise<number> {
  const { rows } = await fx.f.admin.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM app.auth_request WHERE tenant_id = $1',
    [fx.f.tenantId],
  );
  return rows[0]?.n ?? -1;
}

beforeAll(async () => {
  fx = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000044101');
  await fx.f.inTenant((trx) =>
    storeInvoiceRendition(trx, {
      companyId: fx.f.companyId,
      invoiceId: fx.invoiceId,
      renderer: { render: async () => pdfBytes },
      sourceEventId: null,
    }),
  );

  idp = http.createServer();
  await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${String((idp.address() as AddressInfo).port)}`;

  await fx.f.admin.query('UPDATE app.tenant SET slug = $2 WHERE id = $1', [fx.f.tenantId, SLUG]);
  const userId = randomUUID();
  await fx.f.admin.query(
    `INSERT INTO app.app_user (id, tenant_id, email, display_name, idp_subject, idp_issuer, status)
     VALUES ($1, $2, 'lena@pdf.test', 'Lena Ortiz', $3, $4, 'active')`,
    [userId, fx.f.tenantId, SUB, issuer],
  );
  await fx.f.admin.query(
    `INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, 'ar_clerk')`,
    [fx.f.tenantId, userId],
  );

  api = await createApi({
    databaseUrl: fx.f.tdb.url('lf_app'),
    sessions: {},
    oidc: { issuer, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, allowInsecureIssuer: true },
  });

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
  idp.on('request', (req, res) => {
    if (req.url?.startsWith('/interaction/')) {
      void provider.interactionFinished(
        req,
        res,
        { login: { accountId: SUB, amr: ['pwd', 'otp'], acr: MFA } },
        { mergeWithLastSubmission: false },
      );
      return;
    }
    handle(req, res);
  });
}, 240_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await new Promise((resolve) => (idp as http.Server | undefined)?.close(resolve) ?? resolve(0));
  await (fx as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-429 a signed-out PDF link goes to sign-in and back to the invoice page [T-0441]', () => {
  it('SS-PLAT-429 a signed-out navigation is sent to sign-in with the invoice page as return path, the same for every id', async () => {
    const unknown = randomUUID();
    for (const [invoiceId, headers] of [
      [fx.invoiceId, CROSS_SITE_CLICK],
      [fx.invoiceId, CROSS_SITE_SCRIPTED],
      [fx.invoiceId, { ...CROSS_SITE_CLICK, cookie: 'lf_session=not-a-session' }],
      [unknown, CROSS_SITE_CLICK],
      [fx.draftId, CROSS_SITE_CLICK],
    ] as const) {
      const r = await get(pdfPath(invoiceId, fx.f.companyId), headers);
      expect(r.status, invoiceId).toBe(303);
      expect(r.headers.get('location'), invoiceId).toBe(
        signInFor(invoicePage(invoiceId, fx.f.companyId)),
      );
      expect(r.headers.get('cache-control'), invoiceId).toBe('no-store');
    }
  });

  it('SS-PLAT-429 fetches, API clients and requests without Fetch Metadata keep the 401 JSON', async () => {
    const path = pdfPath(fx.invoiceId, fx.f.companyId);
    for (const headers of [
      {},
      { accept: 'application/json' },
      { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' },
      { authorization: 'Bearer not-a-token', ...CROSS_SITE_CLICK },
    ]) {
      const r = await get(path, headers);
      expect(r.status, JSON.stringify(headers)).toBe(401);
      expect(r.headers.get('location')).toBeNull();
      expect(r.headers.get('content-type')).toMatch(/^application\/json/);
    }
    // A navigation with an id that is not a UUID gets no redirect: nothing to build a path from.
    const bad = await get(pdfPath('not-a-uuid', fx.f.companyId), CROSS_SITE_CLICK);
    expect(bad.status).toBe(401);
    expect(bad.headers.get('location')).toBeNull();
  });

  it('SS-PLAT-429 sign-in returns to the same-origin invoice page even by a script-submitted IdP form, and the click there downloads the PDF (F-4)', async () => {
    // 1. The Salesforce click while signed out.
    const first = await get(pdfPath(fx.invoiceId, fx.f.companyId), CROSS_SITE_CLICK);
    const signIn = new URL(first.headers.get('location') ?? '', api.url);
    expect(signIn.pathname).toBe('/sign-in');
    const returnTo = signIn.searchParams.get('return_to') ?? '';
    expect(returnTo).toBe(invoicePage(fx.invoiceId, fx.f.companyId));

    // 2. The sign-in page sends the browser to the tenant's login with that return path.
    const login = await get(
      `/t/${SLUG}/auth/login?return_to=${encodeURIComponent(returnTo)}`,
      SAME_ORIGIN_CLICK,
    );
    expect(login.status).toBe(302);
    expect(new URL(login.headers.get('location') ?? '').origin).toBe(issuer);
    expect(cookieAttributes(login, 'lf_return_to')).toEqual(
      expect.arrayContaining(['httponly', 'samesite=lax', 'path=/auth', 'max-age=600']),
    );
    const oidc = cookieValue(login, 'lf_oidc') ?? '';
    const back = cookieValue(login, 'lf_return_to') ?? '';
    expect(decodeURIComponent(back)).toBe(boundTo(oidc, returnTo)); // T-0462: bound to the login

    // 3. The IdP returns by an auto-submitted GET form: cross-site, no user activation.
    const callbackUrl = await authenticateAtIdp(new URL(login.headers.get('location') ?? ''));
    const cb = await get(callbackUrl.href, {
      ...CROSS_SITE_SCRIPTED,
      cookie: `lf_oidc=${oidc}; lf_return_to=${back}`,
    });
    expect(cb.status).toBe(303);
    expect(cb.headers.get('location')).toBe(returnTo); // the same-origin page, not the PDF route
    expect(cookieValue(cb, 'lf_return_to')).toBe(''); // cleared
    const session = cookieValue(cb, 'lf_session') ?? '';
    expect(session.startsWith(`${fx.f.tenantId}.`)).toBe(true);

    // 4. The user clicks "Download PDF" on that page: a same-origin navigation downloads it.
    const pdf = await get(pdfPath(fx.invoiceId, fx.f.companyId), {
      ...SAME_ORIGIN_CLICK,
      cookie: `lf_session=${session}`,
    });
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect(Buffer.from(await pdf.arrayBuffer()).equals(Buffer.from(pdfBytes))).toBe(true);

    // Why not straight back to the PDF: the same cross-site chain without user activation is
    // refused with the not-found 404 by the Fetch Metadata policy (DL-1587, unchanged).
    const direct = await get(pdfPath(fx.invoiceId, fx.f.companyId), {
      ...CROSS_SITE_SCRIPTED,
      cookie: `lf_session=${session}`,
    });
    expect(direct.status).toBe(404);
  });
});

describe('SS-PLAT-430 the return path is only a same-origin relative path (I-4) [T-0441]', () => {
  it('SS-PLAT-430 the login route refuses any other return path with 400, before the IdP and without cookies', async () => {
    const before = await authRequestCount();
    for (const bad of [
      'https://evil.example/',
      '//evil.example/x',
      '///evil.example',
      '/\\evil.example',
      '\\\\evil.example',
      '/%5C/evil.example'.replace('%5C', '\\'),
      'javascript:alert(1)',
      'evil.example',
      ' /sales/invoices',
      '/sales/invoices\n/x',
      '/sales/invoices\t',
      '/sales /invoices',
      '/sales#x',
      '',
      `/${'a'.repeat(512)}`,
    ]) {
      const r = await get(
        `/t/${SLUG}/auth/login?return_to=${encodeURIComponent(bad)}`,
        SAME_ORIGIN_CLICK,
      );
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(await r.json(), JSON.stringify(bad)).toEqual({ error: 'invalid_request' });
      expect(r.headers.get('location'), JSON.stringify(bad)).toBeNull();
      expect(setCookie(r, 'lf_oidc'), JSON.stringify(bad)).toBeUndefined();
      expect(setCookie(r, 'lf_return_to'), JSON.stringify(bad)).toBeUndefined();
    }
    // A repeated parameter is no string: refused too.
    const twice = await get(`/t/${SLUG}/auth/login?return_to=/a&return_to=/b`, SAME_ORIGIN_CLICK);
    expect(twice.status).toBe(400);
    expect(await authRequestCount()).toBe(before);
  });

  it('SS-PLAT-430 the callback re-checks the stored return path: a forged one goes to /', async () => {
    for (const forged of [
      '//evil.example',
      'https://evil.example',
      '/\\evil.example',
      '%2F%2Fevil',
    ]) {
      const login = await get(`/t/${SLUG}/auth/login`, SAME_ORIGIN_CLICK);
      expect(login.status).toBe(302);
      const oidc = cookieValue(login, 'lf_oidc') ?? '';
      const callbackUrl = await authenticateAtIdp(new URL(login.headers.get('location') ?? ''));
      const cb = await get(callbackUrl.href, {
        ...CROSS_SITE_SCRIPTED,
        cookie: `lf_oidc=${oidc}; lf_return_to=${encodeURIComponent(forged)}`,
      });
      expect(cb.status, forged).toBe(303);
      expect(cb.headers.get('location'), forged).toBe('/');
      expect(cookieValue(cb, 'lf_return_to'), forged).toBe('');
    }
  });

  it('SS-PLAT-430 a login without a return path clears an old one and lands on /', async () => {
    const login = await get(`/t/${SLUG}/auth/login`, SAME_ORIGIN_CLICK);
    expect(login.status).toBe(302);
    expect(cookieValue(login, 'lf_return_to')).toBe('');
    const oidc = cookieValue(login, 'lf_oidc') ?? '';
    const callbackUrl = await authenticateAtIdp(new URL(login.headers.get('location') ?? ''));
    const cb = await get(callbackUrl.href, { ...CROSS_SITE_SCRIPTED, cookie: `lf_oidc=${oidc}` });
    expect(cb.status).toBe(303);
    expect(cb.headers.get('location')).toBe('/');
  });
});

describe('SS-PLAT-452 the return path is bound to its login (L-1, I-1) [T-0462]', () => {
  const PLANTED = '/settings/users';

  it('SS-PLAT-452 a planted lf_return_to, unbound or bound to another login, in any order, cannot choose the page', async () => {
    const page = invoicePage(fx.invoiceId, fx.f.companyId);
    // The attacker's own login gives a value bound to the attacker's state.
    const attacker = await startLogin(PLANTED);
    for (const planted of [encodeURIComponent(PLANTED), attacker.back]) {
      for (const order of ['planted-first', 'planted-last'] as const) {
        const victim = await startLogin(page);
        const callbackUrl = await authenticateAtIdp(victim.authorize);
        const jar =
          order === 'planted-first'
            ? `lf_oidc=${victim.oidc}; lf_return_to=${planted}; lf_return_to=${victim.back}`
            : `lf_oidc=${victim.oidc}; lf_return_to=${victim.back}; lf_return_to=${planted}`;
        const cb = await get(callbackUrl.href, { ...CROSS_SITE_SCRIPTED, cookie: jar });
        expect(cb.status, `${planted} ${order}`).toBe(303);
        expect(cb.headers.get('location'), `${planted} ${order}`).toBe(page);
      }
    }
  });

  it('SS-PLAT-452 a login without a return path ignores a planted one and lands on /', async () => {
    const attacker = await startLogin(PLANTED);
    for (const planted of [encodeURIComponent(PLANTED), attacker.back]) {
      const victim = await startLogin();
      expect(victim.back).toBe(''); // cleared at login
      const callbackUrl = await authenticateAtIdp(victim.authorize);
      const cb = await get(callbackUrl.href, {
        ...CROSS_SITE_SCRIPTED,
        cookie: `lf_oidc=${victim.oidc}; lf_return_to=${planted}`,
      });
      expect(cb.status, planted).toBe(303);
      expect(cb.headers.get('location'), planted).toBe('/');
    }
  });

  it('SS-PLAT-452 two different paths bound to the same login are ambiguous: /', async () => {
    const victim = await startLogin('/sales/invoices');
    const other = encodeURIComponent(boundTo(victim.oidc, PLANTED));
    const callbackUrl = await authenticateAtIdp(victim.authorize);
    const cb = await get(callbackUrl.href, {
      ...CROSS_SITE_SCRIPTED,
      cookie: `lf_oidc=${victim.oidc}; lf_return_to=${victim.back}; lf_return_to=${other}`,
    });
    expect(cb.status).toBe(303);
    expect(cb.headers.get('location')).toBe('/');
  });

  it('SS-PLAT-452 a failed callback clears lf_oidc and lf_return_to (I-1)', async () => {
    const victim = await startLogin('/sales/invoices');
    const callbackUrl = await authenticateAtIdp(victim.authorize);
    const wrongState = new URL(callbackUrl);
    wrongState.searchParams.set('state', 'not-the-state');
    for (const url of [wrongState.href, `${api.url}/auth/callback`]) {
      const cb = await get(url, {
        ...CROSS_SITE_SCRIPTED,
        cookie: `lf_oidc=${victim.oidc}; lf_return_to=${victim.back}`,
      });
      expect(cb.status, url).toBe(400);
      for (const name of ['lf_oidc', 'lf_return_to']) {
        expect(cookieValue(cb, name), `${url} ${name}`).toBe('');
        expect(cookieAttributes(cb, name), `${url} ${name}`).toEqual(
          expect.arrayContaining(['path=/auth', 'expires=thu, 01 jan 1970 00:00:00 gmt']),
        );
      }
      expect(setCookie(cb, 'lf_session'), url).toBeUndefined();
    }
  });
});
