---
id: RQ-0273
title: Paying suppliers from start to finish in the app (UC-06 part 1) — adding suppliers, the payable-bills proposal, confirming a batch, remittance advices, and segregation for one or two people
status: answered
opened: 2026-12-28
resolved: 2026-12-28
opened_by: claude
linked_tasks: [T-0538, T-0531]
linked_adrs: [ADR-0153]
superseded_by:
---

# RQ-0273: Paying suppliers from start to finish (UC-06 part 1)

Part 2 of T-0538 covers one payment the bank refuses after confirmation: GP-063, the bank-statement
match, and locked periods. It has its own research record once part 1 is with the reviewers
(coordinator, 2026-12-28). This record covers part 1 only.

## Questions

- **Q1.** Where do suppliers come from, and what must "Add a supplier" ask? What should the screen
  say about a supplier without an ABN?
- **Q2.** What counts as the same supplier, and what happens to a customer who is also a supplier?
- **Q3.** Which bills can be paid, which cannot, and how does the person creating a batch know why?
  How is the batch kept to what the person saw?
- **Q4.** When may a batch be confirmed as paid? What does the app say about a released batch
  that has not been confirmed?
- **Q5.** What does segregation of duties ask of a business with one or two people?
- **Q6.** Remittance advices:
  - Why does none go out today, and would old confirmations replay once the handler is registered?
  - What may an advice show?
  - What does the batch page show, and how is an advice sent again?
- **Q7.** How do comparable systems do the same flow?
- **Q8.** (Added 2026-12-29, T-0124 AC-2.) How are bills brought over at conversion paid, and is
  GP-009 enough for them, or do they need a new golden posting?

## Findings

### Q1 — Suppliers are added in LedgerForce; a supplier without an ABN

- **Source of suppliers.** Design §4 makes Salesforce the master of customers, not of suppliers.
  - In code, an Account becomes a supplier only when its Type has a row in
    `app.salesforce_profile_mapping` (`mapParty`, packages/connectors/salesforce/src/inbound/apply.ts).
  - On this branch nothing in production code fills that table. On T-0516's branch the AU template
    maps only "Supplier". Salesforce's standard Account Type picklist has no Supplier or Vendor
    value (from memory; T-0520 confirms in a real org).
  - Most orgs therefore hold no suppliers. The coordinator decided (DL-1852): suppliers are added in
    LedgerForce, and Salesforce is a second source. T-0519 maps "Supplier" and "Vendor".
- **What a supplier record needs to be paid and booked** (packages/modules/parties, migration 0011
  and 0033):
  - legal name, optional trading name, optional ABN (checksum, `abnIsValid` / `normaliseAbn`);
  - an address;
  - a Remittance contact with an email, which `resolveRecipients(..., 'remittance')` uses;
  - a supplier posting profile (`app.party.supplier_profile_id`). The AU template
    (au-services-smb.json) seeds only DOMESTIC_SUPPLIER; it has an overseas customer profile but
    no overseas supplier profile. The form defaults to Domestic supplier and offers any other
    supplier-kind profile the company has (none in a new company, so no overseas choice appears
    there). Adding an overseas supplier profile to the template is left to T-0516's owner.
  - Bank details are a separate, verified change (T-0053), never part of creating the record.
