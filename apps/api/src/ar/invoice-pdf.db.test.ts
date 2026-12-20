/**
 * GET /ar/invoices/:id/pdf (T-0391, ADR-0143, RQ-0250, DL-1578) against a real PostgreSQL as
 * lf_app: the stored rendition of a posted invoice (app.document_rendition, T-0119) for a user with
 * ar.read, with download headers; the tenant is the session's, never the URL's.
 *
 * SS-PLAT-414 — an ar.read user downloads the stored bytes as an attachment with
 *   application/pdf, nosniff, no-store and a sandbox CSP.
 * SS-PLAT-415 — 401 without a session; 403 without ar.read; the same 404 for another tenant's
 *   invoice (even with that tenant's company id), another company of the same tenant, a draft
 *   and an unknown id; a malformed id or company is 400.
 * SS-PLAT-416 — a hostile invoice prefix (`/"; filename=a.exe;`) cannot add or change a
 *   Content-Disposition parameter (RFC 6266 / 8187; T-0392 review L-3).
 * T-0442 (T-0391 security review, DL-1581, DL-1587, ADR-0143 amendment 1):
 * SS-PLAT-415 — a posted invoice whose PDF is not rendered yet is the same 404 (review I-1).
 * SS-PLAT-419 — a user's click from another site (Salesforce's LF_PDF_Link__c: cross-site,
 *   navigate, document, Sec-Fetch-User ?1) downloads the PDF (review I-2); a scripted cross-site or
 *   same-site navigation (a popup re-navigated from script, no user activation) gets the same 404
 *   as not-found for an existing invoice, so it cannot be used as an existence oracle without user activation (review L-2).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { storeInvoiceRendition, type PdfRenderPort } from '@ledgerforce/documents';
import {
  createPostedInvoiceFixture,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let a: PostedInvoiceFixture;
let b: PostedInvoiceFixture;
/** A third tenant whose posted invoice has no stored rendition yet (review I-1). */
let c: PostedInvoiceFixture;
let api: Api;
const HOSTILE_PREFIX = '/"; filename=a.exe;';
const cookies = new Map<string, string>();
const pdfOf = (label: string) =>
  new TextEncoder().encode(`%PDF-1.7\n% ${label}\n1 0 obj << >> endobj\n%%EOF\n`);

const renderer = (label: string): PdfRenderPort => ({ render: async () => pdfOf(label) });

