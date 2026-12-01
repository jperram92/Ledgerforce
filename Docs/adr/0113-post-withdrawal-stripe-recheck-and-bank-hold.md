---
adr: 0113
title: "After a Stripe refund document is withdrawn, ask Stripe again 10 minutes later and hold bank refunds of the customer until that check is clear"
status: Accepted
date: 2026-11-29
author: claude
category: security
human_gate: yes (accepted under the owner's delegation DL-0691, with research RQ-0189 addendum A)
supersedes: none (supersedes only the residual-risk statement of DL-0951 and ADR-0107 "Bad / accepted trade-offs", bullet 2)
superseded_by: none
---

# ADR-0113: Re-check at Stripe after a withdrawal; hold bank refunds until it is clear

## Status

Accepted on 2026-11-29 by claude under the product owner's standing instruction DL-0691 (the
building agent decides open security choices after research), backed by RQ-0189 addendum A and
security review r13 of T-0207 (L1). It changes when money may leave by bank for a customer
(security model), adds an error to a public route (409 `AWAITING_STRIPE_CHECK`) and adds a delayed
outbox event (integration contract), so design §10.6 requires this record. An independent security
review of T-0255 is required before the card is `done`.

## Context and problem statement

A Stripe refund document is sent to Stripe inside the approval's transaction (ADR-0083). If the
request reaches Stripe and the database session then dies (failover, killed connection, crash),
the approval rolls back and the document reads unapproved again. A clerk can withdraw it at once
(T-0207, ADR-0107): the read-only lookup under the party lock finds nothing yet, the document is
cancelled and its credit freed. Stripe then completes the refund it received.

DL-0951 and ADR-0107 said this window is "bounded by the 30 s client deadline" and "detected
afterwards". Security review r13 (L1) showed that both are weaker than stated (RQ-0189 addendum A):

- the 30 s deadline aborts our socket; it does not cancel a request Stripe already received, and
  after a crash it does not apply at all. The real bound is Stripe's own processing time;
- detection was the nightly sweep (T-0208) and a refusal of a later *Stripe* create (r10 M1(c)).
  Nothing refused a *bank* refund of the freed credit, so it could be paid twice the same day.

Stripe's guidance for an unknown outcome is to reconcile before any further operation (RQ-0189
S13).

## Decision drivers

- Money leaves at most once per credit (design §3.9, §6.5); detection alone is not enough when a
  second payout by another channel can happen before the report.
- Fail closed: if Stripe cannot be asked, keep holding.
- No new table, no Stripe write, no change to the approve/send path, which is already reviewed.
- A held customer must be able to get their bank refund once the question is answered, and a
  person must be able to override a report they have dealt with.

## Considered options

1. **Delayed re-check + bank hold keyed on the re-check's delivery** (chosen).
2. **Time-based quiet window on unapproved withdrawals** (review fix 3): refuse a withdrawal for N
   minutes after the last approve attempt.
3. **Bank hold on a fixed time window after any Stripe cancel**, without a re-check.
4. **Ask Stripe synchronously in every bank request and approval.**

### Option 1 — delayed re-check + bank hold on its delivery

- Good, because the same read-only handler that the nightly sweep uses (ADR-0103) answers the
  question; its dead letter is already the Sync issue with a plain message.
- Good, because the hold ends exactly when the question is answered (handler completed), stays
  while Stripe is unreachable (retries, then a Sync issue), and is released by a person only by
  ignoring the issue.
- Good, because it needs no migration: the outbox event, inbox and Sync issue rows are the state.
- Bad, because a bank refund of a customer whose Stripe request was just withdrawn waits about
  10 minutes even when nothing happened at Stripe.

### Option 2 — quiet window on unapproved withdrawals

- Good, because it prevents the freeing of the credit in the first place.
- Bad, because the approve attempt rolled back, so its time must be recorded outside the approval
  transaction (an autonomous write), which the module does not have; a crash before that write
  leaves no trace and the window is open again.

### Option 3 — fixed time hold, no re-check

- Good, because it is a single query.
- Bad, because it ends on a clock, not on an answer: a slow Stripe or a stopped worker lets the
  bank refund through while the stray is undetected until night.

### Option 4 — synchronous Stripe lookup on bank requests

- Good, because the answer is fresh.
- Bad, because bank refunds would depend on Stripe being configured and reachable (they do not
  today), and the lookup moment can still precede the stray's landing.

## Decision outcome

Chosen option: **Option 1**, because it answers the actual question ("did Stripe receive it?") with
the existing read-only machinery, fails closed, and needs no new state.

Rules (each checked by a test, see below):

- **R1.** `cancelStripeCustomerRefund(trx, client, outbox, c)` publishes, when it cancels a Stripe
  document for the first time (not on a replay, not for a bank document), one outbox event in the
  same transaction: topic `ar.refund.stripe_unrecorded`, aggregate the document, payload
  `{ refundId, refundNo, recheck: 'withdrawn' }`, delivered
  `STRIPE_REFUND_RECHECK_DELAY_SECONDS` = 600 s after the commit (`deliverAfterSeconds`, pg-boss
  `startAfter`). 600 s is 20 times the 30 s request deadline and twice the 5-minute outbox job
  expiry and send idle timeout.
- **R2.** Its handler is the unchanged read-only `stripe.refund.unrecorded_check` (ADR-0103): a
  live Stripe refund carrying the cancelled document's `lf_refund_id` throws `HELD_AT_STRIPE`
  (`held_cancelled`, permanent), so the dead letter becomes one open Sync issue; with nothing live
  it completes. It never records, posts or calls a Stripe create.
