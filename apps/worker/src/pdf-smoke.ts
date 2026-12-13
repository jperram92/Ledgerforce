/**
 * The worker image's PDF smoke check (T-0119 AC-1, ADR-0136 rule 2): render the GP-001 tax invoice
 * (1,000.00 services + 250.00 subscription, GST 125.00, total 1,375.00) from the real template with
 * the image's Chromium, without a database. Run at image build time and by the install smoke inside
 * the running worker container (cli/pdf-smoke.ts).
 */
import {
  renderCheckedPdf,
  renderInvoiceHtml,
  type InvoiceDocument,
  type PdfRenderPort,
} from '@ledgerforce/documents';

export const GP001_SMOKE_INVOICE: InvoiceDocument = {
  supplier: { legalName: 'Harbour Co Pty Ltd', abn: '51824753556' },
  customer: { name: 'Acme Pty Ltd', abn: null },
  invoiceNo: 'INV-SMOKE-001',
  issueDate: '2026-11-05',
  dueDate: '2026-11-19',
  currency: 'AUD',
  pricing: 'exclusive',
  lines: [
    {
      description: 'Professional services',
      quantity: '1.0000',
      unitPrice: '1000.0000',
      taxCode: 'GST',
      net: '1000.0000',
      tax: '100.0000',
      gross: '1100.0000',
    },
    {
      description: 'Subscription',
      quantity: '1.0000',
      unitPrice: '250.0000',
      taxCode: 'GST',
      net: '250.0000',
      tax: '25.0000',
      gross: '275.0000',
    },
  ],
  net: '1250.0000',
  tax: '125.0000',
  gross: '1375.0000',
};

/** Render the GP-001 smoke invoice; throws unless the result is a PDF within the stored limit. */
export async function renderSmokePdf(
  renderer: PdfRenderPort,
): Promise<{ bytes: number; sha256: string }> {
  const pdf = await renderCheckedPdf(renderer, renderInvoiceHtml(GP001_SMOKE_INVOICE));
  return { bytes: pdf.content.length, sha256: pdf.sha256 };
}