async function user(fx: PostedInvoiceFixture, who: string, roles: string[]): Promise<string> {
  const id = randomUUID();
  await fx.f.admin.query(
    `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [id, fx.f.tenantId, `${who}@pdf.test`, who],
  );
  for (const role of roles) {
    await fx.f.admin.query(
      'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
      [fx.f.tenantId, id, role],
    );
  }
  return id;
}

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
/**
 * GET through node:http, not fetch(): Node's fetch always sends its own `Sec-Fetch-Mode: cors`, so
 * it cannot stand in for a browser navigation (T-0442). Returns a WHATWG Response for the asserts.
 */
async function get(
  path: string,
  who: string | null,
  fetchMeta: Record<string, string> = SAME_ORIGIN,
): Promise<Response> {
  const session = who ? cookies.get(who) : undefined;
  const headers = session ? { cookie: `lf_session=${session}`, ...fetchMeta } : {};
  return new Promise((resolve, reject) => {
    const req = request(`${api.url}${path}`, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) h.append(k, one);
        }
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0, headers: h }));
      });
    });
    req.on('error', reject);
    req.end();
  });
}
/** What a browser sends for a click on a link on another site (e.g. Salesforce Lightning). */
const CROSS_SITE_CLICK = {
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-user': '?1',
};
/** The same navigation started by script (window.open / location= without user activation). */
const CROSS_SITE_SCRIPTED = {
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
};
const NOT_FOUND_BODY = { error: 'not_found', message: 'invoice PDF not found' };
const pdfPath = (invoiceId: string, companyId: string) =>
  `/ar/invoices/${invoiceId}/pdf?company_id=${companyId}`;

beforeAll(async () => {
  a = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000039101');
  b = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000039102', {
    tdb: a.f.tdb,
    prefix: HOSTILE_PREFIX,
  });
  c = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000044201', { tdb: a.f.tdb });
  for (const [fx, label] of [
    [a, 'tenant A'],
    [b, 'tenant B'],
  ] as const) {
    await fx.f.inTenant((trx) =>
      storeInvoiceRendition(trx, {
        companyId: fx.f.companyId,
        invoiceId: fx.invoiceId,
        renderer: renderer(label),
        sourceEventId: null,
      }),
    );
  }
  const ids = {
    arClerk: await user(a, 'arClerk', ['ar_clerk']),
    sales: await user(a, 'sales', ['sales_user']),
    bClerk: await user(b, 'bClerk', ['ar_clerk']),
    cClerk: await user(c, 'cClerk', ['ar_clerk']),
  };
  api = await createApi({ databaseUrl: a.f.tdb.url('lf_app'), sessions: {} });
  if (!api.sessions) throw new Error('sessions not configured');
  const signedIn = { amr: ['pwd', 'otp'], acr: null, authTime: new Date(Date.now() - 60_000) };
  cookies.set(
    'arClerk',
    await api.sessions.create(a.f.tenantId, { userId: ids.arClerk, ...signedIn }),
  );
  cookies.set('sales', await api.sessions.create(a.f.tenantId, { userId: ids.sales, ...signedIn }));
  cookies.set(
    'bClerk',
    await api.sessions.create(b.f.tenantId, { userId: ids.bClerk, ...signedIn }),
  );
  cookies.set(
    'cClerk',
    await api.sessions.create(c.f.tenantId, { userId: ids.cClerk, ...signedIn }),
  );
}, 240_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (c as PostedInvoiceFixture | undefined)?.f.close();
  await (b as PostedInvoiceFixture | undefined)?.f.close();
  await (a as PostedInvoiceFixture | undefined)?.f.close();
});

describe('T-0391 stored invoice PDF download', () => {
  it('SS-PLAT-414 an ar.read user downloads the stored bytes as an attachment with safe headers', async () => {
    const r = await get(pdfPath(a.invoiceId, a.f.companyId), 'arClerk');
    expect(r.status).toBe(200);
    const body = new Uint8Array(await r.arrayBuffer());
    expect(Buffer.from(body).equals(Buffer.from(pdfOf('tenant A')))).toBe(true);
    expect(r.headers.get('content-type')).toBe('application/pdf');
    expect(r.headers.get('content-length')).toBe(String(body.length));
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
    expect(r.headers.get('content-disposition')).toBe(`attachment; filename="${a.invoiceNo}.pdf"`);
  });

  it('SS-PLAT-415 refuses without a session (401) and without ar.read (403)', async () => {
    expect((await get(pdfPath(a.invoiceId, a.f.companyId), null)).status).toBe(401);
    expect((await get(pdfPath(a.invoiceId, a.f.companyId), 'sales')).status).toBe(403);
  });

  it('SS-PLAT-415 the same 404 across tenants and companies, for a draft and an unknown id', async () => {
    const notFound = async (path: string, who: string) => {
      const r = await get(path, who);
      expect(r.status, path).toBe(404);
      expect(r.headers.get('content-type'), path).toMatch(/^application\/json/);
      expect(await r.json(), path).toEqual({
        error: 'not_found',
        message: 'invoice PDF not found',
      });
    };
    // Tenant A's user asks for tenant B's invoice, with B's own company id: the session decides.
    await notFound(pdfPath(b.invoiceId, b.f.companyId), 'arClerk');
    await notFound(pdfPath(b.invoiceId, a.f.companyId), 'arClerk');
    // And the other way round.
    await notFound(pdfPath(a.invoiceId, a.f.companyId), 'bClerk');
    // Another company of the same tenant.
    await notFound(pdfPath(a.invoiceId, a.f.otherCompanyId), 'arClerk');
    // A draft (no tax invoice, no rendition) and an unknown id.
    await notFound(pdfPath(a.draftId, a.f.companyId), 'arClerk');
    await notFound(pdfPath(randomUUID(), a.f.companyId), 'arClerk');
  });

  it('SS-PLAT-415 a malformed id or company id is 400', async () => {
    expect((await get(pdfPath('not-a-uuid', a.f.companyId), 'arClerk')).status).toBe(400);
    expect((await get(pdfPath(a.invoiceId, 'x'), 'arClerk')).status).toBe(400);
    expect((await get(`/ar/invoices/${a.invoiceId}/pdf`, 'arClerk')).status).toBe(400);
  });

  it('SS-PLAT-416 a hostile invoice prefix cannot add or change Content-Disposition parameters', async () => {
    expect(b.invoiceNo.startsWith(HOSTILE_PREFIX)).toBe(true);
    const r = await get(pdfPath(b.invoiceId, b.f.companyId), 'bClerk');
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer()).equals(Buffer.from(pdfOf('tenant B')))).toBe(true);
    const cd = r.headers.get('content-disposition') ?? '';
    const tail = b.invoiceNo.slice(HOSTILE_PREFIX.length);
    expect(cd).toBe(
      `attachment; filename="___ filename_a.exe_${tail}.pdf"; ` +
        `filename*=UTF-8''_%22%3B%20filename%3Da.exe%3B${tail}.pdf`,
    );
    // Exactly one filename and one filename* parameter; no quote outside the two delimiters.
    expect(cd.match(/filename=/g)).toHaveLength(1);
    expect(cd.match(/filename\*=/g)).toHaveLength(1);
    expect(cd.match(/"/g)).toHaveLength(2);
  });

  it('SS-PLAT-415 a posted invoice whose PDF is not rendered yet is the same 404 (T-0442, I-1)', async () => {
    const rendered = await c.f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.document_rendition WHERE tenant_id = $1`,
      [c.f.tenantId],
    );
    expect(rendered.rows[0]?.n).toBe(0);
    const status = await c.f.admin.query<{ status: string }>(
      'SELECT status FROM app.sales_invoice WHERE id = $1',
      [c.invoiceId],
    );
    expect(status.rows[0]?.status).toBe('posted');
    const r = await get(pdfPath(c.invoiceId, c.f.companyId), 'cClerk');
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual(NOT_FOUND_BODY);
  });

  it('SS-PLAT-419 a user click from another site downloads the PDF (Salesforce link, T-0442, I-2)', async () => {
    const r = await get(pdfPath(a.invoiceId, a.f.companyId), 'arClerk', CROSS_SITE_CLICK);
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer()).equals(Buffer.from(pdfOf('tenant A')))).toBe(true);
    expect(r.headers.get('content-disposition')).toBe(`attachment; filename="${a.invoiceNo}.pdf"`);
    // A browser without Fetch Metadata (or a non-browser client) is not refused.
    expect((await get(pdfPath(a.invoiceId, a.f.companyId), 'arClerk', {})).status).toBe(200);
    // Typed into the address bar or opened from a bookmark.
    expect(
      (await get(pdfPath(a.invoiceId, a.f.companyId), 'arClerk', { 'sec-fetch-site': 'none' }))
        .status,
    ).toBe(200);
  });

  it('SS-PLAT-419 a scripted cross-site popup gets the not-found 404 for an existing invoice (T-0442, L-2)', async () => {
    const probe = async (path: string, meta: Record<string, string>) => {
      const r = await get(path, 'arClerk', meta);
      return {
        status: r.status,
        type: r.headers.get('content-type'),
        disposition: r.headers.get('content-disposition'),
        body: await r.text(),
      };
    };
    const existing = await probe(pdfPath(a.invoiceId, a.f.companyId), CROSS_SITE_SCRIPTED);
    const missing = await probe(pdfPath(randomUUID(), a.f.companyId), CROSS_SITE_SCRIPTED);
    const sameOriginMissing = await probe(pdfPath(randomUUID(), a.f.companyId), SAME_ORIGIN);
    expect(existing.status).toBe(404);
    expect(existing.disposition).toBeNull();
    expect(JSON.parse(existing.body)).toEqual(NOT_FOUND_BODY);
    // Indistinguishable from a real not-found, scripted or not.
    expect(existing).toEqual(missing);
    expect(existing).toEqual(sameOriginMissing);
    // A sibling subdomain is treated like another site.
    expect(
      (
        await probe(pdfPath(a.invoiceId, a.f.companyId), {
          ...CROSS_SITE_SCRIPTED,
          'sec-fetch-site': 'same-site',
        })
      ).status,
    ).toBe(404);
  });
});
