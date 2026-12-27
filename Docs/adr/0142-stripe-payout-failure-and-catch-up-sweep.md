---
adr: 0142
title: "A Stripe payout that fails after it was paid undoes only its transfer to the bank (GP-061), and a nightly read-only List Payouts sweep catches up missed paid and failed payouts through the webhook's own path"
status: Accepted
date: 2026-12-15
author: claude
category: accounting
human_gate: yes (delegated, DL-0263)
supersedes: none
superseded_by: none
---

# ADR-0142: Stripe payout failure (GP-061) and the payout catch-up sweep

## Status

Accepted 2026-12-15 (T-0402) by the building agent under the owner's standing accounting
delegation (DL-0263): research RQ-0248, decisions DL-1566..DL-1570, golden GP-061 covered by the
golden runner and the payout contract tests. Extends ADR-0138 (payout webhook and fetch) and
ADR-0048 (fetch-based client). No new runtime dependency; no change to the signature check.

## Context and problem statement

ADR-0138 posts an automatic payout as GP-027 from the signed `payout.paid` /
`payout.reconciliation_completed` webhook. Stripe documents that a payout can show `paid` and later
turn `failed`, returning the funds to the Stripe balance (RQ-0248 Q2). A payout whose webhook was
missed (or arrived before the payout owner was configured) is never posted.

## Considered options

1. **Reverse GP-027 in full on failure** (`reverse()`, like GP-053) — un-records fees that were
   incurred; the later payout re-pays only the net, so the fees would be lost (RQ-0248 Q3). Rejected.
2. **Undo the transfer only: Dr Stripe clearing / Cr bank, the payout amount (GP-061)** — what
   Xero and QuickBooks do (transfer reversed), and clearing ties out after the later payout.
   **Chosen.**
3. **Leave failures to a manual journal** — the books would show money in the bank that is not
   there; rejected.
