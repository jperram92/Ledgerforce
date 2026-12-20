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

/**
 * SS-PLAT-381 (T-0408, security review I-3, migration 0106): the stored sha256 is self-verifying.
 * The format CHECK of 0103 is kept; 0106 adds a validated CHECK that sha256 is the hex SHA-256 of
 * content, so no row can carry a hash that does not match its bytes.
 */
describe('SS-PLAT-381 a stored rendition hash must match its content [T-0408]', () => {
  const insert = (sha256: string, content: Buffer) =>
    a.f.inTenant((trx) =>
      trx
        .insertInto('app.document_rendition')
        .values({
          company_id: a.f.companyId,
          document_type: 'customer_invoice',
          document_id: randomUUID(),
          file_name: 'hash.pdf',
          content_type: 'application/pdf',
          size_bytes: content.length,
          sha256,
          content,
          source_event_id: null,
        })
        .returning('sha256')
        .executeTakeFirstOrThrow(),
    );

  it('SS-PLAT-381 a well-formed hash of other bytes is refused; the hash of the content is stored', async () => {
    const content = Buffer.from('%PDF-1.7\nT-0408\n%%EOF');
    const other = createHash('sha256').update('%PDF-1.7\nsomething else\n%%EOF').digest('hex');
    await expect(insert(other, content)).rejects.toMatchObject({
      code: '23514',
      constraint: 'document_rendition_sha256_matches_content',
    });
    const right = createHash('sha256').update(content).digest('hex');
    await expect(insert(right, content)).resolves.toEqual({ sha256: right });
  });

  it('SS-PLAT-381 the constraint is validated (holds for rows stored before 0106 too)', async () => {
    const r = await a.f.admin.query<{ convalidated: boolean; def: string }>(
      `SELECT convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'app.document_rendition'::regclass
          AND conname = 'document_rendition_sha256_matches_content'`,
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]?.convalidated).toBe(true);
    expect(r.rows[0]?.def).toMatch(/sha256\(content\)/);
  });
});

/**
 * SS-PLAT-413 (T-0390, RQ-0249 F4, DL-1573): the size cap is checked on the loaded invoice before
 * Chromium: over the limit is a permanent TOO_LARGE, nothing renders and nothing is stored.
 */
describe('SS-PLAT-413 the size cap refuses before rendering [T-0390]', () => {
  it('SS-PLAT-413 an invoice over the line or HTML limit is TOO_LARGE, unrendered and unstored', async () => {
    const c = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000039013', {
      tdb: a.f.tdb,
      prefix: 'CINV-',
    });
    try {
      for (const limits of [
        { maxLines: 1, maxHtmlBytes: 4 * 1024 * 1024 },
        { maxLines: 1000, maxHtmlBytes: 1024 },
      ]) {
        const r = fakeRenderer();
        await expect(
          c.f.inTenant((trx) =>
            storeInvoiceRendition(trx, {
              companyId: c.f.companyId,
              invoiceId: c.invoiceId,
              renderer: r,
              sourceEventId: null,
              limits,
            }),
          ),
        ).rejects.toMatchObject({ name: 'RenditionError', code: 'TOO_LARGE', retryable: false });
        expect(r.calls).toEqual([]);
        expect(await rows(c.invoiceId)).toEqual([]);
      }
      // Within the default limits the same invoice renders and is stored.
      const r = fakeRenderer();
      await c.f.inTenant((trx) =>
        storeInvoiceRendition(trx, {
          companyId: c.f.companyId,
          invoiceId: c.invoiceId,
          renderer: r,
          sourceEventId: null,
        }),
      );
      expect(r.calls).toHaveLength(1);
      expect(await rows(c.invoiceId)).toHaveLength(1);
    } finally {
      await c.f.close();
    }
  });
});
