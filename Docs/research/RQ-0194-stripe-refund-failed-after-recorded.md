---
id: RQ-0194
title: How is a Stripe refund that LedgerForce recorded as paid, and that Stripe later reports failed or canceled, booked and handled?
status: resolved
opened: 2026-11-23
resolved: 2026-11-23
opened_by: claude
linked_tasks: [T-0229]
linked_adrs: [ADR-0112, ADR-0091, ADR-0083, ADR-0049]
superseded_by:
---

# RQ-0194 — A Stripe refund that fails after it was recorded paid

## Question

T-0172 and T-0189 record a Stripe refund document as `paid` once Stripe holds a *live* refund
for it (`pending`, `requires_action` or `succeeded`; RQ-0173). They post GP-006 (Stripe variant):
Dr AR control (customer) / Cr Stripe clearing, and allocate the refund's open item to the credit
note's, so the customer's credit is cleared. Security review r10 finding I1: a `pending` refund
can later become `failed` or `canceled` at Stripe. The money then stays with (or returns to) the
merchant, but the document stays `paid`, the credit stays cleared and clearing stays credited.
A resend needs `requested`, so nothing can follow.

- **Q1.** Which Stripe events report that change, what does their payload carry, and how are
  they delivered (order, repeats, several events for one change)?
- **Q2.** What is the correct accounting for a refund that never reached the customer, and on
  which date? Is the reversal of the GP-006 Stripe variant covered by an Approved golden posting
  (GP-019, the generic reversal rule), or is a new expectation needed?
- **Q3.** What state does the refund document take, so the customer's credit can be refunded or
  used again, without weakening the money-out controls (ADR-0074, ADR-0091)?
- **Q4.** How is the webhook kept safe: signature, replay, tenant routing, never money out?
- **Q5.** How do comparable systems handle a failed gateway refund?

## Why it matters