- **No ABN: what the ATO says.** Pay As You Go withholding, Taxation Administration Act 1953
  Sch 1 s 12-190 "Recipient does not quote ABN" (heading confirmed in the legislation's table of
  contents; operative text not retrieved).
  - A business paying a supplier who has not quoted an ABN generally withholds tax at the top
    rate, 47%, from a payment for a supply made in the course of an enterprise. It reports and pays
    the amount to the ATO.
  - This applies when the total payment is more than **$75 excluding GST**. Splitting a supply into
    amounts of $75 or less does not avoid it.
  - Exceptions:
    - the supplier gives a "Statement by a supplier" that the supply is private or domestic, or a
      hobby, or that it is not made in carrying on an enterprise. This exception is not open to a
      company, partnership or trust supplying through its business;
    - the payment is exempt income of the supplier (for example some charities);
    - other exceptions on the ATO's "payments you don't withhold from" page. That page refused
      automated fetches (HTTP 403); its content was read only from search extracts.
  - Sources: ATO, "Withholding if ABN not provided" and "Payments you don't withhold from" (both
    under PAYG withholding → withholding from suppliers; search extracts, updated June 2025); ATO
    form "Statement by a supplier not quoting an ABN"; legislation.gov.au compilation of TAA 1953
    (s 12-185 thresholds by regulation, s 12-190).
  - The ATO's scrap-metal code uses $82.50 GST inclusive, which is the same $75 plus GST. That
    figure is industry-specific; it confirms the threshold is GST exclusive.
- **Conclusion.**
  - The supplier page states this and computes nothing: no withholding amount and no posting.
  - Wording: "No ABN recorded. If you pay this supplier more than $75 (excluding GST) for something
    supplied to your business, the ATO generally requires you to withhold 47% and pay it to the ATO,
    unless the supplier gives you a signed Statement by a supplier or another exception applies.
    LedgerForce does not work out or record withholding; ask your accountant."
  - The proposal flags such suppliers ("No ABN: withholding may apply") without blocking payment.
    Withholding itself is out of scope (design §2 has no PAYG withholding for suppliers). Whether
    to block is a later product decision; recorded in DL-1854.

### Q2 — One party, several roles; duplicates

- `app.party` has no unique ABN. A business can legitimately have one ABN with several branches.
- `app.party_role` holds the roles, and a party can have customer and supplier profiles at once
  (migration 0033).
- Decision (coordinator):
  - the same ABN, or the same name where there is no ABN, is said and that record is offered;
  - an existing customer gets the supplier role added instead of a second record.
- API shape:
  - 409 `party_exists` with the matching parties' id, legal name, roles and masked ABN;
  - the client then calls `POST /ap/suppliers/:partyId/supplier-role`;
  - for the same name without an ABN, the client may resend with `confirm_different_business: true`,
    recorded in the audit row;
  - the same ABN is never overridden.
  - Archived parties count as matches, so they are offered and not silently duplicated. Restoring
    one is the edit action.
- **Salesforce-linked supplier.** The fields Salesforce writes (legal name, currency, billing
  address: `mapParty`) are read-only in LedgerForce, with the reason shown. Salesforce changes never
  remove the supplier role or touch bank details. The inbound mapper only inserts or reactivates
  roles; T-0519's mapping change keeps that, and a test here covers it.

### Q3 — Payable bills and the proposal

- `createPaymentBatch` (payment-batches.ts) takes every bill with `status = 'posted'` (approved:
  approval posts GP-008) due by `due_by`, with an open AP amount, that no live batch pays.
  - It records BANK_DETAILS_COOLING_OFF and NO_VERIFIED_BANK_DETAILS exclusions with
    `payable_from`.
  - Bills that are not approved, or are already in a live batch, are left out with no word.
- Decision (coordinator point 5): one function decides what is payable, for both the proposal and
  the create route.
  - Reasons: NOT_APPROVED, IN_LIVE_BATCH (batch number), NO_VERIFIED_BANK_DETAILS,
    BANK_DETAILS_COOLING_OFF (payable from), and NOT_DUE when asked.
  - Ordered oldest due first, with the total and the release rule it falls under (one releaser,
    or two above `batch_two_releasers`, default $10,000).
  - PAYMENT_RETURNED is part 2.
- **What the person saw.** The create body carries `seen: [{bill_id, amount}]` and the same for
  refunds. A seen bill that is no longer payable, or whose open amount changed, refuses the create
  with 422 `proposal_changed`, naming each bill and the reason. Nothing is left out silently.
  - A payable bill that was not in `seen` is not paid; the person did not see it.
  - Without `seen` the create keeps its current behaviour, for existing callers (DL-1854). The web
    always sends it.

### Q4 — Confirming a batch

