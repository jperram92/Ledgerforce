/**
 * T-0470 AC-1 and the reissue (T-0461 security review L-3; RQ-0256, DL-1684..DL-1686, migration
 * 0118): a stored invoice PDF records which remittance account it prints — the bank-account id or an
 * explicit "none", never the number or BSB — and a PDF whose account is no longer in force is
 * superseded by a new version, never changed or deleted. Real PostgreSQL as lf_app.
 *
 * SS-PLAT-488 — a stored rendition records the printed account id ('account') or 'none'; a row
 *   stored without the marker (before 0118) is 'unknown', never 'none', and is not in force; when
 *   the designated account is replaced the stored PDF is outdated, the render job renders again and
 *   stores version 2 printing the new account while the original stays byte for byte; reissues are
 *   immutable, exist only for a stored document of the same tenant, and RLS keeps them per tenant.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { archiveCompanyBankAccount } from '@ledgerforce/bank';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkInvoiceRendition,
  CUSTOMER_INVOICE,
  findCurrentDocumentRendition,
  findDocumentRendition,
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

async function scenario(): Promise<{ x: PostedInvoiceFixture; aud: string; aud2: string }> {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000004701${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  return { x, ...(await addRemittanceAccounts(x, kms)) };
}

/** A fake renderer whose PDF carries the BSB the HTML prints (or "no-bsb"). */
const renderer: PdfRenderPort = {
  render: async (html: string) => {
    const bsb = /06[23]-000/.exec(html)?.[0] ?? 'no-bsb';
    return new TextEncoder().encode(`%PDF-1.7\n${bsb}\n%%EOF`);
  },
};
const textOf = (b: Uint8Array) => Buffer.from(b).toString('latin1');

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
const check = (x: PostedInvoiceFixture) =>
  x.f.inTenant((trx) => checkInvoiceRendition(trx, x.f.companyId, x.invoiceId));

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000470100');
}, 120_000);