4. Sweep: **List Events** (30-day retention, one call per type) vs **List Payouts** by `status` and
   `arrival_date` (the payout's own current state, no retention limit). List Payouts chosen.

## Decision

1. **Events.** `payout.failed` joins `payout.paid` and `payout.reconciliation_completed`. Every
   payout object — from a verified event or from the sweep — goes through one function
   (`processPayoutObject`): `status = paid` posts GP-027 as before; `status = failed` posts GP-061.
   Other statuses, manual payouts, other currencies or the other mode are ignored with a reason.
2. **GP-061.** For a failed automatic payout: if GP-027 is not posted yet and reconciliation is
   `completed`, GP-027 is posted first (its balance transactions fetched as T-0130); then GP-061
   (`payments_stripe_payout_failure`, class `payout`): Dr Stripe clearing, Cr payout bank account,
   the payout amount, dated the UTC date of the `payout_failure` balance transaction (never before
   the arrival date). The client retrieves that balance transaction read-only; anything but a
   `payout_failure` of the payout's currency with amount = net = payout amount and fee 0 is refused.
   The GP-027 entry stays `posted`.
3. **Record.** `app.stripe_payout_failure` (migration 0108; reserved 0109, landed as 0108): tenant-owned, RLS ENABLE + FORCE,
   insert-only for lf_app, unique per (tenant, company, payout), a guard requiring its entry to be
   the company's own posted `payments_stripe_payout_failure` entry and its payout to have a
   `app.stripe_payout` row. Audit row `stripe.payout_failed`.
4. **One lock, one dedupe.** Webhook and sweep take the same transaction advisory lock
   (`stripe_payout:<id>`), use the same records and engine idempotency keys; whichever is second
   answers duplicate. Stripe is called outside any database transaction.
5. **Sweep.** Nightly (`stripe.payouts.sweep`, 16:05 UTC), scheduled by the owner-side scheduler,
   one job, run by the worker as lf_app only when `LF_STRIPE_SECRET_KEY` and the payout owner
   (`LF_STRIPE_PAYOUT_TENANT_ID`, `LF_STRIPE_PAYOUT_COMPANY_ID`) are set. It lists
   `GET /v1/payouts?status=paid|failed&arrival_date[gte]=now − 30 days&limit=100`, at most 10 pages
   per status (more is refused), GET only. One payout's failure does not stop the others; the job
   then fails so pg-boss retries it.

## Consequences

- Positive: the bank balance never shows a payout that did not arrive; fees stay expensed; missed
  webhooks no longer leave payouts unposted for 30 days.
- Negative: payouts older than 30 days missed before configuration still need a person (T-0437);
  the bank reconciliation of a failed payout's lines (deposit + return, or neither) is a follow-up
  (T-0436).

## Amendment 1 — 2026-12-20: bank reconciliation of a failed payout (T-0436, RQ-0251, DL-1590..DL-1593)

No change to GP-027, GP-061 or the posting path; a data-model addition of the bank module
(migration 0110; renumbered from file 0109 at merge).

1. **Return line.** A posted payout failure is a bank match candidate (`stripe_payout_failure`):
   its GP-061 entry, −payout amount, dated the failure date, with the payout's references. Exact and
   unique = automatic; otherwise a stored suggestion (the 0107 guard widened). Recorded as a
   `journal_entry` match (DL-1590).
2. **Later deposits.** A failed payout is no candidate (exact or amount) for a line dated on or
   after its failure; stale open payout suggestions are dismissed by the next run and refused on
   accept (`PAYOUT_FAILED`) (DL-1591).
3. **Never arrived.** A person reconciles the payout's GP-027 and GP-061 entries against each other
   (`app.bank_book_offset`, guarded, insert-only but for the undo columns, RLS ENABLE + FORCE); an
   entry in an active offset cannot be matched to a statement line; the report leaves both out once
   both are dated by as-of. Nothing is posted (DL-1592). Undo and screen: T-0446, T-0447 (DL-1593).
4. **Guarded updates (migration 0111, security review 1 M1 and L1).** An undone offset is final.
   On an active one the only change allowed is the undo (`matched` → `unmatched` with
   `unmatched_by` and `unmatched_at`), and every other column is immutable. The undo is refused when
   a completed reconciliation or a hard-locked period covers the pair's later entry date. Enforced
   for every caller by a BEFORE UPDATE trigger (DL-1594, DL-1598).

## Amendment 2 — 2026-12-21: undo, routes and screen for a failed payout's pair; database guard for a failed payout's deposit match (T-0446, T-0447, DL-1611..DL-1615)

No change to GP-027, GP-061 or the posting path; nothing is posted by any of this.

5. **Undo (T-0446).** `undoFailedPayoutPair({ bankAccountId, stripePayoutId, by })` sets the active
   offset to `unmatched`; the 0111 trigger stays the rule and its refusals are mapped
   (`RECONCILED`, `PERIOD_LOCKED`, `NOT_MATCHED`). It locks the bank account row first, and
   `completeReconciliation` now locks the same row before the statement, so an undo never commits
   during a completion (DL-1602 note). Audited `bank.failed_payout_pair_undone` (DL-1611).
6. **Database guard for a failed payout's deposit (migration 0112, T-0436 review L3).** A BEFORE
   INSERT trigger on `app.bank_match` refuses a Stripe payout's GP-027 entry for a statement line
   dated on or after the payout's `failed_on` (`bank_match_payout_failed`, mapped to
   `PAYOUT_FAILED`), after taking the connector's payout advisory lock, so a failure being posted
   is seen (DL-1612). *(The date compared is replaced by ADR-0145 (T-0496): the bank's date from
   `app.payout_failure_bank_date`. The rule and the error are unchanged.)*
7. **Routes (public API).** `POST /bank-rec/accounts/:id/failed-payouts/:payoutId/reconcile` and
   `.../undo` need `bank.reconcile` **and** a fresh step-up (300 s), an Idempotency-Key, and are
   audited; the report gains `failed_payout_pairs` and `reconciled_pairs` (decimal strings)
   (T-0436 review L2, DL-1613).
8. **Screen.** The reconciliation report shows the failed payouts with both entries, "Reconcile as
   a pair" and, for reconciled pairs, "Undo"; the step-up prompt is the shared one (DL-1614).

Security-relevant (a new guard and two step-up routes): an independent security review is
requested before merge (DL-0691, DL-1615).