- **R3.** `createCustomerRefund` (method `bank_batch`) and `approveCustomerRefund` (a `bank_batch`
  document), under the party lock, refuse `AWAITING_STRIPE_CHECK` while any
  `ar.refund.stripe_unrecorded` event of a *cancelled* Stripe document of the same party has no
  inbox row for `stripe.refund.unrecorded_check` and no `ignored` Sync issue. This covers the
  waiting re-check, a retrying one (Stripe unreachable), an open or retried Sync issue, and a
  nightly-sweep report of `held_cancelled`. The API answers 409 with the code and a message that
  names the document; nothing is stored.
- **R4.** A person who has dealt with a reported stray (for example by confirming at Stripe that
  the customer was paid there and adjusting the books) releases the hold by ignoring the Sync
  issue; ignoring is audited by the Sync issues inbox.
- **R5.** A Stripe request of the party is not held by R3; its approval's lookup refuses a create
  while Stripe holds a live refund for any cancelled document of the party (r10 M1(c)).
- **R6.** The wording of DL-0951 and ADR-0107's residual risk is corrected by DL-1021 and RQ-0189
  addendum A: the window lasts until Stripe has processed a request it already received; our
  30 s deadline bounds only our wait.

## Consequences

### Good

- A stray Stripe refund after a withdrawal is a Sync issue within about 10 minutes instead of
  overnight, and the customer cannot be refunded the same credit again by bank meanwhile.
- No migration; the hold is read from the append-only outbox, inbox and Sync issue rows.

### Bad / accepted trade-offs

- A bank refund for that customer waits about 10 minutes after a Stripe withdrawal, longer while
  the worker or Stripe is down.
- The seconds-long overlap between a stray landing and a new *Stripe* approval of the same party
  (R5) is accepted: it needs a different person with a fresh step-up within those seconds.
- A batch built from a bank refund approved *before* the withdrawal is not held: that refund was
  requested against credit the Stripe document did not use, so it cannot spend the freed credit.

### Follow-ups

- None new. T-0253 extends the nightly sweep to paid documents whose Stripe refund failed.

## Compliance and verification

| Rule | Enforced by |
|---|---|
| R1, R2 | `apps/worker/src/stripe-refund-recheck.db.test.ts` SS-UC11-25 (job delay 600 s, one event, replay adds none, dead letter → open Sync issue, no POST at Stripe, nothing recorded) |
| R3 | same file SS-UC11-26 (request and approval refused while waiting and while the issue is open; allowed after the re-check completed); `apps/api/src/ar/refunds-stripe.db.test.ts` SS-UC11-26 (409, nothing stored, 201 after completion) |
| R4 | SS-UC11-25 (ignoring the issue releases the hold) |
| R5 | SS-UC11-26 (a Stripe request is not held) |
| Race (AC-4) | `packages/modules/ap/src/customer-refund-cancel.db.test.ts` SS-UC11-27 (cancel first: the batch line is observed blocked, then refused by the 0084 guard) |
| All | `pnpm typecheck`, `pnpm -s lint`, db and api-db projects; independent security review |

## Addendum A — security review r14 (2026-11-29, DL-1027..DL-1029)

Accepted by claude under DL-0691 with RQ-0189 addendum B. The rules above stand, with these
corrections and additions:

- **R1 (wording).** The delivery job's `start_after` is pg-boss `job_now()` + 600 s, and
  `job_now()` is the *start* of the cancel's transaction, not its commit (review L3). The real
  delay after the commit is 600 s minus the time the cancel spent asking Stripe (seconds; 30 s
  per request at most). The margin over the 30 s request deadline still holds.
- **R2a (M1).** The worker registers the read-only re-check and failure-sweep handlers with or
  without a Stripe key (`stripeRefundHandlers`). Without one they fail permanently with
  `STRIPE_NOT_CONFIGURED`, so the report becomes a Sync issue that can be retried once the key is
  set, or ignored with a note. A report can no longer complete unanswered.
- **R3a (L1).** The hold matches the report's Sync issues under `stripe.refund.unrecorded_check`
  and under `outbox.deliver` (a dead letter that carries no handler output).
- **R4 (replaced, L2).** Only an issue ignored with a non-empty note releases the hold. The API
  refuses to ignore an open issue of `ar.refund.stripe_unrecorded` without a note
  (400 `note_required`). A bank refund's GET and approval views, and the approval's audit row,
  carry `stripe_hold_released` (refund, Sync issue, who, when, note) for releases of the
  customer's holds in the last 30 days. Whoever released one may not approve that customer's bank
  refunds (403 `SOD_HOLD_RELEASE_SELF_APPROVAL`). No extra permission and no step-up are required
  to release (RQ-0189 addendum B).
- **Tests (L4).** Webhook and sweep racing in both orders, a listed event naming another tenant
  or of live mode, and List Events paging past 20 pages (`too_many_events`, retryable) are covered.

| Rule | Enforced by |
|---|---|
| R2a, R3a, R4 (module) | `apps/worker/src/stripe-refund-recheck.db.test.ts` SS-UC11-26 r14 tests (no key, generic dead letter, note, releases, releaser SoD) |
| R4 (API) | `apps/api/src/ar/refunds-stripe.db.test.ts` SS-UC11-26 r14 L2 (400 without note, view and audit row, 403 for the releaser) |
| L4 | `packages/connectors/stripe/src/stripe-refund-sweep.contract.db.test.ts` (race, foreign tenant, livemode); `client.contract.test.ts` (too_many_events) |
