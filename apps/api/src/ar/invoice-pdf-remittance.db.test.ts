/**
 * T-0470 AC-3a (T-0461 re-review I-4, DL-1670; RQ-0256 F6, DL-1686, ADR-0143 amendment 3) and the
 * T-0470 security review (M-2, L-1, L-4, I-3; DL-1695..DL-1697): GET /ar/invoices/:id/pdf — and so
 * Salesforce's LF_PDF_Link__c, a deep link to it — applies the email's rule. A stored PDF whose
 * printed remittance account is no longer in force is not served: 409 `pdf_outdated` with no PDF
 * bytes, and one reissue-only request (`purpose: 'reissue_only'`, never an email) is queued in the
 * request's committed transaction while none is pending. A browser navigation (the Salesforce link)
 * gets a readable HTML page instead of JSON. A request pending for 10 minutes or more says the PDF
 * could not be prepared (no renderer, or rendering keeps failing). A PDF stored before migration
 * 0118 is served when the records prove it printed no account, and is otherwise `pdf_needs_review`.
 * The download holds the designation while it reads. Real PostgreSQL as lf_app.
 *
 * SS-PLAT-490 — after the designated account is replaced, the download and the Salesforce link get
 *   409 with no PDF and a committed reissue-only request; after the reissue they get the new PDF;
 *   without a document outbox it is still 409.
 * SS-PLAT-497 — repeated and parallel downloads queue one request; a download during a pending
 *   designation change waits for it and does not serve the replaced account.
 * SS-PLAT-498 — navigations get an HTML page; a stalled request says so; a legacy PDF is served when
 *   it provably printed no account and is otherwise `pdf_needs_review`.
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
/** Legacy PDF of a company with an approved remittance account: needs a person. */
let legacy: PostedInvoiceFixture;
/** Legacy PDF of a company that never had a remittance account approved: printed none. */
let plain: PostedInvoiceFixture;
/** Outdated PDF whose reissue request has been pending for 11 minutes. */
let stalled: PostedInvoiceFixture;
/** Used for the pending-designation-change test. */
let racing: PostedInvoiceFixture;
let aud2 = '';
let racingAud2 = '';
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

/**
 * The database half of `enqueue` (app.outbox_event, in the request's own transaction), so only
 * committed requests are seen and the pending check reads real rows; no pg-boss in this test.
 */
