---
adr: 0153
title: "Paying suppliers in the app: suppliers added in LedgerForce, one payable-bills rule for the proposal and the batch, confirmation guarded by date, remittance advices sent by the worker from stored values"
status: Proposed
date: 2026-12-28
author: claude
category: security
human_gate: yes (delegated, DL-0691) — independent security review (recipients, bank details, segregation) before acceptance
supersedes: none (adds to ADR-0046 on remittance advices and ADR-0116 on payment batches)
superseded_by: none
---

# ADR-0153: Paying suppliers from start to finish (UC-06 part 1)

## Status

Proposed, 2026-12-28 (T-0538 part 1, T-0531).
- Research: RQ-0273.
- Decisions: DL-1852 (suppliers are added in LedgerForce), DL-1853 (a returned payment holds the
  bill; built in part 2), DL-1854 (part 1 choices).
- Migration `ap_pay_suppliers` (0124, renumbered at merge).
- Accepted only after the independent security review. Part 2 (a payment the bank refuses after
  confirmation, GP-063) gets its own ADR section or ADR after its research.

## Context and problem statement

The API and modules for UC-06 exist: T-0053 bank-detail changes, T-0054 batches, T-0056 ABA,
T-0057 confirmation and remittance, T-0087, T-0154, T-0241. The app could not do UC-06 because:
- no page adds a supplier or asks for its bank details;
- no page creates or confirms a batch;
- the create route leaves out unapproved bills, and bills already in a batch, without saying so;
- the worker never sends the remittance advice.

Suppliers came only from Salesforce. In practice none arrive: Account Types are not mapped
(RQ-0273 Q1).

## Decision

1. **Suppliers are parties added in LedgerForce** (DL-1852). Routes under `/suppliers`:
   - **Reading:** `GET /suppliers` and `GET /suppliers/:id`, with permission `parties.read`. The
     bank status (none, change awaiting verification, cooling off until, verified ending in the
     last three digits) is its own route, `GET /suppliers/:id/bank-status`, with
     `parties.bank_account.read` (built 2026-12-29: a separate route keeps the permission check in
     the guard instead of inside the handler).
   - **Replays:** `POST /suppliers` stores its Idempotency-Key on the party
     (`app.party.creation_key`, migration 0127); a repeat answers 200 with the same supplier.
   - **Creating:** `POST /suppliers`, with `parties.manage` and an Idempotency-Key.
     - Body: legal name, trading name, ABN (checksum; optional), address, Remittance contact name
       and email, supplier posting profile (default DOMESTIC_SUPPLIER).
     - The same ABN, or the same legal or trading name when either has no ABN, answers 409
       `party_exists` with the matches. For a name match, the client may resend with
       `confirm_different_business: true`, which is audited. An ABN match is overridden only with
       `same_abn_reason` (a division or GST branch with its own bank account), kept on the party
       and audited (DL-1865, amended 2026-12-29; it was "never overridden").
     - `POST /suppliers/:id/supplier-role` adds the supplier role and profile to an existing party,
       usually a customer. There is one party with several roles, never a second record. The body
       names the record's legal name (`confirm_legal_name`) as shown to the person; otherwise 422
       `confirm_record` (DL-1865).
   - **Editing:** `PATCH /suppliers/:id`, and `POST /suppliers/:id/archive` and `/restore`; no
     delete.
     - For a party linked to a Salesforce account, the fields Salesforce writes (legal name,
       currency, billing address) are refused with `salesforce_owned`.
     - Salesforce changes never remove the supplier role and never touch bank details.
   - **No ABN:** the screen states the ATO rule (more than $75 excluding GST → withhold 47% unless
     an exception applies) and computes nothing (RQ-0273 Q1).
2. **One payable-bills rule.** `payableBills(trx, companyId, dueBy, opts)` in @ledgerforce/ap
   decides for both `GET /ap/payment-batches/proposal` and `PUT /ap/payment-batches/:id`.
   - The proposal (`ap.read`) lists every bill and approved bank refund due by the date, oldest
     due first:
     - payable ones;
     - the others with a reason: NOT_APPROVED, IN_LIVE_BATCH (batch number),
       NO_VERIFIED_BANK_DETAILS, BANK_DETAILS_COOLING_OFF (payable from), and NOT_DUE with
       `include_not_due`;
     - the payable total, and the number of releases that total needs.
   - **Create.** The body may carry `seen` (the bills and refunds, with amounts, the person saw);
     the web always sends it. A seen item that is no longer payable, or whose amount changed,
     refuses the create with 422 `proposal_changed`, naming each one. A payable item not seen is not
     paid. Without `seen` the old behaviour holds, for existing callers (DL-1854).
