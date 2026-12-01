---
adr: 0116
title: "Cancel an unreleased payment batch: maker or releaser with step-up, refused once a bank file exists or money is recorded as gone"
status: Accepted
date: 2026-11-29
author: claude
category: security
human_gate: yes (accepted under the owner's delegation DL-0691, with research RQ-0198)
supersedes: none
superseded_by: none
---

# ADR-0116: Cancel an unreleased payment batch

## Status

Accepted on 2026-11-29 by claude under the product owner's standing instruction DL-0691, backed by
RQ-0198. It adds a permission and a step-up action (security model), two tables and a replaced
guard (data model) and a route (public API), so design §10.6 requires this record. The independent
security review and the cross-provider review of T-0241 still apply. Decision log:
DL-1050..DL-1054. Task: T-0241. It completes the follow-up left by ADR-0107 (T-0207); ADR-0107 and
ADR-0074 are not edited.

## Context and problem statement

A payment batch (migration 0047) is built by the AP Clerk and released by others (design §6.5
rule 1). Its lines are append-only and its total frozen. The database allows `draft → cancelled`
and `partially_released → cancelled`, but nothing cancels a batch, so a bill or a refund caught in
an unreleased batch is stuck until that batch is paid (ADR-0107 bad consequence). Security review
r13 I4 (DL-0956) adds: a batch must never be cancellable once any bank file was exported or any of
its money released, otherwise the next batch could pay a bill the bank is already paying.

## Decision drivers

- No bill or refund is paid twice; nothing is freed while money can still leave (§3.9, §6).
- The people who make and who check a batch can each stop it (maker-checker, RQ-0198 S9, S10).
- A cancel discards step-up-authenticated releases and stalls payments: treat it as a
  money-control action (§6.2, ADR-0025).
- The refusal must hold in the database, not only in today's export code path (I4).
- Every mutating route has an Idempotency-Key and is audited (`apps/api/AGENTS.md`).

## Considered options

1. **New permission `ap.payment_batch.cancel` (Owner, AP Clerk, Approver), step-up, no SoD rule;
   bank files recorded; DB guard** (chosen).
2. Reuse `ap.payment_batch.release` (Owner, Approver only; step-up already).
3. Reuse `ap.payment_batch.create` (Owner, AP Clerk only; no step-up).
4. Cancel without recording bank files (rely on "only released batches are exported").

### Option 1

- Good, because both the maker and a checker can stop a batch, as in banks and ERPs (RQ-0198).
- Good, because the guard refuses a cancel whenever a file or a payment exists, whatever code path
  produced it.
- Bad, because a new permission widens `permission_known` and `token_scope_allowed` (a migration).

### Option 2 / Option 3

- Bad, because one of the two people who should be able to stop a batch cannot.

### Option 4

- Bad, because the cancel would depend on an export rule that a later change could widen
  silently; the audit log (the only record today) is not readable by the application.

## Decision outcome

Chosen option: **Option 1**.

Rules:

1. `cancelPaymentBatch` (`@ledgerforce/ap`) cancels a `draft` or `partially_released` batch with a
   reason (1–500 characters after trimming). Under the batch's release lock
   (`ap-payment-batch-release:<id>`, shared with release) and the batch row `FOR UPDATE`.
   `released` (and so confirmed) → `NOT_CANCELLABLE`; a recorded bank file, a posted `ap_payment`
   entry for the batch or a paid refund line → `NOT_CANCELLABLE`; `cancelled` → replay of the stored
   cancellation (`replayed: true`); a blank or too long reason → `INVALID_BATCH`. Nothing is
   written when refused.
2. A cancelled batch frees its bills and refunds: the next batch takes them (the existing
   "no non-cancelled batch pays it" rule), and a requested bank refund it held can be cancelled
   (ADR-0107 rule 2; the refund view's `payment_batch` becomes null).
3. Releases already recorded stay as history and never carry over; the cancellation records the
   status before and the number of releases discarded.
4. Migration 0089 (reserved 0092; merged as 0089, which is final):
   - `app.payment_batch_bank_file`: one row per bank file produced (format `aba`, file name,
     payment count, total, who, when); append-only; BEFORE INSERT requires the batch `released`
     (read `FOR SHARE`). `exportPaymentBatchAba` inserts it in the route's transaction.
   - `app.payment_batch_cancellation`: one per batch (reason, status before, release count, who,
     when); append-only; BEFORE INSERT requires the batch `draft` or `partially_released` (read
     `FOR UPDATE`) with no bank file, no confirmation and no posted payment.
   - `app.payment_batch_guard` v3: same transitions as 0047/0054 (the confirmed refusal first);
     `→ cancelled` also needs the cancellation row and no bank file, no posted `ap_payment` entry
     for the batch and no paid refund line.
   - `app.permission_known` + `ap.payment_batch.cancel`; `app.token_scope_allowed` refuses it.
5. Permission `ap.payment_batch.cancel`: Owner (every permission), AP Clerk, Approver. Not Finance
   Admin (no payment-batch right in design §6.4). It is in `STEP_UP_PERMISSIONS`, so the route
   needs a fresh step-up and an API token can never carry it (ADR-0027).
6. Route `POST /ap/payment-batches/:id/cancel?company_id=` with body `{ "reason": "…" }`:
   `@RequireStepUp(300)`; no SoD step (a cancel lets no money out; the rebuilt batch is a new SoD
   subject); `Idempotency-Key` header required (400 `idempotency_key_required`; not stored, the
   route is idempotent by state, as ADR-0097/ADR-0107); 200 with the batch view plus
   `cancellation { reason, status_before, release_count, cancelled_by, cancelled_at }` and
   `replayed`; refusals 422 with the module code; another tenant's or an unknown batch 404; audited
   with before/after on the first cancel only.
7. `GET /ap/payment-batches/:id` carries `cancellation` (null unless cancelled) and
   `bank_file_count`; the payment batch screen offers **Cancel batch** (reason required) for a
   draft or partially released batch to holders of `ap.payment_batch.cancel`.

## Consequences

### Good

- A refund or bill caught in an unreleased batch is freed without paying the batch.
- Once a bank file exists the batch can never be cancelled, even if export rules change.

### Bad / accepted trade-offs

- The ABA export, read-only before (T-0056), now writes one row per file produced.
- A user who can cancel can delay payments (audited; step-up limits stolen-session use).

## Compliance and verification

| Rule | Enforced by |
|---|---|
| 1–3 | `packages/modules/ap/src/payment-batch-cancel.db.test.ts` (SS-UC06-12, SS-UC06-13) |
| 4 | `payment-batch-cancel.db.test.ts` (raw updates/inserts refused, SS-UC06-14), cross-tenant suite |
| 5–6 | `apps/api/src/ap/payment-batch-cancel.db.test.ts` (SS-UC06-14), `rbac.matrix.test.ts`, `user-lifecycle.db.test.ts` |
| 7 | `tests/e2e/web/payment-batch-cancel.spec.ts` (SS-UC06-15) |

## Addendum A (2026-11-30, T-0266, DL-1100..DL-1102)

Security review r14 of T-0241 (DL-1061) passed with follow-ups L1, I1 and I4. This addendum adds
defence in depth; rules 1–7 are unchanged.

- **I4 (text only).** Rule 4's cancellation guard also refuses a batch with a **paid refund line**
  (`app.payment_batch_money_out`, the same check as the v3 guard's `→ cancelled`). The code has done
  this since 0089; the rule text above did not say so. A paid refund line therefore blocks a cancel
  in the module (rule 1), in the cancellation guard and in the guard.
- **L1.** Migration 0090 (reserved 0091; the lead renumbers at merge) adds a deferred constraint
  trigger `payment_batch_cancellation_committed` (`AFTER INSERT ... DEFERRABLE INITIALLY
  DEFERRED`): at commit, the batch of a new cancellation row must be `cancelled`, so a cancellation
  record can never sit on a live batch. Because `cancelled` is terminal (the guard allows only
  same → same), this holds for every later transaction too. As a second layer,
  `payment_batch_not_cancelled_guard` refuses, while a batch has a cancellation row, a move to
  `partially_released` / `released`, a release row, a bank file and a confirmation (the batch is
  read `FOR SHARE` first, so an insert racing a cancel waits and then sees the row).
- **I1.** `payment_batch_insert_guard` (BEFORE INSERT): a payment batch row is inserted as `draft`
  only. Every later status is reached through `payment_batch_guard`, so release SoD rows and the
  cancellation record can no longer be skipped by inserting a later status. `createPaymentBatch` is
  the only writer and has always inserted `draft` (the column default).
- Verification: `packages/modules/ap/src/payment-batch-defence.db.test.ts` (SS-UC06-16,
  SS-UC06-17); the cross-tenant suite seeds `payment_batch_cancellation` like the journal tables
  (`COMMIT_WITH_COMPANIONS`), because the row commits only with its batch cancelled.
