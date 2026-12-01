---
id: RQ-0197
title: Single-supply GP-022 final invoices (cash basis, nothing attributed) — build details left open by RQ-0192 (price change, application record, refusals, delivery order)
status: answered
opened: 2026-11-29
resolved: 2026-11-29
opened_by: claude
linked_tasks: [T-0249]
linked_adrs: [ADR-0089]
superseded_by:
---

# RQ-0197 — Build details of the single-supply GP-022 final invoices

## Question

RQ-0192 Q5–Q7 decided *what* T-0249 builds: the cash-basis final invoice by Approved GP-022
(DL-0985), the nothing-attributed final invoice as an ordinary GP-022a invoice that finalises the
contract (DL-0986), and the `ar.invoice.posted` event on every final invoice. Before code, five
build questions are open:

- **Q1** A final price that differs from the contract's known net on a GP-022a path (cash basis,
  nothing attributed): accepted as is, accepted only with a variation agreed on the invoice date,
  or refused? Does it produce adjustment-note particulars?
- **Q2** Which document is the 22b application's source, and does it need its own table?
- **Q3** Which refusals of the GP-045 path apply to the GP-022a paths?
- **Q4** Where is NO_BILLING_TO checked, and what does the event carry?
- **Q5** How are the GST amounts of 22a and 22b computed (rounding)?
- **Q6** Can the primary law be read now?

## Sources

1. `Docs/accounting/postings.md` (Approved): GP-022 (22a final invoice: Dr AR / Cr revenue coded
   GST / Cr GST collected; 22b: Dr CUSTOMER_PREPAYMENTS coded, tax −GST of the prepayment / Dr GST
   collected / Cr AR; "GST on the project 300.00 + 1,000.00 − 300.00 = 1,000.00"; subledger
   "prepayment unapplied 0.00"), GP-020 (receipt fields; `supply_type` single), GP-023a (total
   invoice rule, residual to the largest line), GP-040 Tax/BAS note (cash basis: GP-020 receipts,
   final invoice applies them by GP-022, s 29-5(2)), GP-045 (accruals final invoice; adjustment-
   note particulars only because GST was attributed earlier on the contract price).
2. RQ-0192 Q5–Q7 and DL-0985..DL-0987; RQ-0178 Q1 (the final invoice is a register invoice), Q5;
   ADR-0089 R6, R8 (no document dated after a basis change on an open contract), R11.
3. Code: `packages/modules/ar/src/prepayments.ts` `applyPrepayment` (the general GP-022b: source
   `ar_prepayment_application`, AR credit allocated to the invoice item, tax = the prepayment's
   GST); `packages/modules/ar/src/invoices.ts` `approveInvoice` (recipients = active Billing To
   contacts with e-mail, ordered; NO_BILLING_TO before anything is posted; payload invoiceId,
   invoiceNo, entryId, partyId, gross, recipients; revenue grouped by account and tax code);
   `packages/modules/tax/src/gst.ts` `computeTax` (company `tax_rounding`: total_invoice |
   per_line_2dp); `packages/modules/ar/src/single-supply*.ts` (receipts on the cash basis post
   GP-020 with the contract dimension; the contract view excludes reversed receipts, T-0231).
4. How comparable systems treat a cash-basis customer prepayment applied to the final invoice
   (public help documentation as known to the builder; outside hosts are blocked by the proxy, not
   re-fetched, probe below): Xero (cash-basis GST reports a prepayment in the period received and
   the allocation to the invoice moves nothing further for the allocated part), MYOB Business
   (customer deposits applied to the invoice; on cash basis GST follows the payment), QuickBooks
   Online AU (cash-basis BAS reports GST on payments; an unapplied payment applied later to the
   invoice reports no second GST), Odoo (cash-basis taxes create the tax entry on reconciliation
   of the payment). All four report GST once on the cash received and the invoice price is the
   price issued — no adjustment document arises from the invoice differing from a quoted price
   when no GST was attributed on that quote.
5. Probe of primary sources on 2026-11-29: `.agent/evidence/T-0249/primary-source-probe.txt`
   (legislation.gov.au and austlii.edu.au: CONNECT refused, curl exit 56; ato.gov.au: HTTP 403).

## Findings

