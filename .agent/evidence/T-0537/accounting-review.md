# T-0537 with T-0124 AC-1, accounting review 1: record a customer payment in the app

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

Reviewed: feat/T-0537-record-customer-payment at d5d890ba. Date: 2026-12-29 UTC. Reviewer: Claude, the
builder's own provider, so this does not satisfy the cross-provider gate.
Assumptions: Australian company, AUD, GST registered, books started 1 Nov 2026 (balance date 31 Oct).

## Verdict: FAIL (5 majors, no blocker)

The postings, open items, ageing and control account are right. The failures are around them: a payment that the
opening balance already holds, the same payment met a second time from the bank side, and steps the reader cannot take.

## Findings

| # | Severity | Finding |
|---|---|---|
| M1 | MAJOR | A payment dated on or before the balance date is accepted and counts the money twice |
| M2 | MAJOR | A payment recorded first is not offered or named when its bank line comes later |
| M3 | MAJOR | A bank line already entered as income does not warn when the payment is then recorded |
| M4 | MAJOR | The workaround for Accountants and Finance Admins is impossible: they cannot record payments at all |
| M5 | MAJOR | An opening invoice in a foreign currency is shown and compared as if in AUD, and cannot be paid |
| m1-m9 | MINOR | See below |

### M1. Payments the opening balance already holds
Probe: bank 12,400.00 after the opening balance at 31 Oct.
- 100.00 dated 31 Oct, paying opening invoice INV-0991: accepted.
- 70.00 dated 20 Oct, not allocated: accepted. Bank is now 12,570.00.
- Dated 20 Oct and allocated: refused, but only by the ledger ("allocation date ... is before 2026-10-31").

The opening bank balance and debtors already include everything up to 31 Oct, so bank is too high and debtors too low.
A statement that spans the conversion makes this one click, because the date is the line's.
Smallest fix: in `recordReceipt`, refuse a date on or before the live opening balance date, in plain words: "Payments
up to 31 Oct 2026 are already in your opening balances. If the invoice was still owed then, the payment came later:
check the date." Note: a bank transaction from an old line has the same gap in the older code; card it.

### M2. The payment is recorded first, the bank line comes later
This is the usual order. Find matches needs the receipt's reference inside the line. Without it there is no match and no
suggestion, only a rule's. On the transaction page nothing then helps:
- the "owes exactly this amount" warning is silent, because the invoice is paid;
- the "A customer payment?" part is hidden when no customer owes anything, so even the Owner cannot reach "Match";
- "Is this the same payment?" appears only after choosing a customer, and only customers who still owe are listed.

What remains is to post the line to income: bank and income are counted twice. (Read in the code, not run in a browser.)
Smallest fix: on a money-in line, list unmatched receipts of that amount into that bank account within 14 days, whoever
the customer, with "Match", above the transaction form.

### M3. The bank line was entered as income first
`similarReceipts` reads customer receipts only. If the deposit was already posted from the bank page to income, recording
the payment later on the invoice or Receipts page gives no warning: bank and income are both counted twice. RQ-0274 F2
names this pair as the commonest error.
Smallest fix: the same check also returns bank lines of that amount within 7 days on the chosen account that are matched
to a bank transaction, worded "A deposit of this amount is already entered as <entry>, to <account>". The next step needs
an undo: T-0529 is a release condition, so point to it, and until then say to ask the accountant.

### M4. Who can record a payment
DL-1857 and the known limit say others "record the payment on the Receipts page and match it on the statement page".
In the role catalogue `ar.receipt.record` is held by the Owner and the AR Clerk only; the Accountant and Finance Admin do not have it, and the AR
Clerk has no `bank.reconcile`. So the Accountant is told "record it as a customer payment instead" and has no page for
it, and the match itself needs both permissions when the matcher does not propose it.
Smallest fix, without changing roles: let `{receipt_id}` (matching an existing receipt) need `bank.reconcile` only, since
it records no money; tell a person without `ar.receipt.record` to ask the Owner or an AR Clerk; correct DL-1857 and the
limit. Two people then complete the work, which is sound separation of duties.

