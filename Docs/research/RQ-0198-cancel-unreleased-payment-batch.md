---
id: RQ-0198
title: Who may cancel an unreleased payment batch, what happens to its partial releases, and when must a cancel be refused so that no bill or refund is freed while money can still leave?
status: resolved
opened: 2026-11-29
resolved: 2026-11-29
opened_by: claude
linked_tasks: [T-0241, T-0207]
linked_adrs: [ADR-0116, ADR-0107, ADR-0074, ADR-0025, ADR-0027]
superseded_by:
---

# RQ-0198 — Cancel an unreleased payment batch

## Question

T-0207 (ADR-0107, RQ-0189 finding 2) refuses to cancel a bank refund while a live payment batch
pays it, including a draft or partially released batch. The database already allows
`draft → cancelled` and `partially_released → cancelled` (migrations 0047, 0054), but nothing
cancels a batch. Open points:

- **Q1.** Who may cancel an unreleased batch: its maker (AP Clerk), a releaser (Approver), the
  Finance Admin, the Owner? Which SoD rule, if any, and is step-up needed?
- **Q2.** What happens to the releases already recorded on a partially released batch?
- **Q3.** When must a cancel be refused? Security review r13 I4 (DL-0956): a partially released
  batch must not be cancellable once any of its bank files (ABA) was exported or any line was
  released, so a refund's credit is never freed while money can still leave.
- **Q4.** Races: a cancel against a release, an ABA export, a confirmation, a new batch build and
  a refund cancel.
- **Q5.** Reason, audit, Idempotency-Key, replay.
- **Q6.** How do comparable systems handle this?

## Why it matters