const outbox: DocumentOutbox = {
  publish: async (trx, e) => {
    await sql`INSERT INTO app.outbox_event (company_id, topic, aggregate_type, aggregate_id, payload)
              VALUES (${e.companyId}, ${e.topic}, ${e.aggregateType}, ${e.aggregateId}::uuid,
                      ${JSON.stringify(e.payload)}::jsonb)`.execute(trx);
  },
};
const published = async (fx: PostedInvoiceFixture) =>
  (
    await fx.f.admin.query<{ topic: string; payload: Record<string, unknown> }>(
      `SELECT topic, payload FROM app.outbox_event
        WHERE tenant_id = $1 AND aggregate_id = $2 ORDER BY created_at`,
      [fx.f.tenantId, fx.invoiceId],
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

const SAME_ORIGIN = {
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
};
/** A user's click on LF_PDF_Link__c in Salesforce Lightning (T-0442). */
const CROSS_SITE_CLICK = {
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-user': '?1',
  accept: 'text/html,application/xhtml+xml',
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

async function insertLegacy(fx: PostedInvoiceFixture): Promise<void> {
  const content = Buffer.from('%PDF-1.7\nlegacy 062-000\n%%EOF');
  await fx.f.inTenant((trx) =>
    trx
      .insertInto('app.document_rendition')
      .values({
        company_id: fx.f.companyId,
        document_type: CUSTOMER_INVOICE,
        document_id: fx.invoiceId,
        file_name: 'legacy.pdf',
        content_type: 'application/pdf',
        size_bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        content,
        source_event_id: null,
      })
      .execute(),
  );
}

beforeAll(async () => {
  a = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000470301');
  const more = (n: number) =>
    createPostedInvoiceFixture(`01900000-0000-7000-8000-00000047030${String(n)}`, { tdb: a.f.tdb });
  legacy = await more(2);
  plain = await more(3);
  stalled = await more(4);
  racing = await more(5);
  ({ aud2 } = await addRemittanceAccounts(a, kms));
  await store(a);
  await addRemittanceAccounts(legacy, kms);
  await insertLegacy(legacy);
  await insertLegacy(plain);
  const s = await addRemittanceAccounts(stalled, kms);
  await store(stalled);
  await designateRemittanceAccount(stalled, s.aud2);
  await stalled.f.admin.query(
    `INSERT INTO app.outbox_event (tenant_id, company_id, topic, aggregate_type, aggregate_id, payload, created_at)
     VALUES ($1, $2, $3, 'sales_invoice', $4, $5::jsonb, clock_timestamp() - interval '11 minutes')`,
    [
      stalled.f.tenantId,
      stalled.f.companyId,
      INVOICE_PDF_REQUESTED,
      stalled.invoiceId,
      JSON.stringify({ partyId: stalled.partyId, purpose: 'reissue_only' }),
    ],
  );
  ({ aud2: racingAud2 } = await addRemittanceAccounts(racing, kms));
  await store(racing);
  api = await createApi({
    databaseUrl: a.f.tdb.url('lf_app'),
    sessions: {},
    documentOutbox: outbox,
  });
  bare = await createApi({ databaseUrl: a.f.tdb.url('lf_app'), sessions: {} });
  if (!api.sessions) throw new Error('sessions not configured');
  const signedIn = { amr: ['pwd', 'otp'], acr: null, authTime: new Date(Date.now() - 60_000) };
  for (const [name, fx] of [
    ['clerk', a],
    ['legacyClerk', legacy],
    ['plainClerk', plain],
    ['stalledClerk', stalled],
    ['racingClerk', racing],
  ] as const) {
    const id = await user(fx, name);
    cookies.set(name, await api.sessions.create(fx.f.tenantId, { userId: id, ...signedIn }));
  }
}, 240_000);

afterAll(async () => {
  await (bare as Api | undefined)?.close();
  await (api as Api | undefined)?.close();
  for (const fx of [racing, stalled, plain, legacy, a] as (PostedInvoiceFixture | undefined)[]) {
    await fx?.f.close();
  }
});

describe('SS-PLAT-490 the PDF download and the Salesforce link refuse a PDF printing a replaced account [T-0470]', () => {
  it('SS-PLAT-490 with the account unchanged the stored PDF (printing it) is served', async () => {
    const r = await get(api, pdfPath(a), 'clerk');
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer()).toString('latin1')).toContain('062-000');
    expect(await published(a)).toEqual([]);
  });

  it('SS-PLAT-490 after the account is replaced: 409 pdf_outdated, no PDF bytes, one committed reissue-only request; the Salesforce click gets a page', async () => {
    await designateRemittanceAccount(a, aud2);
    const r = await get(api, pdfPath(a), 'clerk');
    expect(r.status).toBe(409);
    expect(r.headers.get('content-type')).toMatch(/^application\/json/);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const body = (await r.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ error: 'pdf_outdated', state: 'preparing' });
    expect(JSON.stringify(body)).not.toMatch(/%PDF|062-000|063-000/);

    const click = await get(api, pdfPath(a), 'clerk', CROSS_SITE_CLICK);
    expect(click.status).toBe(409);
    expect(click.headers.get('content-type')).toMatch(/^text\/html/);
    expect(await click.text()).not.toMatch(/%PDF|062-000|063-000/);

    expect(await published(a)).toEqual([
      { topic: INVOICE_PDF_REQUESTED, payload: { partyId: a.partyId, purpose: 'reissue_only' } },
    ]);
    // Without a document outbox nothing can be requested, and the answer is still 409.
    expect((await get(bare, pdfPath(a), 'clerk')).status).toBe(409);
  });

  it('SS-PLAT-497 parallel downloads while a request is pending queue nothing more', async () => {
    const all = await Promise.all(Array.from({ length: 8 }, () => get(api, pdfPath(a), 'clerk')));
    expect(all.map((r) => r.status)).toEqual(Array.from({ length: 8 }, () => 409));
    expect(await published(a)).toHaveLength(1);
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

  it('SS-PLAT-497 a download during a pending designation change waits for it and does not serve the replaced account', async () => {
    const c = await racing.f.admin.connect();
    let settled = false;
    try {
      await c.query('BEGIN');
      await c.query(
        `UPDATE app.ar_settings SET remittance_bank_account_id = $1 WHERE company_id = $2`,
        [racingAud2, racing.f.companyId],
      );
      const pending = get(api, pdfPath(racing), 'racingClerk').then((r) => {
        settled = true;
        return r;
      });
      // Until the change commits the download cannot read the designation.
      for (let i = 0; i < 20; i++) {
        const { rows } = await racing.f.admin.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%ar_settings%'`,
        );
        if ((rows[0]?.n ?? 0) > 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(settled).toBe(false);
      await c.query('COMMIT');
      const r = await pending;
      expect(r.status).toBe(409);
    } finally {
      c.release();
    }
  });
});

describe('SS-PLAT-498 what a person sees when the PDF cannot be served [T-0470]', () => {
  it('SS-PLAT-498 the Salesforce link gets a readable page with a way to try again, not JSON', async () => {
    const r = await get(api, pdfPath(stalled), 'stalledClerk', CROSS_SITE_CLICK);
    expect(r.status).toBe(409);
    expect(r.headers.get('content-type')).toMatch(/^text\/html/);
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await r.text();
    expect(html).toContain('<h1>');
    expect(html).not.toContain('"error"');
  });

  it('SS-PLAT-498 a request pending for 10 minutes or more is reported as stalled, and nothing more is queued', async () => {
    const r = await get(api, pdfPath(stalled), 'stalledClerk');
    expect(r.status).toBe(409);
    const body = (await r.json()) as { error: string; state: string; message: string };
    expect(body).toMatchObject({ error: 'pdf_outdated', state: 'stalled' });
    expect(body.message).toMatch(/administrator/i);
    expect(await published(stalled)).toHaveLength(1);
  });

  it('SS-PLAT-498 a legacy PDF that provably printed no account is served as it is', async () => {
    const r = await get(api, pdfPath(plain), 'plainClerk');
    expect(r.status).toBe(200);
    expect(await published(plain)).toEqual([]);
  });

  it('SS-PLAT-498 any other legacy PDF is pdf_needs_review, and one request gives a person the task', async () => {
    const r = await get(api, pdfPath(legacy), 'legacyClerk');
    expect(r.status).toBe(409);
    const body = (await r.json()) as { error: string; message: string };
    expect(body.error).toBe('pdf_needs_review');
    expect(body.message).toMatch(/Sync issues/);
    expect((await published(legacy)).map((p) => p.payload)).toEqual([
      { partyId: legacy.partyId, purpose: 'reissue_only' },
    ]);
  });
});
