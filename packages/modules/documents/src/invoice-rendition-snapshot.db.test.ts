/**
 * T-0470 security review M-1 and I-1 (RQ-0256 F1/F8, DL-1694, migration 0118): a reissue changes
 * only the remittance block. Everything else the PDF prints is kept from a snapshot recorded with the
 * first render (never the bank details), so a later change of the company's legal name or ABN, the
 * customer's name or the branding cannot alter an issued tax invoice. A PDF stored before 0118 has no
 * snapshot: it stays in force when the records prove it printed no account (the company never had a
 * remittance account approved), and is otherwise never reissued automatically — the render job fails
 * permanently with REISSUE_NEEDS_REVIEW for a person. The reissue chain is checked by the database.
 * Real PostgreSQL as lf_app.
 *
 * SS-PLAT-495 — snapshot recorded without bank details; reissue after seller/buyer/branding changes
 *   prints the original seller, ABN, customer and colour with the new account; legacy without any
 *   approved designation is in force; legacy otherwise is refused for review and stores nothing; a
 *   version gap, a wrong supersedes_id, a snapshot carrying bank details and a marker without a
 *   snapshot are refused.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setInvoiceSettings } from '@ledgerforce/ar';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkInvoiceRendition,
  CUSTOMER_INVOICE,
  findCurrentDocumentRendition,
  loadInvoiceRenditionSource,
  storeInvoiceRendition,
  type PdfRenderPort,
} from './invoice-rendition.ts';
import {
  addRemittanceAccounts,
  createPostedInvoiceFixture,
  designateRemittanceAccount,
  type PostedInvoiceFixture,
} from './testing/posted-invoice.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const fixtures: PostedInvoiceFixture[] = [];
let base: PostedInvoiceFixture;
let seq = 0;

async function fixture(): Promise<PostedInvoiceFixture> {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000004951${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  return x;
}

/** A fake renderer whose "PDF" carries the whole HTML, so the test can read what was printed. */
const renderer: PdfRenderPort = {
  render: async (html: string) => new TextEncoder().encode(`%PDF-1.7\n${html}\n%%EOF`),
};
const textOf = (b: Uint8Array | undefined) => Buffer.from(b ?? new Uint8Array()).toString('utf8');

const store = (x: PostedInvoiceFixture) =>
  x.f.inTenant((trx) =>
    storeInvoiceRendition(trx, {
      companyId: x.f.companyId,
      invoiceId: x.invoiceId,
      renderer,
      sourceEventId: null,
      kms,
    }),
  );
const current = (x: PostedInvoiceFixture) =>
  x.f.inTenant((trx) =>
    findCurrentDocumentRendition(trx, x.f.companyId, CUSTOMER_INVOICE, x.invoiceId),
  );

async function insertLegacy(x: PostedInvoiceFixture): Promise<string> {
  const content = Buffer.from('%PDF-1.7\nlegacy\n%%EOF');
  const r = await x.f.inTenant((trx) =>
    trx
      .insertInto('app.document_rendition')
      .values({
        company_id: x.f.companyId,
        document_type: CUSTOMER_INVOICE,
        document_id: x.invoiceId,
        file_name: 'legacy.pdf',
        content_type: 'application/pdf',
        size_bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        content,
        source_event_id: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow(),
  );
  return r.id;
}

const reissueRow = (x: PostedInvoiceFixture, over: Record<string, unknown>) => {
  const content = Buffer.from(`%PDF-1.7\n${randomUUID()}\n%%EOF`);
  return x.f.inTenant((trx) =>
    trx
      .insertInto('app.document_rendition_reissue')
      .values({
        company_id: x.f.companyId,
        document_type: CUSTOMER_INVOICE,
        document_id: x.invoiceId,
        version: 2,
        supersedes_id: randomUUID(),
        reason: 'remittance_changed',
        file_name: 'x.pdf',
        content_type: 'application/pdf',
        size_bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        content,
        source_event_id: null,
        remittance_printed: 'none',
        remittance_bank_account_id: null,
        document_snapshot: JSON.stringify({ invoiceNo: 'X' }),
        ...over,
      })
      .execute(),
  );
};

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000495100');
}, 120_000);