Cancelling a batch frees its bills and refunds for the next batch and lets a refund it held be
cancelled (T-0207). If a cancel were allowed after a bank file had been handed to the bank, the
same bill could be paid twice (once by the uploaded file, once by the next batch) and a cancelled
refund's credit could be refunded again — the core money-out risk of design §6 ("unauthorised
payment batches") and §3.9 (no payment twice).

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | `packages/db/migrations/0047_ap_payment_batch.sql` | 2026-11-29 | source code | Status `draft → partially_released → released`, or `→ cancelled` before release; only `status`/`updated_at` change; lines and releases append-only; `lf_app` may UPDATE only `status, updated_at`. |
| S2 | `packages/db/migrations/0054_ap_payment_confirmation.sql` (`payment_batch_guard` v2) | 2026-11-29 | source code | A confirmed batch cannot be cancelled; same transitions as 0047. |
| S3 | `packages/modules/ap/src/aba-export.ts`, `apps/api/src/ap/payment-batches.controller.ts` | 2026-11-29 | source code | An ABA file is produced only for a `released` batch; nothing records that it was produced except the audit log, which `lf_app` cannot read (INSERT only). Release takes `ap-payment-batch-release:<id>`; `confirmPaymentBatch` needs `released`. |
| S4 | `packages/modules/ap/src/payment-batches.ts` `createPaymentBatch` | 2026-11-29 | source code | A bill or refund is taken by a new batch only when no line of a batch whose status is not `cancelled` pays it — so a cancelled batch frees its lines with no further change. |
| S5 | `packages/db/migrations/0055_ar_customer_refund.sql` (`customer_refund_guard`), `packages/modules/ar/src/refunds.ts` | 2026-11-29 | source code | A refund cancel is refused while a payable line of a non-cancelled batch pays it; the refund view's `payment_batch` ignores cancelled batches. |
| S6 | Design §6.2, §6.4, §6.5 (`Docs/solution-design/solution-design.md`) | 2026-11-29 | design | Step-up "to release payment batches, change bank details or reopen a locked period"; AP Clerk "create payment batches", cannot release; Approver approves and releases; Finance Admin configures, no payment rights; SoD rule 1 "creator ≠ releaser, always; above $10,000 two releasers". |
| S7 | `packages/shared/src/rbac/catalogue.ts` (`STEP_UP_PERMISSIONS`, `TOKEN_FORBIDDEN_SCOPES`), ADR-0025, ADR-0027 | 2026-11-29 | source code | A permission listed for step-up gets it on every route that declares it (fail closed) and is never an API-token scope. `parties.bank_account.change_request` is step-up although it moves no money, because it changes where money goes. |
| S8 | Oracle Fusion Payables, "What happens if I terminate the payment process?" https://docs.oracle.com/en/cloud/saas/financials/25d/fappp/what-happens-if-i-terminate-the-payment-process.html; My Oracle Support notes 2941729.1, 1590125.1 (search result summaries) | 2026-11-29 | vendor docs | A payment process request can be terminated and its documents payable return to Payables for a later run; once payment instructions are formatted (the file exists) termination is refused — the payments must be voided instead. |
| S9 | SAP F110 automatic payment program: authorisation object F_REGU_BUK (activity "delete proposal"), SAP KBA on FBZ_WF 018 "deletion is no longer allowed"; https://answers.sap.com/questions/530397/how-to-delete-f110-proposal-run-in-order-to-user-t.html | 2026-11-29 | vendor docs / community | A payment proposal can be deleted (its items become payable in the next run) by a user with the delete-proposal activity; after the payment run (and its output/medium) deletion is refused; output must be deleted before the proposal. |
| S10 | ANZ Internet Banking for Business, "Delete a transaction" https://www.anz.com.au/support/business/internet-banking/transfers/authorisations-summary/delete | 2026-11-29 | bank docs | Administrators and authorisers who receive a payment for authorisation can reject it; a payment awaiting authorisation (or rejected) can be deleted; an authorised (sent) payment cannot. |
| S11 | Xero batch payments; uCollect "How do I re-do a payment batch?" https://ucollect.helpscoutdocs.com/article/90-how-do-i-re-do-a-payment-batch | 2026-11-29 | vendor docs | A batch is redone by removing it and building a new one; single payments are not pulled out of a generated batch. |
| S12 | Odoo batch payments (https://www.odoo.com/documentation/18.0/applications/finance/accounting/payments/batch_sdd.html) | 2026-11-29 | vendor docs | Validating a batch generates the bank file; after that the payments are reconciled against the bank, not silently dropped. |
| S13 | `Docs/decisions/decision-log.md` DL-0956 (security review r13 I4) | 2026-11-29 | decision | "a partially released batch must not be cancellable once any bank file was exported" → T-0241 AC-4. |

## Findings

1. **Money leaves only through a bank file of a released batch (Q3, S1, S3).** A draft or
   partially released batch has no ABA file today (the export refuses anything not `released`),
   and nothing is posted before confirmation (GP-009 / GP-006 on confirmation). So cancelling a
   draft or partially released batch moves no money and cannot free anything the bank could still
   pay. Every comparable system draws the same line: before the payment file exists the run or
   proposal can be terminated/deleted and its items return to the next run (S8, S9, S10, S11);
   after the file exists, the only way back is to void the payments one by one (S8, S9, S12).
2. **"Any bank file exported or any line released" (Q3, S13).** LedgerForce releases a batch as a
   whole (releases are batch-level signatures; there is no line-level release), so "a line was
   released" means the batch reached `released` — already refused. The point of I4 is that the
   rule must not depend on today's export code path: if the export rule ever widens (another file
   format, a partial file, a re-run), the cancel must still refuse. Today the fact that a file was
   produced is only in the audit log, which the application cannot read. So the export must be
   **recorded** in a tenant table the cancel can check (`app.payment_batch_bank_file`, one row per
   file produced, append-only), and the database must refuse moving a batch to `cancelled` when
   such a row exists, when it is confirmed (S2), or when any of its money was recorded as gone
   (a posted `ap_payment` entry for the batch, or a refund line whose refund is `paid`).
3. **Who (Q1).** The maker withdraws ("my batch is wrong, rebuild it"); an authoriser rejects
   ("I will not sign this") — ANZ (S10) and SAP's separate delete-proposal activity (S9) give both.
   A cancel never lets money out: the bills and refunds go into a *new* batch, a new SoD subject
   that needs its own releases (creator ≠ releaser, two above the threshold, step-up). So no SoD
   conflict is needed on cancel — neither the creator nor a releaser who already signed is
   barred. The Finance Admin role holds no payment-batch right in design §6.4 (configuration,
   periods); least privilege keeps it out; the Owner (every permission) can always cancel. Because
   one route takes one permission (ADR-0023) and neither `ap.payment_batch.create` (no Approver)
   nor `ap.payment_batch.release` (no AP Clerk) covers both people, a new permission
   **`ap.payment_batch.cancel`** is the honest model: Owner, AP Clerk, Approver.