3. **Confirmation is guarded by date.** `POST /ap/payment-batches/:id/confirm` refuses a
   `confirmed_on` before the date of the batch's final release (in the company's report time
   zone), or after today at UTC+14 (the latest day anywhere; amended 2026-12-29, DL-1864, the same
   rule as receipts in DL-1856), with 422 `NOT_CONFIRMABLE` in plain words. The batch list shows
   `released_at` and `confirmed_on`, and marks a batch released and unconfirmed for 5 days or more.
4. **Remittance advices** (T-0531):
   - **Sending.** The worker registers `remittanceAdviceHandler` when an email sender is configured.
     It sends one advice per supplier for each confirmation made after the migration: the new
     column `payment_batch_confirmation.remittance_auto` is false for existing rows and true by
     default for new ones. An older confirmation delivered again sends nothing by itself.
   - **Contents.** The advice uses the payer name and ABN stored on the confirmation, and per
     supplier the last three digits of the account paid (from the batch item's bank account).
     Never more.
   - **Record.** Each attempt, automatic or by hand, is a row in the append-only table
     `app.payment_batch_remittance`: status sent or no_recipient, masked recipients, time, who.
   - **No contact.** A supplier without a Remittance contact raises a Sync issue that names what to
     add.
   - **Sending again.** `POST /ap/payment-batches/:id/remittances/:partyId/resend`
     (`ap.payment_batch.release`, Idempotency-Key, audited) sends again with a new dedupe key per
     attempt. Built 2026-12-29: the API has no email sender, so the route queues an
     `ap.remittance.resend_requested` event (202; a repeat of the key answers 200 and queues
     nothing) and the worker sends it, recording who asked.
   - **No contact, as built.** The supplier's row is `no_recipient` and an
     `ap.remittance.no_recipient` event is queued in the same transaction; its handler fails
     permanently (a Sync issue naming the supplier and what to add) until a Remittance contact
     exists, and then sends the advice. The other suppliers' advices are never held back.
   - The batch view lists the advices.
5. **Segregation is unchanged** (design §6.5): the four UC-06 rules, and small-team exceptions only
   as `evaluateSod` allows. The pages ask for the exception reason once per action, and only when
   the API says an exception is possible. The cooling-off has no exception.

6. **Bills brought over at conversion are paid like bills** (T-0124 AC-2, DL-1862, added
   2026-12-29). Due opening AP items (GP-037) join the proposal (`opening_items`, with the same
   reasons), the create's `seen` list (`opening_items: [{opening_item_id, amount}]`), the batch
   (new append-only table `app.payment_batch_opening_item`), the GP-009 confirmation (one
   AP_CONTROL line each, memo the old bill number), the ABA file and the remittance advice, each
   named by its old bill number.

## Consequences

- Positive:
  - UC-06 can be done in the app.
  - Nothing payable or unpayable is silent.
  - Suppliers and bank details stay in LedgerForce's own controls.
  - Advices cannot be replayed for old batches, and never show more than three digits.
- Negative:
  - Two sources of suppliers: a Salesforce-linked supplier is partly read-only.
  - `seen` stays optional on the API for existing callers. Only the web enforces the proposal
    check, until a later version makes it required.
- Security review: recipients (masked lists, resend authorisation), bank-detail exposure
  (proposal and supplier list show three digits), segregation (exception prompts), step-up on
  bank-detail requests and release (unchanged).

## Alternatives

- Suppliers only from Salesforce: rejected, because most orgs hold none (RQ-0273 Q1).
- A proposal that is advisory while the create re-selects silently: rejected (coordinator point 5).
- A time cutoff for advices: rejected in favour of a per-confirmation flag set by the migration.
  It has no clock comparison and is visible in data.
- Snapshotting the full account number: rejected; three digits are enough and ADR-0018 masks to
  three.