Overstated refunds misstate AR (the customer is still owed the credit) and Stripe clearing (the
merchant's balance still holds the money), so the Stripe payout reconciliation (GP-027) breaks.
The customer's credit is locked for good. The handling runs unattended from a public webhook, so
it must never move money and never touch another tenant.

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | `npm pack stripe@23.1.0`, `package/esm/resources/Refunds.d.ts`, `Refund.status` | 2026-11-23 | primary (official SDK generated from Stripe's OpenAPI spec, API version `2026-10-28.endive`) | "Status of the refund. This can be `pending`, `requires_action`, `succeeded`, `failed`, or `canceled`." |
| S2 | same file, `Refund.failure_reason`, `failure_balance_transaction` | 2026-11-23 | primary | `failure_reason`: "Possible values are: `lost_or_stolen_card`, `expired_or_canceled_card`, `charge_for_pending_refund_disputed`, `insufficient_funds`, `declined`, `merchant_request`, or `unknown`." `failure_balance_transaction`: "After the refund fails, this balance transaction describes the adjustment made on your account balance that reverses the initial balance transaction." |
| S3 | same file, `Refund.id`, `amount` (cents), `currency` (lowercase), `payment_intent`, `metadata`, `created` | 2026-11-23 | primary | The refund object carries its id, integer amount in cents, lowercase currency, the PaymentIntent refunded and the metadata set at create (here `lf_tenant_id`, `lf_company_id`, `lf_refund_id`, `lf_credit_note_id`, refund.ts). |
| S4 | same package, `package/esm/resources/Events.d.ts`: `RefundUpdatedEvent` (`refund.updated`), `RefundFailedEvent` (`refund.failed`), `ChargeRefundUpdatedEvent` (`charge.refund.updated`) | 2026-11-23 | primary | All three carry `data.object: Refund` and `previous_attributes?: Partial<Refund>`. `refund.updated`: "Occurs whenever a refund is updated." `refund.failed`: "Occurs whenever a refund has failed." `charge.refund.updated`: "Occurs whenever a refund is updated on selected payment methods. For updates on all refunds, listen to `refund.updated` instead." |
| S5 | same file, `EventBase` (`id`, `created`, `livemode`, `api_version`, `pending_webhooks`) | 2026-11-23 | primary | `created`: seconds since epoch; `livemode` says the mode of the object; "The contents of `data` never change". |
| S6 | `package/esm/resources/WebhookEndpoints.d.ts` `EnabledEvent` | 2026-11-23 | primary | `refund.created`, `refund.failed`, `refund.updated`, `charge.refund.updated` are separately enabled event types of one endpoint, so one failure can reach the endpoint as up to three events with different ids. |
| S7 | RQ-0104 (S1–S3: signature `t=…,v1=…`, at-least-once delivery, no ordering guarantee, event id as idempotency key) and RQ-0173 (live vs failed/canceled) | 2026-11-23 | primary (via RQ) | Stripe may deliver an event more than once and out of order; handlers key on the event id; a failed refund moved no money to the customer, a canceled one moved none. |
| S8 | `Docs/accounting/postings.md` GP-006 (Stripe variant), GP-019, Q11 resolution; `packages/ledger/src/reversal.ts` | 2026-11-23 | design / source | GP-019 is the reversal of a *sales invoice* with no allocations; Q11: "Void only when unallocated". `reverse()` refuses an entry whose open items are allocated (`ALLOCATED`); `reverseAllocation()` restores both items exactly. |
| S9 | AASB 9 *Financial Instruments* para 3.3.1 (derecognition of a financial liability only when it is extinguished: discharged, cancelled or expired) and AASB 108 para 42 (prior-period *errors*, as opposed to events of the current period) | 2026-11-23 | standard (cited from the standards as used in RQ-0095/RQ-0096; the AASB site was not reachable from this sandbox) | The customer's credit is a financial liability of the merchant. A refund that failed did not discharge it, so it was never extinguished. The failure is a new event of the period in which Stripe reports it, not an error of the earlier period. |
| S10 | `packages/db/migrations/0055_ar_customer_refund.sql` (status CHECK `requested`/`paid`/`cancelled`; `(status = 'paid') = (entry_id IS NOT NULL)`; guard: only `requested → paid / cancelled`), `0051` (`stripe_refund.stripe_status` CHECK live statuses only, insert-only), `packages/db/src/migrate.ts` (no DROP CONSTRAINT) | 2026-11-23 | source code | A new document status cannot be added (the CHECK cannot be widened); `stripe_refund` cannot take `failed`. `paid → cancelled` is possible if the guard (a function, replaceable with `CREATE OR REPLACE`) allows it, with entry and paid date cleared. |
| S11 | `packages/modules/ar/src/refunds.ts` `customerCredit` | 2026-11-23 | source code | Refundable credit = −(sum of the party's open AR items) − refunds `requested`. Reversing the allocation and the entry restores the credit note's open item; a `cancelled` document no longer counts. |
| S12 | RQ-0173 S6–S8 (Odoo 17 `payment_stripe` and `payment`, ERPNext `payment_request`) | 2026-11-16 (via RQ) | comparable OSS | Odoo keeps each refund as its own `payment.transaction`; a gateway failure puts it in state `error`/`cancel`, and a new attempt is a new transaction with a new reference. ERPNext cancels a document that was never paid and keeps it as history. |
| S13 | Xero and QuickBooks Online help on deleting/voiding a refund or payment (cited from the general practice described in the RQ-0096 report: "a payment that bounced is removed and the invoice/credit becomes outstanding again") | 2026-11-23 | comparable commercial (secondary; the vendor sites were not reachable from this sandbox) | A refund that did not go through is removed or voided, and the credit note is outstanding again; a new refund is a new transaction. |

## Findings

1. **Events (Q1).** A failure reaches the endpoint as `refund.updated` and, if enabled,
   `refund.failed` and `charge.refund.updated` (S4, S6), each with its own event id and the same
   Refund object. Delivery is at least once and unordered (S7). So the handling must be
   idempotent per **Stripe refund**, not only per event: the first event for the refund reverses
   it; later events (other ids) and redeliveries (same id) do nothing. `failed` and `canceled`
   are terminal (S1, S2: `cancel` only from `requires_action`, RQ-0173 S3), so an old `pending`
   event arriving after the failure cannot undo it. Live statuses need no action: the refund is
   already recorded. The Refund object carries everything needed to check it against the stored
   record: id, cents, currency, PaymentIntent, metadata (S3). The handler need not ask Stripe
   again: the event is signed and `data` never changes (S5); a terminal status cannot be stale.
2. **Accounting (Q2).** The refund never discharged the merchant's obligation to the customer, so
   the liability (the credit) was never extinguished (S9) and must be shown again; the money is
   back in (or never left) the Stripe balance, so clearing must be debited back (S2
   `failure_balance_transaction`). The correction of a posted entry is a reversal (design §3.3).
   The failure is an event of the period Stripe reports it in, not an error of the earlier period
   (S9 AASB 108), so the reversal is dated the failure date (the event's `created`, as a calendar
   date in the tenant's report time zone, never before the refund was paid) and, like GP-019, is
   moved to the first open period by the engine (never back-dated). This also matches Stripe's
   own balance: the reversing balance transaction is dated at the failure, so clearing
   reconciles with Stripe's balance per day (GP-027).
3. **Golden coverage (Q2).** GP-019 covers the *journal* shape of a reversal (every line swapped),
   but it is the reversal of a sales invoice and Q11 limits a void to an entry with no
   allocations (S8). The GP-006 Stripe entry is always allocated to the credit note. Its reversal
   therefore needs its own expectation: first the refund-to-credit-note allocation is reversed
   (no journal; both items restored exactly), then the entry is reversed (lines swapped, the
   reversal item allocated to the refund item), so the credit note's credit is open again. This
   is a new golden posting, **GP-053**, approved under DL-0263 (the next free number after
   GP-052, as the lead assigned). Tax/BAS: none (GP-006 has none; GST stays with the credit
   note, GP-005).
4. **Document state (Q3).** A new document status is impossible without widening a CHECK (S10).
   Options: (a) keep `paid` and derive "failed" in views — rejected: `paid` with a reversed entry
   misleads every reader and every code path that treats `paid` as done (the send's replay, the
   check, reports); (b) back to `requested` so the resend path can follow — rejected: it reuses an
   approval given for money that never left, re-arms automatic sends, and `paid → requested` would
   need the entry link cleared on a document that may be paid again by another entry; (c)
   **`paid → cancelled`**, entry and paid date cleared, with an append-only failure record that
   keeps the Stripe refund, the reversed entry, the reversal entry, the status and the reason, and
   an audit row. Chosen: a cancelled document stops counting as requested, the restored credit
   note makes the credit refundable again (S11), and a new refund goes through the normal
   request → approve (maker-checker) path. This is what Odoo (a new transaction) and ERPNext (the
   old document cancelled, kept as history) do (S12), and what Xero/QuickBooks users do by voiding
   the refund (S13). The database guard allows `paid → cancelled` only for a Stripe document whose
   failure is recorded against its own entry and whose entry is `reversed`.
5. **Safety (Q4).** The existing endpoint verifies the signature over the raw body and a ±300 s
   timestamp before parsing (ADR-0049). The tenant comes from the signed metadata
   `lf_tenant_id`, used only to open `withTenant` (RLS FORCE); the refund must then exist in that
   tenant as a recorded `stripe_refund` of the named company with the same PaymentIntent, cents
   and currency, and its document must be the metadata's `lf_refund_id`. Anything else is
   acknowledged and ignored (HTTP 200), so a mismatched or foreign event can change nothing. The
   handling calls no Stripe API at all, so it can never send money. Concurrency: the party lock
   that every send, check and cancel takes, then a re-read. A failure that cannot be posted (for
   example a period lock with no redirect) is not acknowledged (503), so Stripe retries for up to
   three days, as for the payment webhook's `NOT_CONFIGURED`.
6. **Telling a person.** The design's surface for connector events that need a person is Sync
   issues (§5.6; ADR-0103 uses the same pattern): an outbox event `ar.refund.stripe_failed` whose
   read-only handler fails permanently with a message naming the refund document, so its dead
   letter is the Sync issue. It succeeds (and a retried issue resolves) once a newer refund
   document of the customer exists.

## Conclusion / decision

- Handle `refund.updated`, `refund.failed` and `charge.refund.updated` on the existing
  `POST /webhooks/stripe`. Act only on `failed` and `canceled` of a recorded refund; ignore live
  statuses and anything that does not match the stored record.
- Reverse the GP-006 Stripe entry as GP-053: reverse the refund's allocation, then `reverse()` the
  entry, dated the failure date in the tenant's zone (engine period rules apply).
- Record an append-only `app.stripe_refund_failure` row (one per Stripe refund and per document;
  event id unique), move the document `paid → cancelled` (guard-checked), audit it, and publish
  `ar.refund.stripe_failed` for the Sync issue.
- Never call Stripe from the handling. Recorded in ADR-0112 and DL-1000 … DL-1005.

## Confidence

`medium-high`. Stripe facts come from the official SDK's generated types (docs.stripe.com was not
reachable from this sandbox). Accounting rests on AASB 9/108 as already used for GP-019/GP-036 and
on the existing GP-006/GP-019 entries. Comparable-system behaviour of Odoo and ERPNext comes from
their source (RQ-0173); the Xero/QuickBooks note is secondary.

## Follow-ups

- Replace the documented webhook fixture with a redacted test-mode recording when a key is
  available (RQ-0104 follow-up).
- A failure whose reversal the engine refuses (period locked with no redirect) is retried by
  Stripe for three days and then lost; the nightly sweep (T-0208) looks only at requested and
  cancelled documents. Card T-0253 adds paid Stripe documents whose Stripe refund is failed to
  the nightly sweep, so such a failure is found and reversed later.

## Addendum A (2026-11-29, security and accounting review r13, finding L3): events after the reporting date

Added by claude for review r13 L3 (DL-1010). It refines finding 2 and does not change the
conclusion for an ordinary failure.

- **Source.** AASB 110 *Events after the Reporting Period* para 3(a) (adjusting events provide
  evidence of conditions that existed at the end of the reporting period) and para 8 (an entity
  adjusts the amounts recognised for adjusting events). Cited from the standard as used in
  RQ-0095/RQ-0096; the AASB site was not reachable from this sandbox.
- **Finding.** A refund that was still `pending` at a reporting date and that Stripe reports
  `failed` after that date but before the financial statements are authorised can be evidence
  that the customer's credit was not discharged at the reporting date (the refund was never going
  to reach the customer, e.g. `expired_or_canceled_card`). That is an adjusting event under AASB 110
  para 3(a): the statements for the earlier period would show the credit as still owed. A failure
  for a reason that arose after the reporting date (e.g. `charge_for_pending_refund_disputed` on a
  dispute opened later) is non-adjusting.
- **Decision.** The ledger keeps GP-053's dating (the failure date, engine period rules): it is
  the system of record and never back-dates into a locked period. Whether a failure is an
  adjusting event is a year-end judgement for the preparer. The year-end close gets a check: list
  the Stripe refunds that were pending at period end and that failed before sign-off (the
  `stripe_refund_failure` rows with `failed_on` after the period end whose `stripe_refund` was
  recorded on or before it); for adjusting ones the preparer posts a reporting adjustment in the
  closing period through the usual manual journal (with its approval), which reverses in the next
  period. Recorded in UC-10 (business rules) and GP-053's rationale stays as written.
- **Confidence.** medium: the standard's text is quoted from memory of RQ-0095/0096 and should be
  checked against the current AASB 110 compilation when the site is reachable.