**Q1 — price change on a GP-022a path.** On both GP-022a paths no GST was attributed on the
contract's known price: on the cash basis GST is attributed only to the extent of the cash received
(each GP-020 receipt, GP-040 note), and with nothing attributed nothing was reported at all. The
22a invoice states GST on the final price, and 22b removes exactly the GST already reported on the
receipts. No earlier attribution is decreased or increased by the invoice itself, so no adjustment
event and no adjustment-note particulars arise (RQ-0192 Q6, source 4). The *contract record*,
however, carries a known net that was used to cap receipts (ABOVE_CONTRACT_TOTAL) and a variation
agreed on another date needs the contract-variation document (T-0232 owns it). To keep one rule for
the contract record on every path and leave T-0232's scope intact, a final price that differs from
the known net is accepted exactly as on GP-045: only with a price change agreed on the invoice date
and a reason of 1–500 characters (otherwise VARIATION_NOT_ON_INVOICE_DATE); the finalisation row
stores the change (net, and the GST on the change itself, signed like the change — as on GP-045;
the finalisation CHECKs of 0078 require that GST to be zero without a change and of the change's
sign, which a difference of two separately rounded document totals does not guarantee under
per-line rounding — found by the SS-PLAT-217 property under a per-line mutation). The GST
*charged* is always the GST on the final price. `adjustmentNote` is always null on GP-022a paths.
CHANGE_EXCEEDS_LINE does not apply (there is no uncoded line to carry the change).
**Confidence: high** for the GST treatment (follows the Approved goldens), medium for keeping the
invoice-date rule (a product choice, conservative: never less strict than GP-045).

**Q2 — 22b source and record.** The 22b entry has source type `ar_prepayment_application`
(GP-022, RQ-0192 Q5) and source id = the **contract**, the same source the GP-020 receipts it
applies carry (`ar_prepayment`, contract id); idempotency key
`ar-single-supply-final-apply:<contract>`. The finalisation row (0078) keeps the 22a entry; the
view finds the 22b entry by (source type, source id). Both entries are fixed by allocation (the
22b AR credit is allocated to the 22a debit item), so neither can be reversed (postings.md Q11);
the contract is finalised, so no further contract document can be dated. No new table is needed:
**migration 0091 is not used.**

**Q3 — refusals on GP-022a paths.** Kept: not open, bad dates/lines, basis changed (R8), tax code
not in force, missing party profile, VARIATION_NOT_ON_INVOICE_DATE (Q1), BELOW_CASH_RECEIVED (a
cash-basis invoice below the cash received would need a credit and a refund no golden covers),
NO_BILLING_TO (Q4). Lifted: CASH_BASIS_NOT_BUILT and NOTHING_ATTRIBUTED. An accruals contract
with no attribution but non-reversed receipts cannot arise (LIFO reversal, T-0231); if seen, it is
refused INVALID_SINGLE_SUPPLY as an inconsistent contract rather than invoiced.

**Q4 — delivery.** As `approveInvoice`: recipients are read and NO_BILLING_TO is refused before
anything is written (numbers, invoice, entries); the event `ar.invoice.posted`, aggregate
`sales_invoice`, payload `{ invoiceId, invoiceNo, entryId, partyId, gross, recipients }` (gross =
the invoice's gross total, as for ordinary invoices) is published in the same transaction after the
entries and the finalisation row. On a replay (same idempotency key) nothing is published again.
`finaliseSingleSupply` takes the same `InvoiceDeps` as `approveInvoice` (outbox required; posting
options optional) — an API signature change inside the module; no route calls it yet.

**Q5 — GST computation.** 22a: `computeTax` over the printed lines, exclusive, with the company's
`tax_rounding` — exactly an ordinary invoice (GP-023a by default); revenue grouped per account and
tax code as `approveInvoice` does. 22b: the sums of the non-reversed receipts' stored net and GST
(each receipt's GST was rounded at receipt). Then GST reported for the contract = Σ receipts' GST +
22a GST − Σ receipts' GST = GST on the final price, whatever the rounding of each receipt.

**Q6 — primary law.** Still unreachable (source 5). The GST Act s 29-5(2) and the ATO cash-basis
guidance remain **unread**; this record rests on the Approved goldens and RQ-0192, and claims no
primary text.

## Conclusion

Q1 price change only as agreed on the invoice date; no adjustment note on GP-022a paths. Q2 22b
sourced to the contract, no new table, migration 0091 unused. Q3 refusals kept as listed;
CASH_BASIS_NOT_BUILT and NOTHING_ATTRIBUTED lifted. Q4 NO_BILLING_TO first, event as approveInvoice,
not re-published on replay. Q5 22a by computeTax with the company rule, 22b from the receipts.
Q6 unread, recorded. Decisions DL-1040..DL-1044.
