/**
 * T-0119 (ADR-0136, RQ-0234): the stored PDF of a posted invoice in app.document_rendition.
 * Real PostgreSQL as lf_app; a fake renderer for the storage rules and one real Chromium render
 * (Playwright's browser, or LF_CHROMIUM_EXECUTABLE_PATH as in the worker image).
 *
 * SS-PLAT-349 — the PDF of a posted invoice is stored once (a second render request stores and
 *   renders nothing), only for posted invoices of this tenant, append-only.
 */
import { createHash, randomUUID } from 'node:crypto';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  findDocumentRendition,
  RenditionError,
  storeInvoiceRendition,
  type PdfRenderPort,
} from './invoice-rendition.ts';
import { PdfRenderer, pdfRendererOptionsFromEnv } from './pdf.ts';
import { createPostedInvoiceFixture, type PostedInvoiceFixture } from './testing/posted-invoice.ts';

let a: PostedInvoiceFixture;
let b: PostedInvoiceFixture;
const real = new PdfRenderer(pdfRendererOptionsFromEnv(process.env));

function fakeRenderer(): PdfRenderPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    render: async (html: string) => {
      calls.push(html);
      return new TextEncoder().encode(`%PDF-1.7\n${String(calls.length)}\n%%EOF`);
    },
  };
}

beforeAll(async () => {
  a = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000011901');
  b = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000011902', {
    tdb: a.f.tdb,
    prefix: 'BINV-',
  });
}, 120_000);

afterAll(async () => {
  await real.close();
  await (b as PostedInvoiceFixture | undefined)?.f.close();
  await (a as PostedInvoiceFixture | undefined)?.f.close();
});

const rows = async (invoiceId: string) =>
  (
    await a.f.admin.query<{
      tenant_id: string;
      document_type: string;
      file_name: string;
      size_bytes: number;
      sha256: string;
      source_event_id: string | null;
    }>(
      `SELECT tenant_id, document_type, file_name, size_bytes, sha256, source_event_id
         FROM app.document_rendition WHERE document_id = $1`,
      [invoiceId],
    )
  ).rows;

async function pdfText(pdf: Uint8Array): Promise<string> {
  const doc = await getDocument({ data: pdf.slice(), useSystemFonts: true }).promise;
  const parts: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    for (const item of content.items) if ('str' in item) parts.push(item.str);
  }
  return parts.join(' ').replace(/\s+/g, ' ');
}

