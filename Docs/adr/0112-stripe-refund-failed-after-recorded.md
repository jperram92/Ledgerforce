---
adr: 0112
title: "A Stripe refund that fails after it was recorded is reversed from the signed webhook (GP-053) and its document is cancelled, reopening the credit"
status: Accepted
date: 2026-11-23
author: claude
category: accounting
human_gate: yes
supersedes: none
superseded_by: none
---

# ADR-0112: A Stripe refund that fails after it was recorded is reversed from the signed webhook (GP-053) and its document is cancelled, reopening the credit

## Status
Accepted by claude under the product owner's standing delegations: accounting (DL-0263, gate 1
and the golden posting GP-053) and security / open decisions (DL-0691). Research: RQ-0194.
Decisions DL-1000 to DL-1006. It also changes the data model (one table, a replaced guard
function; migration reserved as 0089, run locally as 0087), the integration contract (three more
Stripe event types on the existing webhook, a new outbox topic and handler) and an additive field
of the public refund view (design §10.6). It extends ADR-0049, ADR-0083 and ADR-0091 (and its r10
addendum, finding I1); it supersedes none of them. The security aspects (public webhook, tenant
routing, never money out) need the independent security review DL-0691 asks for; it is part of
this card's cross-provider review.

## Context and problem statement
A Stripe refund is recorded (`stripe_refund` row, GP-006 Stripe variant posted, refund allocated to
the credit note, document `paid`) as soon as Stripe holds it live: `pending`, `requires_action` or
`succeeded` (ADR-0091). Stripe can later move a `pending` refund to `failed` (the money returns to
the merchant's balance) or a `requires_action` one to `canceled` (no money moved). LedgerForce does
not listen for that, so the books overstate the refund, the customer's credit stays cleared, and
nothing can follow: a resend needs a `requested` document (security review r10, I1).

## Decision drivers
- Posted is immutable; corrections by reversal through the posting engine (AGENTS.md §4, §3.3).
- An Approved golden posting before any posting code (GP-053, DL-0263).
- The webhook is public: signature first, idempotent by event id, tenant routed under RLS, and it
  never moves money (ADR-0049, ADR-0083).
- Maker-checker for every money-out (ADR-0074): a new refund needs a new approval.
- Forward-only additive schema; the document status CHECK cannot be widened (migration runner).

## Considered options
1. **Poll Stripe nightly for recorded refunds.** Rejected as the main path: a day late, and it
   needs a Stripe call per refund. (Kept as follow-up T-0253 for failures the engine could not
   post within Stripe's retry window.)
2. **Keep the document `paid` and derive "failed" in views.** Rejected: `paid` with a reversed
   entry misleads every reader and every path that treats `paid` as done.
3. **Return the document to `requested`.** Rejected: reuses an approval given for a refund that
   never reached the customer and re-arms automatic sends; the `paid → requested` move would need a
   second approval model.
4. **Reverse from the signed webhook (GP-053) and cancel the document, keeping an append-only
   failure record; a new refund is a new document under the normal approval.** Chosen.

## Decision outcome
- **Events.** `POST /webhooks/stripe` also accepts `refund.updated`, `refund.failed` and
  `charge.refund.updated` (all carry a Refund object, RQ-0194 S4). The signature and timestamp
  are verified before parsing, as before. Live statuses are acknowledged and ignored (`refund_live`).
  Only `failed` and `canceled` act.
- **Routing and matching.** The tenant is the signed metadata `lf_tenant_id`, used only to open
  `withTenant` (RLS FORCE). In that tenant the Stripe refund must be a recorded `stripe_refund` of
  the metadata's `lf_company_id`, with the same PaymentIntent, integer cents and currency, whose
  refund document is the metadata's `lf_refund_id` and is a Stripe document. The event's
  `livemode` must equal the deployment's mode and the object's. Anything else is ignored (HTTP 200,
  reasons `unknown_refund`, `refund_mismatch`, `livemode_mismatch`, `malformed_refund`,
  `not_ledgerforce`), so it changes nothing.
- **Idempotency.** Per Stripe refund, not only per event: one failure row per Stripe refund
  (UNIQUE), one per document, the event id UNIQUE. A redelivery, or another of the three events for
  the same failure, answers `duplicate`. Under the customer's party lock (the lock every send,
  check and cancel takes), then a re-read.
- **Posting (GP-053).** In one transaction: reverse the refund's allocation to the credit note
  (`reverseAllocation`), then `reverse()` the GP-006 entry (source `ledger.reversal`, idempotency
  key `stripe-refund-failed:<re_…>`), dated the failure date: the event's `created` as a calendar
  date in the tenant's report time zone, never before the refund's paid date; the engine moves it
  to the first open period when that is locked. No journal line is written outside the engine.
  When the engine refuses (for example a locked period with no redirect), nothing is written and
  the webhook answers 503, so Stripe retries (for up to three days).
- **Document.** `customer_refund` moves `paid → cancelled`, entry and paid date cleared. The
  database guard (`app.customer_refund_guard`, replaced with `CREATE OR REPLACE`, same contract)
  allows that move only for a Stripe document whose failure row names its own entry and whose
  entry is `reversed`. A cancelled document no longer counts as requested; with the credit note
  open again, the credit is refundable through a **new** refund document under the normal
  approval (ADR-0074). Nothing is sent to Stripe.
- **History.** `app.stripe_refund_failure` (append-only for lf_app, RLS ENABLE + FORCE): event id
  and type, Stripe refund, document, status (`failed`/`canceled`), Stripe's `failure_reason`,
  reversed entry, reversal entry, failure date. `stripe_refund.stripe_status` stays the status at
  recording (its CHECK cannot take `failed`); the failure row is the newer status. One audit row
  `stripe.refund_failed` (actor `integration`) with before/after. The refund view's `stripe` block
  of a cancelled document with a failure is `status: failed`, `code: REFUND_FAILED_AT_STRIPE`,
  with the Stripe refund id and the reason.
- **A person is told.** An outbox event `ar.refund.stripe_failed`; its read-only handler
  `stripe.refund.failed_notice` fails permanently (`REFUND_FAILED_AT_STRIPE`, the message names
  the refund document, amount, Stripe refund and reason) so its dead letter is the Sync issue. It
  succeeds — and a retried issue resolves — once a newer refund document of the customer exists.

## Consequences
- The books follow Stripe without a person: AR shows the credit again and Stripe clearing is
  debited back on the failure date, matching Stripe's balance (GP-027 reconciliation).
- A refund document can now end `cancelled` after having been `paid`; its entry link lives in the
  failure row. Reports reading `customer_refund.entry_id` alone no longer see it (correct: it is
  reversed).
- Gate 4 of verify waits for the product owner's merge of GP-053 (ADR-0047), as expected.
- Follow-up T-0253: the nightly sweep also looks at paid Stripe documents whose Stripe refund is
  failed or canceled, for failures the webhook could not post within Stripe's retry window.

## Addendum (2026-11-29, security and accounting review r13): fixes M1, M2, L1, L2, L4
Added by claude for the findings of the independent review r13 (DL-1007 … DL-1010). It
strengthens the decision above and does not change this ADR's status.

- **L4 (correction).** "The event's `livemode` must equal the deployment's mode and the
  object's" is wrong: a Stripe Refund object has no `livemode` field. Only the event's `livemode`
  (the mode of the object, RQ-0194 S5) is compared with the deployment's mode; that is what the
  code does and what SS-UC11-23 tests.
- **M1.** The amount still refundable on a payment excludes Stripe refunds that have a failure
  row (as Stripe's `amount_refunded` does), so a failed refund of the payment's full amount can be
  refunded again through Stripe.
- **M2.** When the engine refuses the reversal, the webhook still rolls back and answers 503, and
  then, in a separate committed transaction, publishes one `ar.refund.stripe_failure_not_postable`
  event per Stripe refund whose read-only handler `stripe.refund.failure_not_postable` dead-letters
  into a Sync issue naming the document and the engine's reason (it succeeds once the reversal is
  recorded). A structured warn log line (`stripe.refund_failure_not_postable`, ids and the engine
  code only) is written on every refusal.
- **L2.** The reversal's effective date is resolved first (the engine's lock-date policy); the
  allocation reversal, the entry reversal and the failure record all carry it.
- **L1.** Migration 0088 (next free after the base's 0087; reserved range per the lead) replaces
  `app.customer_refund_guard` with the same contract: `paid → cancelled` also needs the failure
  row's Stripe refund to be the one recorded with the document's entry and its reversal entry to
  be the posted reversal of that entry.
- **L3** is an accounting-policy note (RQ-0194 addendum A, UC-10 year-end check); **L5** and **L6**
  are a card note and a golden-runner check (`checkReversalDeclarations`).