4. **Step-up (Q1).** Design §6.2 names release; a cancel discards releases that were themselves
   made under step-up and changes which batch will pay the bills (the same class as a bank-detail
   change request, which is step-up although no money moves, S7). A stolen session that can cancel
   batches can stall every supplier payment. A fresh step-up (300 s, as release) costs one
   re-authentication for a rare action, so the new permission joins `STEP_UP_PERMISSIONS`: step-up
   on the route, fail closed, and never an API-token scope (ADR-0027; the DB mirror
   `app.token_scope_allowed` is widened to refuse it as well).
5. **Partial releases (Q2).** Releases stay as history (append-only, S1); nothing is undone or
   moved. The cancellation records the status before (`draft` or `partially_released`) and how
   many releases the batch had, so the audit shows which signatures were discarded. A release
   never carries over to the rebuilt batch (its SoD subject is the new batch id), which is the
   safe default in every system above.
6. **Races (Q4).** Cancel and release take the same advisory lock
   (`ap-payment-batch-release:<id>`) and the cancel locks the batch row `FOR UPDATE`, so a release
   either happens first (the batch is then `released` and the cancel is refused) or meets a
   cancelled batch (0047/0054 refuse `cancelled → *`). The bank-file insert reads the batch
   `FOR SHARE` and requires `released`, so it can never interleave with a cancel of the same
   batch. A batch build that runs concurrently still sees the lines as live (they are skipped,
   the conservative direction); a refund cancel (T-0207) sees the batch as live until the cancel
   commits (0055 guard).
7. **Reason, audit, replay (Q5).** The batch row may change only `status` and `updated_at`
   (S1), so the reason (1–500 characters), who and when go into an append-only
   `app.payment_batch_cancellation` (one per batch). The database refuses `→ cancelled` without
   that row, so no path cancels without a reason. `Idempotency-Key` is required and, as ADR-0097
   and ADR-0107, not stored: the cancel is idempotent by state — a repeat returns the stored
   cancellation (`replayed: true`, 200) and is not audited again.

## Conclusion / decision

- `cancelPaymentBatch(trx, { companyId, batchId, reason, cancelledBy })` in `@ledgerforce/ap`:
  draft or partially released → cancelled with a reason; released (or confirmed) → 422
  `NOT_CANCELLABLE`; a bank file recorded, a posted payment or a paid refund line →
  `NOT_CANCELLABLE`; cancelled → replay. Refused with nothing written.
- Migration 0092: `app.payment_batch_bank_file` (ABA export recorded, released batches only),
  `app.payment_batch_cancellation` (reason, status before, release count), `payment_batch_guard`
  v3 (→ cancelled needs a cancellation row and no bank file / payment), `permission_known` +
  `ap.payment_batch.cancel`, `token_scope_allowed` refuses it.
- `POST /ap/payment-batches/:id/cancel?company_id=`: `ap.payment_batch.cancel` (Owner, AP Clerk,
  Approver), step-up 300 s, no SoD step, `Idempotency-Key` required (not stored), audited with
  before/after on the first cancel, another tenant's batch 404.
- The payment batch screen offers Cancel (with a reason) for a draft or partially released batch.
- Recorded in ADR-0116 (public API, security model, data model) and DL-1050..DL-1054.

## Confidence

High for Q2–Q5 (source code; PostgreSQL row-lock semantics). Medium-high for Q1 (a product
choice; comparable systems give both maker and authoriser a way out, and none lets a cancel
release money). Vendor pages S8 were read from search-result summaries (the docs host is not
reachable from the build environment); the rule they support is also the one the database
already encodes (0047: cancel only before release).

## Follow-ups

- None required. A future bank file format or partial export must insert into
  `app.payment_batch_bank_file`; the guard then keeps the batch uncancellable.
