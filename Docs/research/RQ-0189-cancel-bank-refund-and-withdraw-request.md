---
id: RQ-0189
title: When may a requested bank refund be cancelled, and an unapproved refund request (either method) be withdrawn, without money leaving for a cancelled document?
status: resolved
opened: 2026-11-23
resolved: 2026-11-23
opened_by: claude
linked_tasks: [T-0207]
linked_adrs: [ADR-0107, ADR-0074, ADR-0083, ADR-0091]
superseded_by:
---

# RQ-0189 — Cancel a bank refund; withdraw an unapproved refund request

## Question

T-0190 (DL-0770) lets `POST /ar/refunds/:id/cancel` cancel only a requested **Stripe** refund
whose send failed or expired. Security review r10 (DL-0778) then also refused an *unapproved*
Stripe document and left "withdraw an unapproved request, by either method" to T-0207. Open points:

- **Q1.** May a requested `bank_batch` refund be cancelled, approved or not? What stops a cancel
  while a payment batch pays it?
- **Q2.** A refund in a **draft** (or partially released) batch: cancel it (and drop it from the
  batch), or refuse until the batch itself is cancelled? Released and confirmed batches are
  refused (the money is leaving or has left).
- **Q3.** Is there a race between building a batch and cancelling a refund?
- **Q4.** May an *unapproved* Stripe request be withdrawn without asking Stripe?
- **Q5.** Which permission, which SoD step, step-up, Idempotency-Key and audit?
- **Q6.** How do comparable systems handle this?

## Why it matters

