/**
 * T-0461 AC-2 and AC-4 (T-0438 security review L-1 and I-1; DL-1648, DL-1650): the stored PDF of an
 * invoice is permanent and gets emailed, so `insertInvoiceRendition` stores only what
 * `renderInvoiceRendition` produced (a checked PDF bound to its invoice), re-checks the bytes and
 * that the invoice is a posted invoice of that company in the inserting transaction, and refuses
 * a render whose printed remittance account is no longer the designated, active one (a retryable
 * error: the retry renders again with the current account). Real PostgreSQL as lf_app; the load
 * runs in a READ ONLY transaction, as the outbox's `prepare` does (T-0461 AC-1).
 *
 * SS-PLAT-457 — an unchecked PDF (an object `renderInvoiceRendition` did not return) is refused
 *   permanently; bytes changed after the check are refused; a render used in another tenant finds
 *   no invoice; a render whose remittance account was replaced or archived meanwhile is refused as
 *   retryable and stores nothing, and the next render prints the current account; an unchanged
 *   account stores.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  approveRemittanceAccountChange,
  requestRemittanceAccountChange,
  setInvoiceSettings,
} from '@ledgerforce/ar';
import { archiveCompanyBankAccount, createCompanyBankAccount } from '@ledgerforce/bank';
import { withTenant, type Database } from '@ledgerforce/db';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql, type Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  insertInvoiceRendition,
  loadInvoiceRenditionSource,
  renderCheckedPdf,
  RenditionError,
  RenditionStaleError,
  renderInvoiceRendition,
  type PdfRenderPort,
  type RenderedInvoice,
} from './invoice-rendition.ts';
import { createPostedInvoiceFixture, type PostedInvoiceFixture } from './testing/posted-invoice.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const fixtures: PostedInvoiceFixture[] = [];
let base: PostedInvoiceFixture;
let seq = 0;

interface Scenario {
  x: PostedInvoiceFixture;
  aud: string;
  aud2: string;
}

async function designate(x: PostedInvoiceFixture, bankAccountId: string): Promise<void> {
  const maker = await x.f.addUser('finance_admin');
  const checker = await x.f.addUser('owner');
  const changeId = randomUUID();
  await x.f.inTenant((trx) =>
    requestRemittanceAccountChange(trx, {
      companyId: x.f.companyId,
      changeId,
      bankAccountId,
      requestedBy: maker,
    }),
  );
  await x.f.inTenant((trx) =>
    approveRemittanceAccountChange(trx, {
      companyId: x.f.companyId,
      changeId,
      approvedBy: checker,
    }),
  );
}

/** A fresh tenant with a posted invoice, two AUD accounts and the first one designated. */
async function scenario(): Promise<Scenario> {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000004611${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  const ids = await x.f.inTenant(async (trx) => {
    const aud = await createCompanyBankAccount(trx, kms, x.f.companyId, {
      glAccountId: x.f.acct['1010'] ?? '',
      name: 'Operating',
      bsb: '062000',
      accountNumber: '10203040',
      accountName: 'Harbour Co Pty Ltd',
      currency: 'AUD',
    });
    const aud2 = await createCompanyBankAccount(trx, kms, x.f.companyId, {
      glAccountId: x.f.acct['1020'] ?? '',
      name: 'New operating',
      bsb: '063000',
      accountNumber: '50607080',
      accountName: 'Harbour Co Pty Ltd',
      currency: 'AUD',
    });
    await setInvoiceSettings(trx, x.f.companyId, { acceptedPaymentMethods: ['bank_transfer'] });
    return { aud, aud2 };
  });
  await designate(x, ids.aud);
  return { x, ...ids };
}

/** A fake renderer that records the HTML and runs `during` while "Chromium" renders. */
function renderer(during?: () => Promise<void>): PdfRenderPort & { html: string[] } {
  const html: string[] = [];
  return {
    html,
    render: async (h: string) => {
      html.push(h);
      await during?.();
      return new TextEncoder().encode(`%PDF-1.7\n${String(html.length)}\n%%EOF`);
    },
  };
}

/** The prepare half: load in a READ ONLY tenant transaction, then render with none open. */
async function prepare(x: PostedInvoiceFixture, r: PdfRenderPort): Promise<RenderedInvoice> {
  const source = await withTenant(x.f.db, x.f.tenantId, async (trx) => {
    await sql`SET LOCAL transaction_read_only = on`.execute(trx);
    return loadInvoiceRenditionSource(trx, {
      companyId: x.f.companyId,
      invoiceId: x.invoiceId,
      kms,
    });
  });
  if (source.kind !== 'source') throw new Error('expected an invoice to render');
  return renderInvoiceRendition(r, source);
}

const store = (x: PostedInvoiceFixture, rendered: RenderedInvoice) =>
  x.f.inTenant((trx: Transaction<Database>) =>
    insertInvoiceRendition(trx, rendered, { sourceEventId: null }),
  );

const renditions = async (x: PostedInvoiceFixture): Promise<number | undefined> =>
  (
    await base.f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.document_rendition WHERE tenant_id = $1`,
      [x.f.tenantId],
    )
  ).rows[0]?.n;

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000461100');
}, 120_000);

afterAll(async () => {
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-457 insertInvoiceRendition stores only a checked render of a posted invoice [T-0461]', () => {
  it('SS-PLAT-457 an object renderInvoiceRendition did not return is refused permanently, even with real PDF bytes', async () => {
    const { x } = await scenario();
    const pdf = await renderCheckedPdf(renderer(), '<p>x</p>');
    const forged = {
      companyId: x.f.companyId,
      invoiceId: x.invoiceId,
      fileName: 'INV-forged.pdf',
      pdf,
      remittanceBankAccountId: null,
    };
    const err = await x.f
      // @ts-expect-error DL-1648: an unbranded object is not a RenderedInvoice
      .inTenant((trx) => insertInvoiceRendition(trx, forged, { sourceEventId: null }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RenditionError);
    expect(err).toMatchObject({ code: 'UNCHECKED_PDF', retryable: false });
    // A spread copy of a real render is not the render either.
    const real = await prepare(x, renderer());
    const copy = await store(x, { ...real }).catch((e: unknown) => e);
    expect(copy).toMatchObject({ code: 'UNCHECKED_PDF' });
    expect(await renditions(x)).toBe(0);
  }, 60_000);

  it('SS-PLAT-457 bytes changed after the check are refused', async () => {
    const { x } = await scenario();
    const rendered = await prepare(x, renderer());
    rendered.pdf.content[0] = 0x00; // no longer starts with %PDF-
    expect(await store(x, rendered).catch((e: unknown) => e)).toMatchObject({
      code: 'NOT_A_PDF',
      retryable: false,
    });
    expect(await renditions(x)).toBe(0);
  }, 60_000);

  it('SS-PLAT-457 a render stored under another tenant finds no posted invoice there', async () => {
    const a = await scenario();
    const b = await scenario();
    const rendered = await prepare(a.x, renderer());
    expect(await store(b.x, rendered).catch((e: unknown) => e)).toMatchObject({
      code: 'NOT_FOUND',
      retryable: false,
    });
    expect([await renditions(a.x), await renditions(b.x)]).toEqual([0, 0]);
  }, 60_000);

  it('SS-PLAT-457 with the remittance account unchanged the render is stored once', async () => {
    const { x } = await scenario();
    const r = renderer();
    const rendered = await prepare(x, r);
    expect(r.html[0]).toContain('062-000');
    expect(await store(x, rendered)).toMatchObject({ stored: true });
    expect(await renditions(x)).toBe(1);
  }, 60_000);

  it('SS-PLAT-457 a remittance account replaced during the render is refused as retryable; the next render prints the new account', async () => {
    const { x, aud2 } = await scenario();
    const r = renderer(() => designate(x, aud2));
    const stale = await prepare(x, r);
    const err = await store(x, stale).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RenditionStaleError);
    expect(err).toMatchObject({ code: 'REMITTANCE_CHANGED', retryable: true });
    expect(await renditions(x)).toBe(0);

    const again = renderer();
    expect(await store(x, await prepare(x, again))).toMatchObject({ stored: true });
    expect(again.html[0]).toContain('063-000');
    expect(again.html[0]).not.toContain('062-000');
  }, 60_000);

  it('SS-PLAT-457 a remittance account archived during the render is refused as retryable; the next render prints no account', async () => {
    const { x, aud } = await scenario();
    const r = renderer(async () => {
      await x.f.inTenant((trx) => archiveCompanyBankAccount(trx, x.f.companyId, aud));
    });
    const stale = await prepare(x, r);
    expect(await store(x, stale).catch((e: unknown) => e)).toMatchObject({
      code: 'REMITTANCE_CHANGED',
      retryable: true,
    });
    expect(await renditions(x)).toBe(0);

    const again = renderer();
    expect(await store(x, await prepare(x, again))).toMatchObject({ stored: true });
    expect(again.html[0]).not.toContain('062-000');
  }, 60_000);
});

/**
 * T-0461 security review L-2 and the hash comparison (DL-1660). SS-PLAT-467 — `renderInvoiceRendition`
 * renders only a source `loadInvoiceRenditionSource` returned in this process: a hand-built source
 * (never loaded, over the size cap, printing other bank details) or a copy of a loaded one is refused
 * before the renderer runs; a byte changed after the check anywhere but the header is caught by the
 * sha256 comparison in `insertInvoiceRendition`.
 */
describe('SS-PLAT-467 only a loaded source is rendered; changed bytes fail the hash [T-0461]', () => {
  it('SS-PLAT-467 a hand-built source is refused before the renderer runs and nothing is stored', async () => {
    const { x } = await scenario();
    const r = renderer();
    const handBuilt = {
      kind: 'source' as const,
      companyId: x.f.companyId,
      invoiceId: x.invoiceId,
      fileName: 'x.pdf',
      html: `PAY BSB 999-999 ${'x'.repeat(5_000_000)}`,
      remittanceBankAccountId: null,
      snapshot: '{}', // the source shape since T-0470 (migration 0118 snapshot)
    };
    const err = await renderInvoiceRendition(r, handBuilt).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RenditionError);
    expect(err).toMatchObject({ code: 'UNCHECKED_SOURCE', retryable: false });
    expect(r.html).toEqual([]);
    expect(await renditions(x)).toBe(0);
  }, 60_000);

  it('SS-PLAT-467 a copy of a loaded source, even with only the HTML changed, is refused', async () => {
    const { x } = await scenario();
    const source = await x.f.inTenant((trx) =>
      loadInvoiceRenditionSource(trx, { companyId: x.f.companyId, invoiceId: x.invoiceId, kms }),
    );
    if (source.kind !== 'source') throw new Error('expected an invoice to render');
    const r = renderer();
    for (const copy of [{ ...source }, { ...source, html: '<p>PAY BSB 999-999</p>' }]) {
      expect(await renderInvoiceRendition(r, copy).catch((e: unknown) => e)).toMatchObject({
        code: 'UNCHECKED_SOURCE',
      });
    }
    expect(Object.isFrozen(source)).toBe(true);
    expect(r.html).toEqual([]);
    // The loaded source itself renders.
    expect((await renderInvoiceRendition(r, source)).invoiceId).toBe(x.invoiceId);
  }, 60_000);

  it('SS-PLAT-467 a byte changed after the check past the %PDF- header fails the sha256 comparison', async () => {
    const { x } = await scenario();
    const rendered = await prepare(x, renderer());
    const last = rendered.pdf.content.length - 1;
    rendered.pdf.content[last] = (rendered.pdf.content[last] ?? 0) ^ 0xff;
    const err = await store(x, rendered).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RenditionError);
    expect(err).toMatchObject({
      code: 'NOT_A_PDF',
      retryable: false,
      message: 'the PDF changed after it was checked',
    });
    expect(await renditions(x)).toBe(0);
  }, 60_000);
});