afterAll(async () => {
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-495 a reissue changes only the remittance details [T-0470]', () => {
  it('SS-PLAT-495 the first render records a snapshot of what it prints, without bank details', async () => {
    const x = await fixture();
    await addRemittanceAccounts(x, kms);
    await store(x);
    const row = (
      await base.f.admin.query<{ document_snapshot: Record<string, unknown> | null }>(
        `SELECT document_snapshot FROM app.document_rendition WHERE tenant_id = $1`,
        [x.f.tenantId],
      )
    ).rows[0];
    const snap = row?.document_snapshot ?? null;
    expect(snap).toMatchObject({
      invoiceNo: x.invoiceNo,
      supplier: { legalName: 'Harbour Co Pty Ltd', abn: '51824753556' },
      customer: { name: 'Acme Pty Ltd' },
    });
    expect(snap).not.toHaveProperty('bankTransfer');
    for (const clear of ['062000', '062-000', '10203040', '50607080']) {
      expect(JSON.stringify(snap)).not.toContain(clear);
    }
  }, 60_000);

  it('SS-PLAT-495 after the seller, ABN, customer and colour change, the reissue prints the originals with the new account', async () => {
    const x = await fixture();
    const { aud2 } = await addRemittanceAccounts(x, kms);
    await x.f.inTenant((trx) => setInvoiceSettings(trx, x.f.companyId, { brandColour: '#123456' }));
    await store(x);
    await base.f.admin.query(
      `UPDATE app.company SET legal_name = 'Renamed Holdings Pty Ltd', abn = '33102417032' WHERE id = $1`,
      [x.f.companyId],
    );
    await base.f.admin.query(
      `UPDATE app.party SET legal_name = 'Other Buyer Pty Ltd' WHERE id = $1`,
      [x.partyId],
    );
    await x.f.inTenant((trx) => setInvoiceSettings(trx, x.f.companyId, { brandColour: '#654321' }));
    await designateRemittanceAccount(x, aud2);

    expect(await store(x)).toMatchObject({ stored: true });
    const v2 = await current(x);
    expect(v2).toMatchObject({ version: 2, printed: { kind: 'account', bankAccountId: aud2 } });
    const text = textOf(v2?.content);
    expect(text).toContain('Harbour Co Pty Ltd');
    expect(text).toContain('51 824 753 556');
    expect(text).toContain('Acme Pty Ltd');
    expect(text).toContain('#123456');
    expect(text).toContain('063-000');
    for (const changed of [
      'Renamed Holdings',
      '33 102 417 032',
      'Other Buyer',
      '#654321',
      '062-000',
    ]) {
      expect(text).not.toContain(changed);
    }
    // The snapshot travels with the reissue.
    const snap = (
      await base.f.admin.query<{ document_snapshot: unknown }>(
        `SELECT document_snapshot FROM app.document_rendition_reissue WHERE tenant_id = $1`,
        [x.f.tenantId],
      )
    ).rows[0]?.document_snapshot;
    expect(snap).toMatchObject({ supplier: { legalName: 'Harbour Co Pty Ltd' } });
  }, 60_000);

  it('SS-PLAT-495 a legacy PDF of a company that never had a remittance account approved is in force (it printed none)', async () => {
    const x = await fixture();
    await insertLegacy(x);
    expect(
      await x.f.inTenant((trx) => checkInvoiceRendition(trx, x.f.companyId, x.invoiceId)),
    ).toMatchObject({ status: 'current' });
  }, 60_000);

  it('SS-PLAT-495 any other legacy PDF is never reissued automatically: REISSUE_NEEDS_REVIEW, permanent, nothing stored', async () => {
    const x = await fixture();
    await addRemittanceAccounts(x, kms);
    await insertLegacy(x);
    expect(
      await x.f.inTenant((trx) => checkInvoiceRendition(trx, x.f.companyId, x.invoiceId)),
    ).toMatchObject({ status: 'outdated', reason: 'remittance_unknown' });
    const err = await x.f
      .inTenant((trx) =>
        loadInvoiceRenditionSource(trx, { companyId: x.f.companyId, invoiceId: x.invoiceId, kms }),
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'REISSUE_NEEDS_REVIEW', retryable: false });
    expect(String((err as Error).message)).toContain(x.invoiceNo);
    expect(await store(x).catch((e: unknown) => e)).toMatchObject({ code: 'REISSUE_NEEDS_REVIEW' });
    expect(
      (
        await base.f.admin.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM app.document_rendition_reissue WHERE tenant_id = $1`,
          [x.f.tenantId],
        )
      ).rows[0]?.n,
    ).toBe(0);
  }, 60_000);

  it('SS-PLAT-495 the reissue chain is checked: a version gap, a wrong supersedes_id, bank details in the snapshot and a marker without a snapshot are refused', async () => {
    const x = await fixture();
    await addRemittanceAccounts(x, kms);
    const { renditionId } = await store(x);
    await expect(reissueRow(x, { version: 3, supersedes_id: renditionId })).rejects.toMatchObject({
      code: '23514',
    });
    await expect(reissueRow(x, { version: 2 })).rejects.toMatchObject({ code: '23514' });
    await expect(
      reissueRow(x, {
        supersedes_id: renditionId,
        document_snapshot: JSON.stringify({ bankTransfer: { bsb: '062-000' } }),
      }),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(reissueRow(x, { supersedes_id: renditionId })).resolves.toBeDefined();

    const y = await fixture();
    const content = Buffer.from('%PDF-1.7\nno snapshot\n%%EOF');
    await expect(
      y.f.inTenant((trx) =>
        trx
          .insertInto('app.document_rendition')
          .values({
            company_id: y.f.companyId,
            document_type: CUSTOMER_INVOICE,
            document_id: y.invoiceId,
            file_name: 'x.pdf',
            content_type: 'application/pdf',
            size_bytes: content.length,
            sha256: createHash('sha256').update(content).digest('hex'),
            content,
            source_event_id: null,
            remittance_printed: 'none',
          })
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  }, 60_000);
});
