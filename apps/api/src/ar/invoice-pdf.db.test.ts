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
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { storeInvoiceRendition, type PdfRenderPort } from '@ledgerforce/documents';
import {
  createPostedInvoiceFixture,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let a: PostedInvoiceFixture;
let b: PostedInvoiceFixture;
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

async function get(path: string, who: string | null) {
  const c = who ? cookies.get(who) : undefined;
  return fetch(`${api.url}${path}`, {
    headers: c ? { cookie: `lf_session=${c}`, 'sec-fetch-site': 'same-origin' } : {},
  });
}
const pdfPath = (invoiceId: string, companyId: string) =>
  `/ar/invoices/${invoiceId}/pdf?company_id=${companyId}`;

beforeAll(async () => {
  a = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000039101');
  b = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000039102', {
    tdb: a.f.tdb,
    prefix: HOSTILE_PREFIX,
  });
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
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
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
});
