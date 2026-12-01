---
id: RQ-0195
title: How late can Stripe fail a recorded refund, and how can the nightly sweep record such a failure when the webhook never arrived?
status: resolved
opened: 2026-11-29
resolved: 2026-11-29
opened_by: claude
linked_tasks: [T-0253]
linked_adrs: [ADR-0112, ADR-0103]
superseded_by:
---

# RQ-0195 — The nightly sweep for recorded Stripe refunds that Stripe failed

## Question

T-0229 (ADR-0112) reverses a recorded Stripe refund when a signed webhook reports it `failed` or
`canceled` (GP-053). A webhook that never arrives, or that the engine kept refusing until Stripe
stopped retrying (three days), is lost. T-0253 extends the nightly sweep (T-0208, ADR-0103) to paid
documents. Open points:

- **Q1.** How far back must the sweep look at paid documents (how late can Stripe fail a refund)?
- **Q2.** The failure record (`app.stripe_refund_failure`, migration 0087) requires a Stripe event
  id (`evt_…`, UNIQUE) and an event type of `refund.updated`, `refund.failed` or
  `charge.refund.updated`. How does the sweep get one, without weakening that constraint
  (migrations never drop or relax constraints, AGENTS.md directive 6)?
- **Q3.** How does the sweep avoid reversing twice (sweep and a late webhook)?

## Sources consulted

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | Stripe, "Refund and cancel payments" (https://docs.stripe.com/refunds), via web search summary (docs.stripe.com not reachable from this session) | 2026-11-29 | vendor docs | A card refund can fail when the issuer cannot process it (closed account, card problem); the bank returns the amount and Stripe adds it back to the balance; this "can take up to 30 days from the post date". For bank-debit / transfer methods a refund that cannot complete moves to `requires_action`; if the customer gives no bank details within 45 days it becomes `failed` and `refund.failed` is sent. Failure reasons include `expired_or_canceled_card`, `lost_or_stolen_card`, `insufficient_funds` (pending past the expiry window). |
| S2 | Stripe API, "List all events" (https://docs.stripe.com/api/events/list) and the Event object (https://docs.stripe.com/api/events/object), via web search summary | 2026-11-29 | vendor docs | Lists events "going back up to 30 days"; filters `type` or `types[]` (not both), `created[gt/gte/lt/lte]`, `delivery_success`, `limit`, `starting_after`; Retrieve Event access is guaranteed only for 30 days. |
| S3 | stripe@23.1.0 type definitions (`EventListParams`, `Event`, `Refund`), as used for RQ-0194's fixture | 2026-11-29 | library source | `types?: string[]`, `created?: RangeQueryParam`; Event `data.object` is the Refund for refund events; Refund.status `pending | requires_action | succeeded | failed | canceled`. |
| S4 | `packages/db/migrations/0087_ar_stripe_refund_failure.sql`, `0088_…_guard.sql` | 2026-11-29 | source code | event_id NOT NULL `^evt_…`, UNIQUE per tenant; event_type CHECK; UNIQUE per Stripe refund and per document; paid → cancelled needs this row and the posted reversal. |
| S5 | `packages/connectors/stripe/src/refund-failed.ts` `processRefundEvent` | 2026-11-29 | source code | Validates livemode, status, the recorded refund (PaymentIntent, cents, currency), the document and its entry; takes the party lock; reverses (GP-053) and records once; a duplicate is `refund_duplicate`; an engine refusal is NOT_POSTABLE and writes nothing. |
| S6 | RQ-0194, RQ-0185, ADR-0103, DL-1005, DL-1008 | 2026-11-29 | prior research | The webhook is the source of the failure; Stripe retries for three days; the sweep only looks; a refused reversal is reported once (DL-1008) and should be resolved by recording the reversal. |

Comparable systems: Stripe's own guidance (S2) is that events older than 30 days must have been
captured by webhooks; reconciliation tools built on Stripe (for example accounting sync products)
re-read objects and events on a schedule for exactly the missed-webhook case. ERPNext's Stripe
integration and Odoo's `payment_stripe` act on webhooks only and have no recovery for a missed
refund failure; we do not copy that gap.

## Findings

1. **Window (Q1).** The latest documented failures are a card refund returned up to 30 days after
   it posts (S1) and a bank-transfer refund that fails 45 days after entering `requires_action`
   (S1), which itself starts only after the transfer was attempted (days). 120 days from the paid
   date covers both with more than a month of margin, and keeps the nightly lookups bounded
   (one List Refunds per paid document of the last 120 days).
2. **Event (Q2).** The sweep must not invent an event id. Stripe still lists the failure's own
   event for 30 days (S2). Because the sweep runs nightly, a failure whose webhook was missed is
   normally seen within a day of the failure, well inside those 30 days, so the handler can fetch
   the genuine `refund.failed` / `refund.updated` / `charge.refund.updated` event (List Events,
   `types[]`, `created[gte]` = the refund's creation) and run the webhook's own
   `processRefundEvent` on it. The failure row then carries a real Stripe event id; no migration is
   needed and 0087's constraints stay as they are. When the event is no longer listed (the sweep
   was down for a month, or the failure predates T-0253), the handler cannot record it and fails
   permanently with a plain Sync issue (FAILURE_EVENT_GONE) telling a person to confirm in the
   Dashboard and correct the books by an approved journal.
3. **Once (Q3).** The failure row is UNIQUE per Stripe refund, per event and per document (S4), and
   `processRefundEvent` returns `refund_duplicate` once a failure is recorded (S5). Sweep and
   webhook run under the same party lock. Whichever comes first reverses; the other is a no-op.
4. **Trust.** The event comes from an authenticated, TLS-protected read of our own Stripe account
   with our secret key, so it is as trustworthy as a signed webhook; the handler additionally
   requires its metadata tenant, company and document to be the report's own, and
   `processRefundEvent` re-checks the recorded refund's PaymentIntent, cents and currency and the
   deployment's mode.

## Conclusion / decision

- `SWEEP_PAID_DAYS = 120`. The nightly job also sweeps paid Stripe documents of the last 120 days
  whose recorded Stripe refund has no failure row; a lookup (List Refunds of its PaymentIntent)
  that finds it `failed` or `canceled` publishes one `ar.refund.stripe_failure_unseen` event per
  Stripe refund (no second while one is undelivered).
- Handler `stripe.refund.failure_sweep_check`: repeats the look; fetches the failure's event from
  List Events; runs `processRefundEvent` (GP-053 reversal, failure record, document cancelled,
  `ar.refund.stripe_failed` notice). Permanent failures (dead letter → Sync issue):
  FAILURE_EVENT_GONE, REFUND_FAILURE_NOT_POSTED (engine refusal; a retry once the period is open
  reverses, which also resolves DL-1008's not-postable report). Never a Stripe create.

## Confidence

Medium-high for Q1 (vendor documentation via search summaries; the 120-day window has a wide
margin). High for Q2 and Q3 (source code and the 0087 constraints).
