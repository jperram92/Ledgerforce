/**
 * T-0470 AC-3a (T-0461 re-review I-4, DL-1670; RQ-0256 F6, DL-1686, ADR-0143 amendment 3):
 * GET /ar/invoices/:id/pdf — and so Salesforce's LF_PDF_Link__c, a deep link to it — applies the
 * email's rule. A stored PDF whose printed remittance account is no longer in force, or a legacy
 * one whose account is unknown, is not served: 409 `pdf_outdated`, no PDF bytes, and a reissue is
 * requested in the request's (committed) transaction. Once the render job has stored the next
 * version, the download serves it. Real PostgreSQL as lf_app.
 *
 * SS-PLAT-490 — after the designated account is replaced, the download and the Salesforce link click
 *   get 409 with no PDF and a committed reissue request; after the reissue they get the new PDF
 *   printing the new account; a legacy rendition is 409 too; without a document outbox it is still
 *   409 and nothing fails.
 */
import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import type { DocumentOutbox } from '@ledgerforce/ar';
import {
  CUSTOMER_INVOICE,
  INVOICE_PDF_REQUESTED,
  storeInvoiceRendition,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import {
  addRemittanceAccounts,
  createPostedInvoiceFixture,
  designateRemittanceAccount,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
let a: PostedInvoiceFixture;
let legacy: PostedInvoiceFixture;
let aud2 = '';
let api: Api;
let bare: Api;
const cookies = new Map<string, string>();

/** A fake renderer whose PDF carries the BSB its HTML prints. */
const renderer: PdfRenderPort = {
  render: async (html: string) => {
    const bsb = /06[23]-000/.exec(html)?.[0] ?? 'no-bsb';
    return new TextEncoder().encode(`%PDF-1.7\n${bsb}\n%%EOF`);
  },
};

/** Records each publish in a table through the request's own transaction (so only commits count). */
const outbox: DocumentOutbox = {
  publish: async (trx, e) => {
    await sql`INSERT INTO public.t0470_published (tenant_id, topic, aggregate_id, party_id)
              VALUES (current_setting('app.tenant_id')::uuid, ${e.topic}, ${e.aggregateId}::uuid,
                      ${String(e.payload['partyId'] ?? '')})`.execute(trx);
  },
};
const published = async (fx: PostedInvoiceFixture) =>
  (
    await fx.f.admin.query<{ topic: string; aggregate_id: string; party_id: string }>(
      `SELECT topic, aggregate_id, party_id FROM public.t0470_published WHERE tenant_id = $1`,
      [fx.f.tenantId],
    )
  ).rows;

async function user(fx: PostedInvoiceFixture, who: string): Promise<string> {
  const id = randomUUID();
  await fx.f.admin.query(
    `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [id, fx.f.tenantId, `${who}@pdf470.test`, who],
  );
  await fx.f.admin.query(
    `INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, 'ar_clerk')`,
    [fx.f.tenantId, id],
  );
  return id;
}

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
/** A user's click on LF_PDF_Link__c in Salesforce Lightning (T-0442). */
const CROSS_SITE_CLICK = {
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-user': '?1',
};

async function get(
  on: Api,
  path: string,
  who: string,
  fetchMeta: Record<string, string> = SAME_ORIGIN,
): Promise<Response> {
  const headers = { cookie: `lf_session=${cookies.get(who) ?? ''}`, ...fetchMeta };
  return new Promise((resolve, reject) => {
    const req = request(`${on.url}${path}`, { headers }, (res) => {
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
/** The path of `invoicePdfLink` (packages/connectors/salesforce, ADR-0143): lower-case ids. */
const pdfPath = (fx: PostedInvoiceFixture) =>
  `/ar/invoices/${fx.invoiceId.toLowerCase()}/pdf?company_id=${fx.f.companyId.toLowerCase()}`;

const store = (fx: PostedInvoiceFixture) =>
  fx.f.inTenant((trx) =>
    storeInvoiceRendition(trx, {
      companyId: fx.f.companyId,
      invoiceId: fx.invoiceId,
      renderer,
      sourceEventId: null,
      kms,
    }),
  );

beforeAll(async () => {
  a = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000470301');
  legacy = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000470302', {
    tdb: a.f.tdb,
  });
  await a.f.admin.query(
    `CREATE TABLE public.t0470_published (tenant_id uuid, topic text, aggregate_id uuid, party_id text);
     GRANT INSERT ON public.t0470_published TO lf_app;`,
  );
  ({ aud2 } = await addRemittanceAccounts(a, kms));
  await store(a);
  const content = Buffer.from('%PDF-1.7\nlegacy 062-000\n%%EOF');
  await legacy.f.inTenant((trx) =>
    trx
      .insertInto('app.document_rendition')
      .values({
        company_id: legacy.f.companyId,
        document_type: CUSTOMER_INVOICE,
        document_id: legacy.invoiceId,
        file_name: 'legacy.pdf',
        content_type: 'application/pdf',
        size_bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        content,
        source_event_id: null,
      })
      .execute(),
  );
  const ids = { clerk: await user(a, 'clerk'), legacyClerk: await user(legacy, 'legacyClerk') };
  api = await createApi({
    databaseUrl: a.f.tdb.url('lf_app'),
    sessions: {},
    documentOutbox: outbox,
  });
  bare = await createApi({ databaseUrl: a.f.tdb.url('lf_app'), sessions: {} });
  if (!api.sessions) throw new Error('sessions not configured');
  const signedIn = { amr: ['pwd', 'otp'], acr: null, authTime: new Date(Date.now() - 60_000) };
  cookies.set('clerk', await api.sessions.create(a.f.tenantId, { userId: ids.clerk, ...signedIn }));
  cookies.set(
    'legacyClerk',
    await api.sessions.create(legacy.f.tenantId, { userId: ids.legacyClerk, ...signedIn }),
  );
}, 240_000);

afterAll(async () => {
  await (bare as Api | undefined)?.close();
  await (api as Api | undefined)?.close();
  await (legacy as PostedInvoiceFixture | undefined)?.f.close();
  await (a as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-490 the PDF download and the Salesforce link refuse a PDF printing a replaced account [T-0470]', () => {
  it('SS-PLAT-490 with the account unchanged the stored PDF (printing it) is served', async () => {
    const r = await get(api, pdfPath(a), 'clerk');
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer()).toString('latin1')).toContain('062-000');
    expect(await published(a)).toEqual([]);
  });

  it('SS-PLAT-490 after the account is replaced: 409 pdf_outdated, no PDF bytes, a committed reissue request; the Salesforce click gets the same', async () => {
    await designateRemittanceAccount(a, aud2);
    for (const meta of [SAME_ORIGIN, CROSS_SITE_CLICK]) {
      const r = await get(api, pdfPath(a), 'clerk', meta);
      expect(r.status).toBe(409);
      expect(r.headers.get('content-type')).toMatch(/^application\/json/);
      expect(r.headers.get('cache-control')).toBe('no-store');
      const body = (await r.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ error: 'pdf_outdated' });
      expect(JSON.stringify(body)).not.toMatch(/%PDF|062-000|063-000/);
    }
    expect(await published(a)).toEqual([
      { topic: INVOICE_PDF_REQUESTED, aggregate_id: a.invoiceId, party_id: a.partyId },
      { topic: INVOICE_PDF_REQUESTED, aggregate_id: a.invoiceId, party_id: a.partyId },
    ]);
    // Without a document outbox nothing can be requested, and the answer is still 409.
    const r = await get(bare, pdfPath(a), 'clerk');
    expect(r.status).toBe(409);
  });

  it('SS-PLAT-490 after the reissue the download and the Salesforce click serve the new PDF printing the new account', async () => {
    expect(await store(a)).toMatchObject({ stored: true });
    for (const meta of [SAME_ORIGIN, CROSS_SITE_CLICK]) {
      const r = await get(api, pdfPath(a), 'clerk', meta);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-disposition')).toBe(
        `attachment; filename="${a.invoiceNo}.pdf"`,
      );
      const text = Buffer.from(await r.arrayBuffer()).toString('latin1');
      expect(text).toContain('063-000');
      expect(text).not.toContain('062-000');
    }
  });

  it('SS-PLAT-490 a legacy rendition (printed account unknown) is not served', async () => {
    const r = await get(api, pdfPath(legacy), 'legacyClerk');
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: 'pdf_outdated' });
    expect((await published(legacy)).map((p) => p.topic)).toEqual([INVOICE_PDF_REQUESTED]);
  });
});