describe('SS-PLAT-349 stored invoice PDF [T-0119]', () => {
  it('SS-PLAT-349 stores the posted invoice PDF once; a second request renders and stores nothing', async () => {
    const r = fakeRenderer();
    const eventId = randomUUID();
    const first = await b.f.inTenant((trx) =>
      storeInvoiceRendition(trx, {
        companyId: b.f.companyId,
        invoiceId: b.invoiceId,
        renderer: r,
        sourceEventId: eventId,
      }),
    );
    expect(first.stored).toBe(true);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toContain(b.invoiceNo);
    const again = await b.f.inTenant((trx) =>
      storeInvoiceRendition(trx, {
        companyId: b.f.companyId,
        invoiceId: b.invoiceId,
        renderer: r,
        sourceEventId: randomUUID(),
      }),
    );
    expect(again).toEqual({ stored: false, renditionId: first.renditionId });
    expect(r.calls).toHaveLength(1);
    const pdf = new TextEncoder().encode('%PDF-1.7\n1\n%%EOF');
    expect(await rows(b.invoiceId)).toEqual([
      {
        tenant_id: b.f.tenantId,
        document_type: 'customer_invoice',
        file_name: `${b.invoiceNo}.pdf`,
        size_bytes: pdf.length,
        sha256: createHash('sha256').update(pdf).digest('hex'),
        source_event_id: eventId,
      },
    ]);
    const found = await b.f.inTenant((trx) =>
      findDocumentRendition(trx, b.f.companyId, 'customer_invoice', b.invoiceId),
    );
    expect(found?.id).toBe(first.renditionId);
    expect(Buffer.from(found?.content ?? []).toString('latin1')).toBe('%PDF-1.7\n1\n%%EOF');
  });

  it("SS-PLAT-349 another tenant's invoice is not found (permanent) and its PDF is invisible", async () => {
    const r = fakeRenderer();
    await b.f.inTenant((trx) =>
      storeInvoiceRendition(trx, {
        companyId: b.f.companyId,
        invoiceId: b.invoiceId,
        renderer: r,
        sourceEventId: null,
      }),
    );
    const err = await a.f
      .inTenant((trx) =>
        storeInvoiceRendition(trx, {
          companyId: a.f.companyId,
          invoiceId: b.invoiceId,
          renderer: r,
          sourceEventId: null,
        }),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RenditionError);
    expect(err).toMatchObject({ code: 'NOT_FOUND', retryable: false });
    expect(
      await a.f.inTenant((trx) =>
        findDocumentRendition(trx, b.f.companyId, 'customer_invoice', b.invoiceId),
      ),
    ).toBeNull();
    expect(
      await a.f.inTenant((trx) => trx.selectFrom('app.document_rendition').select('id').execute()),
    ).toEqual([]);
  });

  it('SS-PLAT-349 a draft invoice gets no stored PDF (permanent failure, nothing rendered)', async () => {
    const r = fakeRenderer();
    await expect(
      a.f.inTenant((trx) =>
        storeInvoiceRendition(trx, {
          companyId: a.f.companyId,
          invoiceId: a.draftId,
          renderer: r,
          sourceEventId: null,
        }),
      ),
    ).rejects.toMatchObject({ code: 'NOT_POSTED', retryable: false });
    expect(r.calls).toEqual([]);
    expect(await rows(a.draftId)).toEqual([]);
  });

  it('SS-PLAT-349 stored PDFs are append-only for the app and one per document', async () => {
    const r = fakeRenderer();
    await b.f.inTenant((trx) =>
      storeInvoiceRendition(trx, {
        companyId: b.f.companyId,
        invoiceId: b.invoiceId,
        renderer: r,
        sourceEventId: null,
      }),
    );
    await expect(
      b.f.inTenant((trx) =>
        trx.updateTable('app.document_rendition').set({ file_name: 'x.pdf' }).execute(),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      b.f.inTenant((trx) => trx.deleteFrom('app.document_rendition').execute()),
    ).rejects.toThrow(/permission denied/);
    // Even the owner cannot change a stored PDF (immutable trigger).
    await expect(
      b.f.admin.query(
        `UPDATE app.document_rendition SET file_name = 'x.pdf' WHERE document_id = $1`,
        [b.invoiceId],
      ),
    ).rejects.toThrow();
    await expect(
      b.f.inTenant((trx) =>
        trx
          .insertInto('app.document_rendition')
          .values({
            company_id: b.f.companyId,
            document_type: 'customer_invoice',
            document_id: b.invoiceId,
            file_name: 'dup.pdf',
            content_type: 'application/pdf',
            size_bytes: 5,
            sha256: createHash('sha256').update('%PDF-').digest('hex'),
            content: Buffer.from('%PDF-'),
            source_event_id: null,
          })
          .execute(),
      ),
    ).rejects.toThrow(/duplicate key/);
  });

  it('SS-PLAT-349 real Chromium: the stored GP-001 PDF has the invoice number, GST 125.00 and total 1,375.00', async () => {
    const out = await a.f.inTenant((trx) =>
      storeInvoiceRendition(trx, {
        companyId: a.f.companyId,
        invoiceId: a.invoiceId,
        renderer: real,
        sourceEventId: null,
      }),
    );
    expect(out.stored).toBe(true);
    const found = await a.f.inTenant((trx) =>
      findDocumentRendition(trx, a.f.companyId, 'customer_invoice', a.invoiceId),
    );
    const pdf = new Uint8Array(found?.content ?? []);
    expect(Buffer.from(pdf.subarray(0, 5)).toString('latin1')).toBe('%PDF-');
    expect(found?.sha256).toBe(createHash('sha256').update(pdf).digest('hex'));
    const text = await pdfText(pdf);
    expect(text).toContain(a.invoiceNo);
    expect(text).toContain('51 824 753 556');
    expect(text).toMatch(/GST\s*\$125\.00/);
    expect(text).toMatch(/Total\s*\$1,375\.00/);
  }, 60_000);
});
