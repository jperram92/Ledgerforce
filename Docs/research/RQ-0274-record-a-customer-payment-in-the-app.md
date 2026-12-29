---
id: RQ-0274
title: Recording a customer payment in the app — the form, a payment from a bank statement line, duplicates, dates and a tax code on bank entries (T-0537)
status: answered
opened: 2026-12-28
resolved: 2026-12-28
opened_by: claude
linked_tasks: [T-0537, T-0540, T-0539, T-0534, T-0501]
linked_adrs: []
superseded_by:
---

# RQ-0274 — Record a customer payment in the app (T-0537)

## Questions

- **Q1.** What exists: the receipt API, the bank match, the bank transaction form? What is missing?
- **Q2.** How do comparable systems record a customer payment and a payment that arrives on a bank
  statement, and how do they stop the same money being entered twice?
- **Q3.** Undeposited funds: offer it?
- **Q4.** Dates: future, before the invoice, locked periods and recorded BAS periods.
- **Q5.** Permissions for a route that records a receipt *and* matches a statement line.
- **Q6.** A tax code on a bank entry (AC-3) and money from a customer with open invoices.
- **Q7.** Payment links and Salesforce after a receipt from the page (T-0501).

## Findings

**F1 (Q1, code on `claude/loving-lovelace-nozqpk` e41735e1).**
- `POST /ar/receipts` (T-0046, T-0151) records, posts and allocates in one transaction:
  `ar.receipt.record`, Idempotency-Key required, 201 new and 200 replay. It is given the posting
  outbox, so the entry raises `ledger.entry.posted` (T-0501 security review M1, DL-1794).
- Allocation is dated on the entry's date (DL-1455), which the lock-date policy may move. Nothing
  compares it with the invoice's issue date, and nothing refuses a receipt dated in the future.
- `GET /ar/receipts` lists receipts with the unallocated amount. No route lists a customer's open
  invoices with their open amounts: the page can only read one invoice's payment status.
- The bank module matches a line to a receipt automatically (`auto_exact`) or by accepting a
  suggestion (`acceptSuggestion`), both through `recordMatch`. There is no way to match a line to a
  receipt that the matcher did not suggest, and no way to create a receipt from a line.
- `POST /bank-rec/lines/:id/transaction` accepts `tax_code_id` per counter line (T-0149), but the
  page (`TransactionPage.tsx`) sends none, so money entered there is in no BAS
  (`.agent/evidence/T-0534/accounting-check-ac1.md`).
- `UNDEPOSITED_FUNDS` is a system role and the receipt API accepts `deposit_to.undeposited`, but no
  route or page records a bank deposit of several undeposited receipts. A line could only be matched
  to one receipt at a time, and that receipt's entry moves the undeposited funds account, not the
  bank account, so the 0056 match guard refuses it.