afterAll(async () => {
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-488 a stored PDF records its printed remittance account and is superseded when it changes [T-0470]', () => {
  it('SS-PLAT-488 the printed account id is recorded with the rendition, never the number or BSB', async () => {
    const { x, aud } = await scenario();
    await store(x);
    const row = (
      await base.f.admin.query<Record<string, unknown>>(
        `SELECT * FROM app.document_rendition WHERE tenant_id = $1`,
        [x.f.tenantId],
      )
    ).rows[0];
    expect(row).toMatchObject({ remittance_printed: 'account', remittance_bank_account_id: aud });
    // Every stored value is scanned except generated ids, the content hash and the time: those are
    // random and could contain "040" by chance (a flake), and their types cannot hold an account
    // number. The snapshot, the file name and every other field are still checked.
    const {
      id: _id,
      tenant_id: _tenant,
      company_id: _company,
      document_id: _document,
      remittance_bank_account_id: _account,
      source_event_id: _event,
      sha256: _sha,
      created_at: _created,
      ...stored
    } = row ?? {};
    const metadata = JSON.stringify({ ...stored, content: null });
    expect(metadata).toContain('document_snapshot');
    for (const clear of ['062000', '062-000', '10203040', '040']) {
      expect(metadata).not.toContain(clear);
    }
    expect(await current(x)).toMatchObject({
      version: 1,
      printed: { kind: 'account', bankAccountId: aud },
    });
    expect(await check(x)).toMatchObject({ status: 'current' });
  }, 60_000);

  it('SS-PLAT-488 a PDF that prints no bank details records "none" and stays in force', async () => {
    const { x, aud } = await scenario();
    await x.f.inTenant((trx) => archiveCompanyBankAccount(trx, x.f.companyId, aud));
    await store(x);
    const c = await current(x);
    expect(c?.printed).toEqual({ kind: 'none' });
    expect(textOf(c?.content ?? new Uint8Array())).toContain('no-bsb');
    expect(await check(x)).toMatchObject({ status: 'current' });
  }, 60_000);

  it('SS-PLAT-488 a rendition stored without the marker (before 0118) is unknown, never "none", and not in force', async () => {
    const { x } = await scenario();
    const content = Buffer.from('%PDF-1.7\nlegacy 062-000\n%%EOF');
    await x.f.inTenant((trx) =>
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
        .execute(),
    );
    expect((await current(x))?.printed).toEqual({ kind: 'unknown' });
    expect(await check(x)).toMatchObject({ status: 'outdated', reason: 'remittance_unknown' });
    // The render job neither reuses it nor reissues it: it has no snapshot of what it printed and
    // the company has had a remittance account, so a person decides (security review M-1, DL-1697;
    // before that review this expected a reissue, `supersedes: remittance_unknown`).
    const err = await x.f
      .inTenant((trx) =>
        loadInvoiceRenditionSource(trx, { companyId: x.f.companyId, invoiceId: x.invoiceId, kms }),
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'REISSUE_NEEDS_REVIEW', retryable: false });
  }, 60_000);

  it('SS-PLAT-488 a replaced account makes the PDF outdated; the job stores version 2 with the new account and keeps the original', async () => {
    const { x, aud2 } = await scenario();
    const first = await store(x);
    const original = await x.f.inTenant((trx) =>
      findDocumentRendition(trx, x.f.companyId, CUSTOMER_INVOICE, x.invoiceId),
    );
    expect(textOf(original?.content ?? new Uint8Array())).toContain('062-000');

    await designateRemittanceAccount(x, aud2);
    expect(await check(x)).toMatchObject({ status: 'outdated', reason: 'remittance_changed' });

    const second = await store(x);
    expect(second).toMatchObject({ stored: true });
    expect(second.renditionId).not.toBe(first.renditionId);
    const now = await current(x);
    expect(now).toMatchObject({
      id: second.renditionId,
      version: 2,
      fileName: original?.fileName,
      printed: { kind: 'account', bankAccountId: aud2 },
    });
    expect(textOf(now?.content ?? new Uint8Array())).toContain('063-000');
    expect(await check(x)).toMatchObject({ status: 'current' });

    // The original is untouched and still readable.
    const kept = await x.f.inTenant((trx) =>
      findDocumentRendition(trx, x.f.companyId, CUSTOMER_INVOICE, x.invoiceId),
    );
    expect(kept).toMatchObject({ id: first.renditionId, sha256: original?.sha256 });
    const reissue = (
      await base.f.admin.query<Record<string, unknown>>(
        `SELECT version, supersedes_id, reason, remittance_printed, remittance_bank_account_id
           FROM app.document_rendition_reissue WHERE tenant_id = $1`,
        [x.f.tenantId],
      )
    ).rows;
    expect(reissue).toEqual([
      {
        version: 2,
        supersedes_id: first.renditionId,
        reason: 'remittance_changed',
        remittance_printed: 'account',
        remittance_bank_account_id: aud2,
      },
    ]);

    // In force again: a further request stores nothing new.
    expect(await store(x)).toEqual({ stored: false, renditionId: second.renditionId });
  }, 60_000);

  it('SS-PLAT-488 reissues are immutable, need a stored original, and stay within their tenant', async () => {
    const a = await scenario();
    const b = await scenario();
    await store(a.x);
    await designateRemittanceAccount(a.x, a.aud2);
    await store(a.x);
    await expect(
      a.x.f.inTenant((trx) =>
        trx.updateTable('app.document_rendition_reissue').set({ file_name: 'x.pdf' }).execute(),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      a.x.f.inTenant((trx) => trx.deleteFrom('app.document_rendition_reissue').execute()),
    ).rejects.toThrow(/permission denied/);
    await expect(
      base.f.admin.query(
        `UPDATE app.document_rendition_reissue SET file_name = 'x.pdf' WHERE tenant_id = $1`,
        [a.x.f.tenantId],
      ),
    ).rejects.toThrow();
    // Tenant B sees none of A's versions.
    expect(
      await b.x.f.inTenant((trx) =>
        trx.selectFrom('app.document_rendition_reissue').select('id').execute(),
      ),
    ).toEqual([]);
    // A reissue of a document with no stored original is refused by the foreign key.
    const content = Buffer.from('%PDF-1.7\norphan\n%%EOF');
    await expect(
      b.x.f.inTenant((trx) =>
        trx
          .insertInto('app.document_rendition_reissue')
          .values({
            company_id: b.x.f.companyId,
            document_type: CUSTOMER_INVOICE,
            document_id: b.x.invoiceId,
            version: 2,
            supersedes_id: randomUUID(),
            reason: 'remittance_changed',
            file_name: 'orphan.pdf',
            content_type: 'application/pdf',
            size_bytes: content.length,
            sha256: createHash('sha256').update(content).digest('hex'),
            content,
            source_event_id: null,
            remittance_printed: 'none',
            remittance_bank_account_id: null,
            document_snapshot: '{}',
          })
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '23503' });
  }, 60_000);
});