### M5. Foreign currency
Probe with a GP-043 item, USD 400.00 carried at AUD 550.00. The list says "still owing 400.00" with no currency, while
its `amount` is 550.00 (AUD). An AUD bank line of 400.00 is told that this customer "owes exactly this amount". Paying it
is refused with "open items are in AUD and USD". Nothing wrong is posted, but the page misstates the debt and the
payment cannot be recorded; no known limit says so.
Smallest fix: return and show the currency; leave non-AUD items out of the amount check and make them unselectable
with "paid in USD: not possible yet"; add the known limit. The exchange gain needs its own golden (GP-043 says so).

### Minor
- m1. Cash basis, opening invoice: nothing on the form says that its GST reaches no BAS. The note even suggests that only
  the unallocated part is outside. T-0125 is a release condition, so this is not a release risk. If the form ships first,
  add on the cash basis: "GST on invoices from your old system is not in LedgerForce's BAS yet."
- m2. DL-1856 and RQ-0274 F3 say recorded BAS periods are covered "by the existing guards". They are not on this branch.
  Probe, cash basis: November recorded with 1A 5.00, then a second payment dated 25 Nov is accepted; November becomes
  10.00, December 0.00, no warning. T-0465 will report it. Correct the words, and keep T-0465 merged before release.
- m3. If the similar-payment check fails or is still loading, the form saves without it. Hold the button until it has
  answered, and say so when it failed.
- m4. A reversed receipt is still listed as a similar payment (probed). No page can reverse one until T-0529; exclude it now.
- m5. The owed-amount warning finds one invoice of exactly the amount. Part payments and one payment for two invoices are
  missed. The Owner has the "A customer payment?" part; for others, show one general sentence whenever any customer owes.
- m6. After saving: "allocate it, dated the day you received it". For money received before the invoice that is refused
  (probed: received 3 Nov, invoice 5 Nov). Say "or the invoice's date if that is later". On the cash basis this can move the GST
  to a later BAS; T-0540 lists such receipts. The refusal also says "The payment is dated" when it is the allocation date.
- m7. "Not in this BAS" on a payment form: there is no BAS on the page. Say "not in your BAS yet".
- m8. From a bank line, the part left unallocated is not mentioned after saving; the other two pages do.
- m9. The several-customers limit should add: "do not enter the deposit as a transaction", since nothing will warn.

## The five points

**1. Postings and open items: right.** Receipt journal is GP-002's (bank debit, AR credit with the customer). One receipt
of 700.00 over an opening invoice (500.00) and a normal one (55.00) left 145.00 as credit. AR control 1,165.00 equals the
open items and the ageing total; the opening invoice ages from its own due date (15 Oct); the credit shows under current.
Refused as they should be: over-allocation, another customer, a supplier's bill, a reversed opening balance.
Foreign currency: M5.

**2. Double counting: not yet.** Caught: the same customer and amount within 7 days, Stripe included; double click;
one invoice of exactly the line's amount. Not caught: M2 and M3, both common. Impossible steps: M4, and M3 until T-0529.

**3. GST.** Accruals: a receipt moves nothing, correct. Cash: the normal invoice's part payment gave 1A 5.00 on 55.00,
correct. Opening invoices: none, as known (m1). The note that a bank entry without a GST code is not in the BAS is true
and well placed. "Entered here it would count the sale twice" is true for income, not for the BAS, and fair.

**4. Dates.** After today: refused. Before the invoice: refused in plain words. Before conversion: M1. Lodged BAS: m2.
Locked period: left to the posting engine, and the allocation follows the entry's date (read, not run).

**5. Known limits.** Undeposited funds: honest and acceptable. Several customers: acceptable with m9; both the receipts and
the line stay as reconciling items, so the reconciliation can still tie (read, not run). Owner only: acceptable as a
separation of duties, but the stated workaround is wrong (M4).

## To pass
Fix M1 to M5 with tests; correct DL-1856, DL-1857 and the limits. The minors are advised, m2's words included.

## Run and limits
- One probe file with 12 steps, run three times; the last run used seeded tax codes and gives the figures above
  (zz-t537.db.test.ts in /tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/). The normal invoice in it was
  posted as a journal with its invoice row written directly.
- Targeted tests before the restart: 11 files, 50 passed. One screenshot opened (bank line, 1440).
- Not run: Playwright, verify.sh, the bank-side cases M2 to M4 (from the code), locked periods, Stripe webhooks.
  The permission change was not reviewed for security. No tax source was opened; the GST points rest on RQ-0109 and GP-037.