A requested refund counts in `customerCredit.requested`, so a refund the customer no longer wants
locks its credit until it is paid. Cancelling one the bank is paying, or one Stripe already
refunded, would refund twice (design §3.9, §6.5).

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | `packages/db/migrations/0055_ar_customer_refund.sql` (`customer_refund_guard`) | 2026-11-23 | source code | Only `requested → paid / cancelled`; `cancelled` is refused while a non-excluded line of a batch whose status is not `cancelled` pays the refund. `payment_batch_refund` is append-only. |
| S2 | `packages/db/migrations/0047_ap_payment_batch.sql` | 2026-11-23 | source code | Batch status `draft → partially_released → released`, or `→ cancelled` before release; "Only `status` and `updated_at` ever change; the total is frozen." |
| S3 | `packages/modules/ap/src/payment-batches.ts` `createPaymentBatch` | 2026-11-23 | source code | Takes the company's `ap-payment-batch:<company>` lock (not the refund party lock), reads requested approved bank refunds no live batch pays, then inserts the lines. No module function or route cancels a batch today. |
| S4 | `packages/db/migrations/0070_ar_customer_refund_approval.sql` | 2026-11-23 | source code | A payable batch line needs an approval (`payment_batch_refund_needs_approval`, BEFORE INSERT); it never checks the refund's status. |
| S5 | `packages/connectors/stripe/src/refund.ts` (`cancelStripeCustomerRefund`, `sendNotFinished`, `refundsAtStripe`) and `stripe-refund-followups.contract.db.test.ts` "a commit lost after the send" | 2026-11-23 | source code / test | The approve transaction sends to Stripe; if its commit is lost, Stripe holds a refund for a document that is unapproved again (security review r8 R2). `held_unapproved` is a real state. |
| S6 | PostgreSQL 17 docs, "Explicit Locking — Row-Level Locks" (https://www.postgresql.org/docs/17/explicit-locking.html#LOCKING-ROWS) | 2026-11-23 | primary | `FOR SHARE` conflicts with `FOR NO KEY UPDATE` (taken by an UPDATE of non-key columns); `FOR KEY SHARE` (what a foreign-key check takes) does not. |
| S7 | PostgreSQL 17 docs, "Transaction Isolation — Read Committed" (https://www.postgresql.org/docs/17/transaction-iso.html#XACT-READ-COMMITTED) | 2026-11-23 | primary | A `SELECT … FOR SHARE` that waited for a concurrent updater re-reads the newest committed version of the row; each statement sees what was committed before it began. |
| S8 | ERPNext `erpnext/accounts/doctype/payment_order/payment_order.py` (https://raw.githubusercontent.com/frappe/erpnext/develop/erpnext/accounts/doctype/payment_order/payment_order.py) | 2026-11-23 | comparable OSS | Submitting a Payment Order marks its requests "Payment Ordered"; a reference already in another order is refused; only cancelling the order resets the requests' status. |
| S9 | ERPNext `payment_request.py` `on_cancel` / `check_if_payment_entry_exists` (https://raw.githubusercontent.com/frappe/erpnext/develop/erpnext/accounts/doctype/payment_request/payment_request.py) | 2026-11-23 | comparable OSS | A payment request is cancelled as a document (status kept as history); cancel is refused once a payment entry exists ("Payment Entry already exists"). It does not check Payment Orders (a gap we do not copy). |
| S10 | Odoo 17 `addons/account/models/account_payment.py` (`action_cancel` "draft -> cancelled", `mark_as_sent`) (https://raw.githubusercontent.com/odoo/odoo/17.0/addons/account/models/account_payment.py) | 2026-11-23 | comparable OSS | Only a draft payment is cancelled; a posted one is first reset to draft. Sent payments are flagged, not deleted. |
| S11 | RQ-0173 (findings 1–4), ADR-0074, ADR-0083, ADR-0091 | 2026-11-23 | prior research | Live Stripe refund = `pending`, `requires_action`, `succeeded`; cancel is `ar.refund.create`, no SoD step, no step-up (no money moves); Stripe is asked under the party lock, fail closed. |
| S12 | Design §3.9 (idempotent commands), §6.5 (maker-checker for money out), `apps/api/AGENTS.md` (every mutating endpoint requires an idempotency key), DL-0642 / ADR-0097 (Idempotency-Key "not stored" for state-idempotent routes) | 2026-11-23 | design / repo rules | Mutations carry an Idempotency-Key; a route that is idempotent by state may require the header without storing it. |

## Findings

1. **Bank refund, no live batch (Q1).** Nothing has been sent: a bank refund leaves only in a
   released batch's bank file (S2, S3). Cancelling it moves no money, so approved or not makes no
   difference; the database (S1) already permits `requested → cancelled` when no live batch pays it.
2. **Draft batch (Q2).** A batch's lines are append-only and its total frozen at build (S1, S2), and
   releasers approve that frozen total (design §6.5). Dropping a line from a draft batch would mean
   changing what releasers approve, or a bank file whose total no longer matches the batch. ERPNext
   (S8) likewise frees a document held by a payment order only by cancelling the order; Odoo (S10)
   cancels only drafts of the *payment itself*. The consistent rule here: a refund in any live
   batch (draft, partially released, released, confirmed) is refused; the customer's credit is
   freed by cancelling the unreleased batch first. No batch-cancel exists yet (S3), so that becomes
   follow-up card **T-0241** (the database already allows `draft/partially_released → cancelled`).
3. **Race (Q3).** `createPaymentBatch` and the cancel take different advisory locks (S3), and the
   0070 insert trigger never reads the refund's status (S4). A batch build that read the refund as
   requested could insert its line after a cancel committed: a bank file paying a cancelled
   document. The 0055 guard only covers the opposite order, and only for lines already committed.
   A BEFORE INSERT trigger on `payment_batch_refund` that reads the refund `FOR SHARE` closes both
   orders: `FOR SHARE` conflicts with the cancel's row lock (S6) and re-reads the committed status
   (S7); a waiting cancel's guard then sees the committed line (S1, S7). A payable line for a refund
   that is not `requested` is refused. Excluded lines (no payment) stay allowed.
4. **Unapproved Stripe request (Q4).** Normally an unapproved document was never sent, because the
   approval and the send commit together. But a lost commit leaves Stripe holding a refund for a
   document that reads unapproved (S5). So a withdrawal still asks Stripe first, under the party
   lock, fail closed (503 when no client), and refuses `AT_STRIPE` when Stripe holds a live refund.
   The "send has finished" quiet window (r10 M1(b)) needs an approval and applies only to approved
   documents; for an unapproved one there is no committed send activity to wait on. The residual
   case (a send still in flight from a transaction that already rolled back, bounded by the 30 s
   Stripe deadline) is the same one r10 M1(c)/(d) already detect afterwards (a later create is
   refused and `stripe-check` lists `held_cancelled`).
5. **Who and how (Q5).** Withdrawing or cancelling reduces money out; it needs no checker and no
   step-up (S11, ADR-0074 drivers). The maker role is `ar.refund.create` (Owner, Finance Admin, AR
   Clerk): the person who can ask for a refund can take the request back. An Approver alone cannot
   cancel (they approve, they do not originate). The route requires an Idempotency-Key (S12),
   not stored: a cancel is idempotent by state (a repeat replays the cancelled refund, 200). Each
   first cancel is audited with before/after.

## Conclusion / decision

- `cancelCustomerRefund` cancels a requested refund by either method, approved or not:
  - **bank_batch:** refused `NOT_CANCELLABLE` while a live batch pays it (the message names the
    batch and its status); otherwise cancelled, no external call. The 0055 guard stays the backstop.
  - **stripe:** Stripe is asked first under the party lock (fail closed, `METHOD_NOT_AVAILABLE`
    without the connector; the API answers 503). An approved document also keeps the r10
    `SEND_NOT_FINISHED` guard. A live refund at Stripe is `AT_STRIPE`.
  - paid → `NOT_CANCELLABLE`; cancelled → replay.
- New migration (reserved 0086; numbered 0084, the next free number on the base): `payment_batch_refund_requested_only` BEFORE INSERT
  trigger refusing a payable line for a refund that is not `requested` (`FOR SHARE`).
- The refund view carries `payment_batch` (`{ id, batch_no, status }` with status `draft`,
  `partially_released`, `released` or `confirmed`) for a bank refund a live batch pays, so the
  refund region shows it and offers Cancel only when allowed.
- Route: `POST /ar/refunds/:id/cancel`, `ar.refund.create`, Idempotency-Key required (not stored),
  audited, no SoD step, no step-up; another tenant's refund 404. Recorded in ADR-0107.

## Confidence

High for Q1, Q3, Q5 (source code and PostgreSQL documentation). Medium-high for Q2 (a product rule;
comparable systems differ, ours follows the frozen-batch design). Q4's residual window is accepted
and already detected by r10 M1(c)/(d).

## Follow-ups

- T-0241 — AP: cancel an unreleased (draft or partially released) payment batch, so its bills and
  refunds can be re-batched or cancelled.

## Addendum A — the post-withdrawal Stripe window (2026-11-29, T-0255, security review r13 L1)

Finding 4 above understated the residual window. Corrected statement (DL-1021):

- **The window.** It lasts until Stripe has processed a create request it already received:
  normally under a second, and not ours to control. The 30 s `STRIPE_REQUEST_TIMEOUT_MS` deadline
  only bounds how long *we* wait; it does not cancel a request Stripe received, and after a crash
  or a killed database session our deadline no longer applies to anything (security review r13 L1).
- **Detection before T-0255.** Only afterwards: the nightly sweep (T-0208) reports `held_cancelled`
  and a later *Stripe* create for the party is refused (r10 M1(c)). Nothing refused a *bank*
  refund of the freed credit, so a same-day bank request, approval, batch and release could pay
  the customer twice before the nightly report.

Sources added:

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S13 | Stripe, "Advanced error handling" (https://docs.stripe.com/error-low-level) and "Idempotent requests" (https://docs.stripe.com/api/idempotent_requests), via web search summary (docs.stripe.com itself not reachable from this session) | 2026-11-29 | vendor docs | A connection can close before the client gets a response; retry with the same key, keys expire after 24 h; "if the original outcome remains unknown, reconcile it before starting another operation". |
| S14 | `packages/connectors/stripe/src/client.ts` (`STRIPE_REQUEST_TIMEOUT_MS`, `STRIPE_SEND_IDLE_TIMEOUT_MS`), `packages/outbox/src/queue.ts` (job expiry 5 min) | 2026-11-29 | source code | Our request deadline is 30 s; the send transaction's idle timeout and the outbox job expiry are 5 min. |
| S15 | pg-boss 12.37.1 `types.d.ts` (`SendOptions.startAfter`: seconds, ISO string or Date) | 2026-11-29 | library source | A job can be sent now and become fetchable later; the outbox already writes its job in the producer's transaction. |
| S16 | Security review r13 of T-0207 (L1 fixes 1, 2 and 4) | 2026-11-24 | review | Recommends a delayed re-check published with the withdrawal, a cross-method guard for bank refunds, and corrected wording. |

Comparable practice: Stripe's own guidance (S13) is to reconcile an unknown outcome before any
further money movement; ERPNext refuses to cancel a payment request once a payment exists (S9) and
Odoo marks sent payments rather than undoing them (S10). None of them would start a second payout
by another channel while the first one's outcome is unknown. LedgerForce therefore treats a
withdrawn Stripe document as "outcome unknown" until Stripe has been asked again.

Conclusion (ADR-0113):

1. The first cancel of a Stripe document publishes, in the cancel's transaction, one
   `ar.refund.stripe_unrecorded` re-check whose delivery starts 10 minutes later (20 times the
   request deadline, twice the job expiry). Its existing read-only handler (T-0208) dead-letters a
   live refund into a Sync issue (`held_cancelled`); it never records or creates anything.
2. A bank refund request or approval for the customer is refused `AWAITING_STRIPE_CHECK` (409)
   while any `ar.refund.stripe_unrecorded` report of one of the customer's cancelled Stripe
   documents has not completed: still waiting, retrying (Stripe unreachable: fail closed), or
   dead-lettered into an open or retried Sync issue. A person ignoring that issue releases it.
   The check is in `@ledgerforce/ar` under the party lock the cancel also holds.
3. A new *Stripe* request is not held by this guard: its approval's lookup lists every live
   refund of the party's cancelled documents (r10 M1(c)); the remaining seconds-long overlap
   needs a second person and a step-up within those seconds and is accepted.

## Addendum B — security review r14 of T-0255: who may release the hold, and how (2026-11-29)

Security review r14 (L2) found that one person with `sync.issues.manage` (Owner, Finance Admin,
Accountant) can release a customer's bank-refund hold by ignoring the re-check's Sync issue, with
an optional note, and that the bank refund's approver is not told. Question: require a note,
`ar.refund.approve`, a step-up, or a second person?

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S17 | SAP Learning, "Releasing Blocked Invoices" (https://learning.sap.com/courses/invoice-verification-in-sap-s-4hana/releasing-blocked-invoices-1), via web search summary | 2026-11-29 | comparable commercial | A blocked invoice is released per blocking reason; authorization object M_RECH_SPG limits which blocking reasons a user may delete, and display-only M_RECH_EKG prevents an overall release. The block is a separate step from paying. |
| S18 | SAP KBA 2145211 (https://userapps.support.sap.com/sap/support/knowledge/en/2145211), via web search summary | 2026-11-29 | vendor note | A missing authorization check in the release transaction let users without access release invoices: release rights are a known weak point. |
| S19 | Design §6.5 (maker-checker for money out), ADR-0074 (refund approval by another person) | 2026-11-29 | design | Money leaves only after a second person approves; the approver must see what they approve. |

Findings:

1. The release is a decision about money out ("no bank refund would pay twice"), so it must say
   why: a non-empty note is required to ignore an issue of the re-check topic (API 400
   `note_required`), and an issue ignored without a note does not release the hold (the module
   reads the note, so a direct call cannot bypass it).
2. Requiring `ar.refund.approve` to release would exclude the Accountant, the role that
   reconciles Stripe, and would let one Approver both release and approve. Comparable systems put
   the control on the release *reason* (S17) and keep payment approval a separate step. A step-up
   adds nothing at release time, because no money moves then.
3. The double-pay risk sits at the bank refund's approval. So the approval view and its audit row
   show every release of the customer's holds in the last 30 days (who, when, note), and whoever
   released one may not approve that customer's bank refund (SOD_HOLD_RELEASE_SELF_APPROVAL,
   403). The approver is then a second person who sees the release.

Conclusion: note required (API and module), releases shown on the bank refund view and audit row,
releaser excluded from approving (DL-1028); no extra permission and no step-up for the release.