- `confirmPaymentBatch` refuses a date before the batch's payment date. Confirmation is when the
  money left the bank (UC-06 step 5; GP-009 posts on that date).
- Decision (coordinator point 6):
  - The API refuses a date before the batch's final release (the release date in the report time
    zone, `app.sod_settings.report_timezone`) or after today in that zone.
  - The page says to confirm when the bank shows the payment.
  - Existing module callers are unchanged: the rule sits in an option that the API route always
    passes (DL-1854). Module tests confirm dated batches released "now", which is why the rule is
    not forced on every caller.
- **Stale release.** A batch released and not confirmed for 5 days is marked on the batch list
  (`awaiting_confirmation_days`), because its bills still look unpaid. BECS settles direct credits
  the next business day (AusPayNet BECS Procedures). Five calendar days covers a long weekend plus
  a public holiday.

### Q5 — Segregation for one or two people (design §6.5; packages/shared/src/sod/rules.ts)

- The rules for UC-06:
  - SOD_BANK_DETAIL_SELF_VERIFY (requester ≠ verifier);
  - SOD_BATCH_SELF_RELEASE (creator ≠ releaser);
  - SOD_BATCH_SAME_RELEASER (two distinct releasers above the threshold);
  - SOD_BATCH_SELF_APPROVAL.
  All four have `smallTeamException: true`.
- `evaluateSod` allows a conflict only when small-team mode is on, nobody else holds the
  permission, and the request carries `sod_exception {reason, external_reviewer_id?}`. That is
  recorded (`app.sod_exception`) and listed in the weekly control-exceptions report.
- **One person:** each of those steps asks for its reason once per action.
- **Two people** (A and B): A requests and B verifies; A creates and B releases. Above the
  threshold the second release can only come from A, so it needs an exception.
- **No exception:**
  - the cooling-off (24 h default, `app.bank_detail_settings`) is a wait, not an SoD rule;
  - confirming and cancelling have no SoD rule (ADR-0116, T-0057).
- The pages say in one sentence why the reason is asked. They reuse the BillPage and
  InvoicePage exception prompt.

### Q6 — Remittance advices (T-0531)

- **Why none go out.** `remittanceAdviceHandler` exists but is never registered in
  apps/worker/src/main.ts.
- **Replay.** `deliver` (packages/outbox/src/deliver.ts) keeps one inbox row per (event, handler).
  An event delivered before the handler existed has no row for it.
  - If that event's job is delivered again (a retry, a dead-letter replay, a re-publish), a newly
    registered handler would run it, and an old confirmation would send.
  - So the handler checks a cutoff the migration records (`remittance_auto_from`, the migration
    time). A confirmation before it sends nothing by itself, but can still be sent from the batch
    page.
  - A test delivers an old confirmation event with the handler registered, before the
    registration.
- **Contents.** Today the advice reads the company's live name. The T-0489 rule (documents use
  their own stored values) asks for values stored at confirmation instead.
  - Stored: the payer name and ABN at confirmation, and per supplier the account's last three
    digits, from `party_bank_account` through the batch item's `bank_account_id`.
  - Never more than the last three digits (ADR-0018 masks to 3).
- **Status and resend.**
  - A table records per supplier and batch: sent or no recipient, masked recipients, time, and who
    sent it again.
  - A supplier without a Remittance contact raises a Sync issue that names what to add.
  - "Send again" uses a new dedupe key per attempt, `remittance:<party>:<batch>:<n>`, and is
    audited.

### Q7 — Comparable systems

- **MYOB Business:** supplier bank details and remittance email sit on the supplier card. A bank
  file is made from recorded electronic payments, and remittance advices are emailed or printed.
  M-Powered, in other MYOB products, emails advices once the bank clears the payment. (MYOB help:
  "Making electronic payments", "Making electronic payments directly", M-Powered setup.)
- **Xero:** a third-party app, BatchPay, pays approved bills in one batch, produces an ABA file,
  emails one remittance per supplier covering every bill, and links payments to the bills. User
  reports say Xero cannot take one payment out of a reconciled batch; that is part 2's question.
  (apps.xero.com BatchPay listing; Xero product ideas "remove bill from batch payment".)
