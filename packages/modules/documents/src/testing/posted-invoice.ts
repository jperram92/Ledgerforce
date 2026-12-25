/**
 * Test helper (T-0119): a tenant with one posted GP-001 invoice (1,000.00 services + 250.00
 * subscription, GST 125.00, total 1,375.00) to render, as the T-0041 PDF test sets it up. Used by
 * the rendition tests in this package and the worker's PDF job tests; never by product code.
 */
import { randomUUID } from 'node:crypto';
import {
  approveInvoice,
  approveRemittanceAccountChange,
  createDraftInvoice,
  requestRemittanceAccountChange,
  setInvoiceSettings,
  type DocumentOutbox,
} from '@ledgerforce/ar';
import { archiveCompanyBankAccount, createCompanyBankAccount } from '@ledgerforce/bank';
import { auServicesSmb } from '@ledgerforce/gl';
import { entrySeriesFor, SOURCE_TYPES } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { seedPostingProfiles, setPartyProfiles } from '@ledgerforce/products';
import { seedTaxCodes } from '@ledgerforce/tax';
import { seedBillingFormats } from '../billing-formats.ts';

export interface PostedInvoiceFixture {
  f: LedgerFixture;
  partyId: string;
  invoiceId: string;
  invoiceNo: string;
  /** A further draft invoice of the same customer (not a tax invoice yet). */
  draftId: string;
}

const outbox: DocumentOutbox = { publish: async () => {} };

export async function createPostedInvoiceFixture(
  tenantId: string,
  opts: {
    tdb?: LedgerFixture['tdb'];
    prefix?: string;
    /** The company's base currency, which its invoices are issued in (default AUD, as seeded). */
    baseCurrency?: string;
    /**
     * T-0501: seed the AU billing formats and issue the invoice in this format (e.g. 'STANDARD',
     * whose payment link is Stripe). Default: no format.
     */
    billingFormatCode?: string;
  } = {},
): Promise<PostedInvoiceFixture> {
  const f = await createLedgerFixture(tenantId, opts.tdb ? { tdb: opts.tdb } : {});
  const prefix = opts.prefix ?? 'INV-';
  return f.inTenant(async (trx) => {
    const series = [...new Set(Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)))];
    for (const [i, code] of series.entries()) {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: f.companyId, code, prefix: `R${String(i)}-` })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
    await trx
      .insertInto('app.number_series')
      .values({ company_id: f.companyId, code: 'ar_invoice_document', prefix })
      .execute();
    await trx
      .updateTable('app.company')
      .set({
        legal_name: 'Harbour Co Pty Ltd',
        abn: '51824753556',
        ...(opts.baseCurrency ? { base_currency: opts.baseCurrency } : {}),
      })
      .where('id', '=', f.companyId)
      .execute();
    await seedTaxCodes(trx, f.companyId);
    const profiles = await seedPostingProfiles(
      trx,
      f.companyId,
      auServicesSmb,
      new Map(Object.entries(f.acct)),
    );
    const p = await trx
      .insertInto('app.party')
      .values({ company_id: f.companyId, legal_name: 'Acme Pty Ltd', status: 'active' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('app.party_role')
      .values({ company_id: f.companyId, party_id: p.id, role: 'customer' })
      .execute();
    await setPartyProfiles(trx, f.companyId, p.id, {
      customerProfileId: profiles.partyProfiles.get('DOMESTIC_CUSTOMER') ?? '',
    });
    const c = await trx
      .insertInto('app.party_contact')
      .values({
        company_id: f.companyId,
        party_id: p.id,
        name: 'Acme Accounts',
        email: 'ap@acme.example',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('app.party_contact_role')
      .values({ company_id: f.companyId, party_id: p.id, contact_id: c.id, role: 'billing_to' })
      .execute();
    const lines = [
      {
        productProfileId: profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
        description: 'Professional services',
        quantity: '1',
        unitPrice: '1000.00',
      },
      {
        productProfileId: profiles.productProfiles.get('SUBSCRIPTION') ?? '',
        description: 'Subscription',
        quantity: '1',
        unitPrice: '250.00',
      },
    ];
    const draft = await createDraftInvoice(
      trx,
      {
        companyId: f.companyId,
        partyId: p.id,
        issueDate: '2026-11-05',
        dueDate: '2026-11-19',
        lines,
      },
      { outbox },
    );
    if (opts.billingFormatCode) {
      await seedBillingFormats(trx, f.companyId);
      const fmt = await trx
        .selectFrom('app.billing_format')
        .select('id')
        .where('company_id', '=', f.companyId)
        .where('code', '=', opts.billingFormatCode)
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('app.sales_invoice')
        .set({ billing_format_id: fmt.id })
        .where('id', '=', draft.invoiceId)
        .execute();
    }
    const posted = await approveInvoice(
      trx,
      { companyId: f.companyId, invoiceId: draft.invoiceId },
      { outbox },
    );
    const second = await createDraftInvoice(
      trx,
      {
        companyId: f.companyId,
        partyId: p.id,
        issueDate: '2026-11-06',
        dueDate: '2026-11-20',
        lines,
      },
      { outbox },
    );
    return {
      f,
      partyId: p.id,
      invoiceId: posted.invoiceId,
      invoiceNo: posted.invoiceNo ?? '',
      draftId: second.invoiceId,
    };
  });
}

/**
 * T-0470: two AUD company bank accounts (A: BSB 062-000, B: BSB 063-000), bank transfer accepted
 * and A designated as the remittance account through maker-checker. Test-only.
 */
export interface RemittanceAccounts {
  /** Account A (062-000), designated. */
  aud: string;
  /** Account B (063-000), not designated. */
  aud2: string;
}

export async function designateRemittanceAccount(
  x: PostedInvoiceFixture,
  bankAccountId: string,
): Promise<void> {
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

export async function addRemittanceAccounts(
  x: PostedInvoiceFixture,
  kms: Parameters<typeof createCompanyBankAccount>[1],
): Promise<RemittanceAccounts> {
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
  await designateRemittanceAccount(x, ids.aud);
  return ids;
}

/** Archive a company bank account (releases its remittance designation, ADR-0079). Test-only. */
export async function archiveRemittanceAccount(
  x: PostedInvoiceFixture,
  bankAccountId: string,
): Promise<void> {
  await x.f.inTenant((trx) => archiveCompanyBankAccount(trx, x.f.companyId, bankAccountId));
}
