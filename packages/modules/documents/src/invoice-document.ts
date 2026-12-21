/**
 * Load a posted sales invoice as the document model the templates render (T-0041). Reads only.
 * With the company's invoice settings (T-0158) it carries the branding, the logo bytes and the
 * accepted payment methods (T-0165), read through @ledgerforce/ar.
 *
 * Remittance details (T-0180, ADR-0079): when the caller renders a customer document and passes the
 * KMS, the company accepts bank transfer and it has a designated remittance account in the
 * invoice's currency, `bankTransfer` carries that account's name, BSB and decrypted number. This is
 * the render path; the returned document must not be stored, logged or published. Without a KMS
 * nothing is decrypted and the block says the details are available on request.
 */
import {
  cleanInvoiceLogo,
  invoiceLogoOf,
  InvoiceSettingsError,
  invoiceSettingsOf,
} from '@ledgerforce/ar';
import { remittanceDetailsOf } from '@ledgerforce/bank';
import type { Database } from '@ledgerforce/db';
import type { Kms } from '@ledgerforce/shared/crypto';
import { sql, type Transaction } from 'kysely';
import type { InvoiceBranding, InvoiceDocument, InvoiceRemittanceView } from './invoice-html.ts';

export class DocumentError extends Error {
  readonly code: 'NOT_FOUND' | 'NOT_POSTED';
  constructor(code: 'NOT_FOUND' | 'NOT_POSTED', message: string) {
    super(message);
    this.name = 'DocumentError';
    this.code = code;
  }
}

/** How a document is loaded for rendering. */
export interface InvoiceDocumentOptions {
  /** Render path only: decrypt the designated remittance account (ADR-0079). */
  readonly kms?: Kms | null;
}

/**
 * The stored logo as it may go to a customer: cleaned again (structure, metadata) because logos
 * saved before T-0195 only had their magic bytes checked; one that fails is left out rather than
 * stopping the invoice (security review r11 F5, ADR-0100 addendum).
 */
function cleanLogo(
  l: Awaited<ReturnType<typeof invoiceLogoOf>>,
): Awaited<ReturnType<typeof invoiceLogoOf>> {
  if (!l) return null;
  try {
    const c = cleanInvoiceLogo(l.contentType, l.content);
    return { contentType: c.contentType, content: c.content };
  } catch (e) {
    if (e instanceof InvoiceSettingsError) return null;
    throw e;
  }
}

export async function loadInvoiceDocument(
  trx: Transaction<Database>,
  companyId: string,
  invoiceId: string,
  opts: InvoiceDocumentOptions = {},
): Promise<InvoiceDocument> {
  return (await loadInvoiceDocumentForRendition(trx, companyId, invoiceId, opts)).doc;
}

/**
 * `loadInvoiceDocument` plus the id of the remittance account the document prints (null when it
 * prints none), from the same read, so a stored rendition can check the account is still the
 * designated, active one when it is stored (T-0461 AC-4, DL-1650). The id is never printed.
 */
export async function loadInvoiceDocumentForRendition(
  trx: Transaction<Database>,
  companyId: string,
  invoiceId: string,
  opts: InvoiceDocumentOptions = {},
): Promise<{ doc: InvoiceDocument; remittanceBankAccountId: string | null }> {
  const h = (
    await sql<{
      status: string;
      invoice_no: string | null;
      issue_date: string;
      due_date: string;
      currency: string;
      pricing: 'exclusive' | 'inclusive';
      net_total: string | null;
      tax_total: string | null;
      gross_total: string | null;
      supplier: string;
      supplier_abn: string | null;
      customer: string;
      customer_abn: string | null;
    }>`
      SELECT i.status, i.invoice_no, to_char(i.issue_date, 'YYYY-MM-DD') AS issue_date,
             to_char(i.due_date, 'YYYY-MM-DD') AS due_date, i.currency, i.pricing,
             i.net_total::text, i.tax_total::text, i.gross_total::text,
             coalesce(c.legal_name, c.name) AS supplier, c.abn AS supplier_abn,
             p.legal_name AS customer, p.abn AS customer_abn
        FROM app.sales_invoice i
        JOIN app.company c ON c.tenant_id = i.tenant_id AND c.id = i.company_id
        JOIN app.party p ON p.tenant_id = i.tenant_id AND p.id = i.party_id
       WHERE i.company_id = ${companyId} AND i.id = ${invoiceId}::uuid`.execute(trx)
  ).rows[0];
  if (!h)
    throw new DocumentError('NOT_FOUND', `invoice ${invoiceId} is not in company ${companyId}`);
  if (h.status === 'draft' || !h.invoice_no || h.gross_total === null) {
    throw new DocumentError(
      'NOT_POSTED',
      `invoice ${invoiceId} is a draft; only posted invoices are tax invoices`,
    );
  }
  const lines = await trx
    .selectFrom('app.sales_invoice_line')
    .select(['description', 'quantity', 'unit_price', 'tax_code', 'net', 'tax', 'gross'])
    .where('invoice_id', '=', invoiceId)
    .orderBy('line_no')
    .execute();
  const settings = await invoiceSettingsOf(trx, companyId);
  const branding: InvoiceBranding | null =
    settings.brandColour || settings.brandAccentColour || settings.logo
      ? {
          colour: settings.brandColour,
          accentColour: settings.brandAccentColour,
          logo: settings.logo ? cleanLogo(await invoiceLogoOf(trx, companyId)) : null,
        }
      : null;
  let bankTransfer: InvoiceRemittanceView | null = null;
  let remittanceBankAccountId: string | null = null;
  if (opts.kms && settings.acceptedPaymentMethods?.includes('bank_transfer')) {
    const r = await remittanceDetailsOf(trx, opts.kms, companyId, { currency: h.currency });
    if (r) {
      bankTransfer = { accountName: r.accountName, bsb: r.bsb, accountNumber: r.accountNumber };
      remittanceBankAccountId = r.bankAccountId;
    }
  }
  const doc: InvoiceDocument = {
    supplier: { legalName: h.supplier, abn: h.supplier_abn },
    customer: { name: h.customer, abn: h.customer_abn },
    invoiceNo: h.invoice_no,
    issueDate: h.issue_date,
    dueDate: h.due_date,
    currency: h.currency,
    pricing: h.pricing,
    lines: lines.map((l) => ({
      description: l.description,
      quantity: l.quantity,
      unitPrice: l.unit_price,
      taxCode: l.tax_code,
      net: l.net ?? '0',
      tax: l.tax ?? '0',
      gross: l.gross ?? '0',
    })),
    net: h.net_total ?? '0',
    tax: h.tax_total ?? '0',
    gross: h.gross_total,
    branding,
    acceptedPaymentMethods: settings.acceptedPaymentMethods,
    bankTransfer,
  };
  return { doc, remittanceBankAccountId };
}