- **Common to both:**
  - suppliers are kept in the accounting system;
  - the payment file is made from approved bills;
  - remittance advice goes per supplier, by email, after payment;
  - neither shows a verified-change cooling-off. LedgerForce's is stricter (design §6.1).

### Q8 — Bills brought over at conversion (T-0124 AC-2, added 2026-12-29)

- **What exists.** The opening entry (GP-037, `postOpeningBalance` in @ledgerforce/setup) posts
  one AP_CONTROL credit line per old bill. Each line is a subledger open item
  (`app.subledger_entry`, the opening entry and its line number). `app.opening_balance_item`
  keeps the old number, dates and GST content (migration 0058). Nothing in AP reads it:
  `createPaymentBatch` reads only `app.supplier_bill`, and `app.payment_batch_item.bill_id`
  references `app.supplier_bill`. So a converted company cannot pay its old bills through a batch.
- **Which ones are payable.** An item of kind `ap` with a negative amount (a credit on
  AP_CONTROL), due by the date, whose open item still has an open credit, whose opening entry is
  posted (not reversed), and that no live batch pays. A positive AP item (a supplier debit
  balance) is money owed to us and is never paid. The supplier's bank details decide as for bills
  (verified, cooling-off).
- **GP-009 covers the posting.** GP-009 fixes one entry per batch, one AP_CONTROL debit per bill
  with its party, and one bank credit for the total. GP-037 says the opening items are settled
  "like any open item". An old bill is a supplier document that is owed, exactly like an app bill,
  so the payment is the same line: AP_CONTROL debit for the paid amount with the supplier, memo
  the old bill number, allocated to the opening open item. No account, sign or tax code differs,
  so no new golden posting is needed (decision under the DL-0263 delegation: DL-1862).
  - Cash-basis GST in the old bill becomes attributable when it is paid (GST Act s 29-5); GP-037
    already leaves reporting it to T-0125. The payment journal itself carries no tax code, as in
    GP-009.
- **Names.** The proposal, the batch, the bank file (lodgement reference) and the remittance
  advice name the item by its old bill number, the only number the supplier and the person know.
- **Comparable systems.** Xero ("Enter conversion balances" help) and MYOB ("Entering historical
  purchases") both have the outstanding bills at conversion keyed as individual open bills, paid
  later through their normal bill payment and batch payment screens, the same as new bills.
  QuickBooks Online does the same with open bills entered before the start date. None has a
  separate payment path for them.
- **Where the test lives.** @ledgerforce/setup depends on @ledgerforce/ap, so an AP test cannot
  post an opening balance without a package cycle. The AC-2 test lives in
  `packages/modules/setup/src/opening-ap-payment.db.test.ts`, which uses both.

## Conclusion

Part 1 builds:
1. Purchases → Suppliers:
   - add, edit and archive suppliers, with the duplicate check, the supplier role added to an
     existing customer, Salesforce-owned fields read-only, and the no-ABN statement;
   - the bank-details request on the supplier page.
2. A payable-bills proposal, shared with the create route, and create with `seen`.
3. Confirm with the release and today guards; stale releases marked on the list.
4. The remittance handler registered with a cutoff, values stored at confirmation, last three
   digits only, status per supplier, a Sync issue for a missing contact, and resend.
5. Small-team exception prompts on each action that needs one.
6. Due opening AP items (GP-037) in the proposal, the batch, the GP-009 confirmation, the bank
   file and the advices, named by the old bill number (Q8, DL-1862).

Decisions: DL-1852 (suppliers in LedgerForce), DL-1853 (PAYMENT_RETURNED hold, for part 2),
DL-1854 (part 1 choices). ADR-0153 covers the API.

## Open for T-0520 (real org)

- Salesforce's default Account Type values.
- Whether real-org Accounts of type Supplier or Vendor arrive as suppliers once T-0519 maps them.
