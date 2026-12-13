/**
 * Adjustment note template (T-0293, ADR-0140 R4, RQ-0243 Finding 1). Pure and escaped like the
 * invoice template (ADR-0045 rule 1). Prints every particular of an issued note: the title
 * "Adjustment note", its number (credit-note series) and date of issue, the supplier with its ABN,
 * the customer (ABN when held), the reason, the earlier document adjusted and the decrease net,
 * GST and total. Rendered to PDF with PdfRenderer like invoices; the data come from the ar module's
 * `adjustmentNoteOf`.
 */
import { escapeHtml, formatAbn, formatDate, formatMoney } from './invoice-html.ts';

export interface AdjustmentNoteDocument {
  readonly adjustmentNoteNo: string;
  readonly issueDate: string;
  /** Date of the document whose decrease the note records. */
  readonly sourceDate: string;
  readonly supplier: { readonly legalName: string; readonly abn: string | null };
  readonly customer: { readonly name: string; readonly abn: string | null };
  readonly contractReference: string;
  readonly reason: string;
  readonly adjusts: string;
  readonly decreaseNet: string;
  readonly decreaseTax: string;
  readonly decreaseGross: string;
}

export function renderAdjustmentNoteHtml(d: AdjustmentNoteDocument): string {
  const e = escapeHtml;
  const abn = (v: string | null) => (v ? `<br>ABN ${e(formatAbn(v))}` : '');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Adjustment note ${e(d.adjustmentNoteNo)}</title>
<style>body{font-family:Helvetica,Arial,sans-serif;font-size:10.5pt;margin:0 auto;max-width:180mm;padding:8mm}
table{width:100%;border-collapse:collapse}th,td{padding:2mm 1.5mm;text-align:left;vertical-align:top}
th{font-weight:normal;color:#333;width:40%}td.amount{text-align:right;white-space:nowrap}
table.amounts{margin-top:6mm}table.amounts td{border-bottom:1px solid #ccc}
tr.total td{font-weight:bold;border-top:1px solid #333;border-bottom:none}
.parties{display:flex;flex-wrap:wrap;gap:8mm;margin:4mm 0}.parties div{flex:1 1 60mm}</style></head>
<body>
<h1>Adjustment note</h1>
<div class="parties">
<div><strong>From</strong><br>${e(d.supplier.legalName)}${abn(d.supplier.abn)}</div>
<div><strong>To</strong><br>${e(d.customer.name)}${abn(d.customer.abn)}</div>
</div>
<table>
<tr><th>Adjustment note number</th><td>${e(d.adjustmentNoteNo)}</td></tr>
<tr><th>Date of issue</th><td>${e(formatDate(d.issueDate))}</td></tr>
<tr><th>Contract</th><td>${e(d.contractReference)}</td></tr>
<tr><th>Adjusts</th><td>${e(d.adjusts)}</td></tr>
<tr><th>Date of the change</th><td>${e(formatDate(d.sourceDate))}</td></tr>
<tr><th>Reason</th><td>${e(d.reason)}</td></tr>
</table>
<table class="amounts">
<tr><td>Decrease (excluding GST)</td><td class="amount">${formatMoney(d.decreaseNet)}</td></tr>
<tr><td>GST</td><td class="amount">${formatMoney(d.decreaseTax)}</td></tr>
<tr class="total"><td>Total decrease</td><td class="amount">${formatMoney(d.decreaseGross)}</td></tr>
</table>
<p>This adjustment note records a decreasing adjustment of GST of ${formatMoney(d.decreaseTax)}.</p>
</body></html>`;
}