**F2 (Q2, comparable systems).**
- Xero: a payment is recorded on the invoice ("Receive a payment") or created from the statement
  line during reconciliation; "Find & Match" matches a line to existing payments and can split one
  line across several. Suggestions use amount and name, and users report wrong matches when two
  customers share a name ([Xero product ideas, Find and Match](https://productideas.xero.com/forums/967136-banking-chart-of-accounts/suggestions/51962736-when-reconciling-if-a-bank-statement-line-equals);
  [match several payments to one invoice](https://productideas.xero.com/forums/967136-banking-chart-of-accounts/suggestions/44960404-bank-reconciliation-match-multiple-payments-to-o);
  [Pinch help, Xero reconciliation](https://helpdesk.getpinch.com.au/xero-how-does-reconciliation-work-0)).
- QuickBooks Online: "Receive payment" to a bank account or to Undeposited Funds ("Payments to
  deposit"), then a bank deposit groups them. The most common error Intuit describes is the same
  money entered twice: a payment recorded by hand and the bank feed's deposit added again. The advice
  is to match the feed to the recorded payment instead of adding it
  ([Intuit: duplicate transactions from bank feeds](https://quickbooks.intuit.com/learn-support/en-us/help-article/duplicate-transactions/fix-duplicate-transactions-quickbooks-online-bank-feeds/L1fjxl88f_US_en_US);
  [community: duplicate deposits, one as payment and one as deposit](https://quickbooks.intuit.com/community/banking-4/duplicate-deposits-one-as-payment-and-one-as-deposit-22180);
  [community: avoid recording a Payments transaction twice](https://quickbooks.intuit.com/community/reports-and-accounting-5/how-do-i-avoid-recording-the-same-quickbooks-payments-transaction-twice-in-quickbooks-online-56365)).
- So both have the two ways in (invoice and statement line), and both have a duplicate problem
  that matching instead of adding solves.

**F3 (Q4).** `post()` already applies the lock-date policy and refuses closed periods; T-0465
guards recorded BAS periods. An allocation before the invoice's issue date has no meaning (the
invoice did not exist yet) and would put a payment against the invoice in a BAS period before it.
"The future" depends on the time zone: no company time zone is stored, so a day is in the future only
when it is later than today anywhere (UTC+14). One day of tolerance east of Australia; never refuses a
real Australian today.

**F4 (Q5).** `RequirePermission` takes one permission; the route needs both `ar.receipt.record` and
`bank.reconcile`. Adding more permissions that must all hold is additive: a route with one keeps
exactly its metadata and `RouteAccess`, the interceptor checks each of the others the same way
(roles, then token scopes), and a step-up applies when any of them is a step-up permission.

**F5 (Q6).** Section 3 of the T-0534 check: a tax code on the transaction page, or the note. Money
from a customer that pays an open invoice, entered there with a tax code, counts the sale twice
(the invoice's GST and again on the bank entry). The page cannot know the customer from a statement
line, so it looks for open invoices with exactly the line's amount and names them.

**F6 (Q7).** The page calls the same API with the posting outbox, so the link check runs as for an
API receipt; the route from a statement line must pass the outbox too.

## Conclusion (DL-1856)

1. `RecordPaymentForm` on the invoice page and the Receipts page: customer, date, amount, bank
   account, method, reference, invoices with their open amounts; one Idempotency-Key until success.
   **Undeposited funds is not offered** (F1): added to T-0539's known limits.
2. Before saving: receipts of the same customer with the same amount within 7 days (Stripe included)
   are shown with "Is this the same payment?"; the person can go on. On a statement line the page
   offers to match that receipt instead.
3. `POST /bank-rec/lines/:id/receipt`, needing `bank.reconcile` **and** `ar.receipt.record`: a new
   receipt dated on the line, for the line's amount, deposited to the line's bank account, matched in
   the same transaction; or `{receipt_id}` to match an existing receipt. Bank function
   `matchLineToReceipt`, through `recordMatch`.
4. Dates: refused after today anywhere (UTC+14); an allocation before the invoice's issue date is
   refused in plain words; locked periods and recorded BAS periods by the existing guards.
5. The unallocated amount is explained in one sentence in the words of T-0534 section 3.
6. Transaction page: a tax code select and the note; with a tax code on money in, open invoices of
   exactly that amount are named with the double-counting warning and a link to record the payment.
7. One deposit paying for several customers: said on the page; a known limit.
8. A test that the receipt from a statement line raises `ledger.entry.posted` (link check).

## Amendment (2026-12-29, DL-1856) — conclusion 6 as built

The transaction route posts the bank line against **one gross counter line**. A GST code on that line
would need the GST worked out and posted on its own line, which the page cannot do (no accounting in the
browser) and the route does not do. So the page carries the note only (AC-3's second option), and the
double-counting warning is shown on any money-in line for which a customer owes exactly that amount,
with the payment form on the same page for people who hold both permissions. A tax code with a
server-side GST split remains possible later as a new posting shape with its own golden posting.
