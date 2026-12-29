---
id: RQ-0276
title: Undoing a posted manual journal, customer receipt or supplier bill — which states allow a reversal and what to do instead
status: answered
opened: 2026-12-29
resolved: 2026-12-29
opened_by: claude
linked_tasks: [T-0529, T-0465, T-0537, T-0538]
linked_adrs: [ADR-0154, ADR-0140, ADR-0026]
superseded_by:
---

# RQ-0276 — Undo a posted document (T-0529 AC-1)

## Question

The pages say a correction is a reversal, but no route reaches `reverse()` (packages/ledger,
T-0032, GP-019). Which posted manual journals, customer receipts and supplier bills may be undone
by a reversal, in which states must the app refuse and say what to do instead, who may undo, and
how do two people acting at once get one result?

## Sources

- S1 LedgerForce: `packages/ledger/src/reversal.ts` (mirror entry, `reversed` status, refuses an
  allocated document: postings.md Q11), GP-019 (Approved), design §3.3 (posted is immutable),
  §3.5 (period classes; a reversal is never back-dated into a locked period), §6.4–6.5 (SoD).
- S2 LedgerForce: `reverseSingleSupplyReceipt` (T-0231: last in first out, refused after
  finalisation or cancellation, BAS treatment `error_correction`); `packages/connectors/stripe`
  refund-failed (reverses an allocation first, then the entry).
- S3 LedgerForce: bank matching and reconciliation (`unmatchLine` refused under a completed
  reconciliation, DL-0326; lock order bank account → line, T-0454); payment batches
  (`createPaymentBatch` holds the company's batch advisory lock; a released batch posts GP-009 on
  confirmation); subledger `allocate` takes `lf.open_item:<id>` advisory locks.
- S4 Xero (community and partner guides; Xero Central returns no extract here): a paid bill is
  voided only after its payment is removed; a reconciled payment must be unreconciled first;
  "Remove & Redo" redoes the whole (batch) payment.
  https://help-unleashed.theaccessgroup.com/en/articles/11582218-delete-or-void-incorrect-transactions-in-xero ,
  https://www.saasant.com/blog/remove-payment-from-invoice-bill-xero ,
  https://productideas.xero.com/forums/967139-purchase-orders-bills-inventory/suggestions/50792879-bills-edit-bills-after-batch-payment-has-been-re
- S5 QuickBooks Online: void keeps the record with nil effect; bills cannot be voided (bill
  payments can); for a closed period, post a reversing entry dated in the open period; a voided
  reconciled item must be reconciled again.
  https://quickbooks.intuit.com/learn-support/en-au/manage-lists/void-or-delete-transactions-in-quickbooks-online/01/262760 ,
  https://quickbooks.intuit.com/learn-support/en-us/help-articles/void-a-transaction-in-another-period/00/261864
- S6 MYOB AccountEdge: with "Transactions CAN'T be Changed; They Must be Reversed", a reversal
  is a new transaction with the same accounts and amounts; the original stays.
  https://help.accountedge.com/ae04/mac/company-106.htm ,
  https://help.accountedge.com/ae07/mac/transactions-48.htm
- S7 ATO, correcting GST errors (search extracts; the site refuses this network): a credit error
  can be corrected in a later BAS within the time limit; a debit error within the time and value
  limits (e.g. $12,500 under $20m turnover); not when the period is under compliance activity or
  the error was already corrected elsewhere.
  https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/correcting-gst-errors/how-to-correct-gst-errors ,
  https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/correcting-gst-errors/gst-errors-that-cannot-be-corrected-on-a-later-bas

## Findings

1. **Reverse, never edit or delete** (S1, S5, S6). Every system keeps the original and adds a
   mirror; LedgerForce already has it (GP-019 covers any entry: every line swapped, same
   accounts, tax codes, parties and dimensions). No new golden posting is needed.
2. **Settlement first** (S1 Q11, S4, S5). A document whose open item another document settled
   cannot be voided alone: Xero removes the payment first; QuickBooks cannot void bills. A
   receipt is itself the settling document, so undoing it means undoing its allocations (the
   invoices are open again), which the refund-failed flow already does (S2).
3. **Bank first** (S3, S4, S5). A matched entry is unmatched first; under a completed
   reconciliation it cannot be unmatched (DL-0326), so a new transaction is recorded instead.
4. **Periods** (S1 §3.5, S5). The reversal is dated in an open period, never back-dated; a
   locked original is fine.
5. **BAS** (S7, T-0465). A reversal dated after a lodged period corrects it in a later BAS (the
   ATO's route within its limits); a reversal dated inside a lodged period is a change of that
   period and appears in T-0465's list (DL-1798) to be answered.
6. **Race today.** `reverse()` checks "open = original" before taking the open-item locks, so an
   allocation committed in between makes a partly allocated document `reversed`. The shared undo
   must take the open-item locks first.

## Conclusion

One shared function in `packages/ledger` (lock, check, post the mirror through the engine, close
the open items, record the reversal), called by three thin document wrappers; the states are in
T-0529's plan table. SoD and permissions in ADR-0154 (security; independent review).
