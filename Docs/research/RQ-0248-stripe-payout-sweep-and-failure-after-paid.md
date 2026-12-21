---
id: RQ-0248
title: How missed Stripe payouts are caught up (List Payouts) and how a payout that fails after it was paid is booked
status: resolved
opened: 2026-12-15
resolved: 2026-12-15
opened_by: claude
linked_tasks: [T-0402, T-0130, T-0075, T-0448]
linked_adrs: [ADR-0138, ADR-0142]
superseded_by:
---

# RQ-0248 — Stripe payout catch-up sweep and the failed-after-paid payout

## Question

T-0130 posts an automatic Stripe payout as GP-027 from the signed `payout.paid` /
`payout.reconciliation_completed` webhook (RQ-0241, ADR-0138). Two gaps were left for this card
(DL-1488):

- **Q1.** A payout whose webhook was missed (endpoint down for longer than Stripe retries, or the
  payout owner not yet configured, DL-1486) is never posted. Which read-only Stripe call finds it,
  over which window, and how is the sweep bounded?
- **Q2.** Stripe documents that a payout can show `paid` and later turn `failed`. How and when is
  that reported, and what happens to the money?
- **Q3.** What is the right journal when a posted (GP-027) payout fails? Is a full reversal of
  GP-027 right? How do comparable systems (Xero, QuickBooks Online) book it?
- **Q4.** What if a payout fails before LedgerForce ever posted it?
- **Q5.** Which date does the failure entry carry?
- **Q6.** How do the sweep and the webhook avoid posting twice (same lock, same dedupe)?

## Sources consulted

`docs.stripe.com` is not reachable from the sandbox (the agent proxy answers 403 for that host,
2026-12-15, as in RQ-0107 and RQ-0241). As T-0130 did, the Stripe facts below come from the
official Node SDK's type definitions, which Stripe generates from its OpenAPI specification and
which carry the API reference text: `stripe@19.1.0` downloaded with `npm pack` into the session
scratchpad, read only, never installed or imported.

| # | Source | Date | Finding |
|---|---|---|---|
| S1 | `stripe@19.1.0` `types/Payouts.d.ts`, `interface Payout` | 2026-12-15 | `status`: "`paid`, `pending`, `in_transit`, `canceled` or `failed`. A payout is `pending` until it's submitted to the bank, when it becomes `in_transit`. The status changes to `paid` if the transaction succeeds, or to `failed` or `canceled` (within 5 business days). Some payouts that fail might initially show as `paid`, then change to `failed`." `failure_balance_transaction`: "If the payout fails or cancels, this is the ID of the balance transaction that reverses the initial balance transaction and returns the funds from the failed payout back in your balance." `failure_code`, `failure_message` (nullable). `automatic`, `reconciliation_status`, `arrival_date`, `livemode` as RQ-0241 S1. `original_payout` / `reversed_by`: payout reversals (a separate, manual-payout feature). |
| S2 | Same SDK, `types/PayoutsResource.d.ts` `PayoutListParams`, `cancel()` | 2026-12-15 | `GET /v1/payouts` filters: `arrival_date` ("Only return payouts that are expected to arrive during the given date interval", a range `gt/gte/lt/lte` or an exact value), `created`, `destination`, `status` ("`pending`, `paid`, `failed`, or `canceled`"), plus the standard list paging (`limit` 1–100, `starting_after`, `has_more`). `cancel`: "You can't cancel automatic Stripe payouts." |
| S3 | Same SDK, `types/EventTypes.d.ts` | 2026-12-15 | `payout.paid`: "Occurs whenever a payout is *expected* to be available in the destination account. If the payout fails, a `payout.failed` notification is also sent, at a later time." `payout.failed`: "Occurs whenever a payout attempt fails." Both carry the Payout object. `payout.canceled` exists (manual payouts only, S2). |
| S4 | Same SDK, `types/BalanceTransactions.d.ts` and `BalanceTransactionsResource.d.ts` | 2026-12-15 | Balance transaction `type` includes `payout`, `payout_cancel` and `payout_failure`; fields `amount`, `fee`, `fee_details`, `net`, `currency`, `created` (seconds), `source`; `retrieve(id)` is `GET /v1/balance_transactions/{id}`. |
| S5 | Repository: `packages/connectors/stripe/src/payout.ts` `payoutFigures` (T-0075), `payout-webhook.ts` (T-0130), `refund-sweep.ts` + `apps/worker/src/stripe-refund-sweep.ts` (T-0208/T-0253, the nightly sweep pattern), `client.ts` list paging caps | 2026-12-15 | `payoutFigures` skips only `type = payout` transactions and credits Stripe clearing with the gross of every other one; a `payout_failure` transaction (fee 0) in a later payout is therefore credited to clearing at its amount. The webhook posts under `pg_advisory_xact_lock(hashtextextended('stripe_payout:'‖id, 0))` and is idempotent on `app.stripe_payout (company, payout id)` and on the engine idempotency key `stripe-payout:<id>`. |
| S6 | Postings GP-003 (Stripe charge: Dr clearing gross / Cr AR), GP-027 (payout), GP-053 (failed refund: a failure is an event of its date, not an error of the original date) | 2026-12-15 | GP-027 does two things at once: it expenses the fees (and fee GST) of the charges in the payout out of clearing, and it moves the net from clearing to the bank. Only the second is undone by a failed transfer. |
| S7 | Xero and QuickBooks Online treatment — **prior knowledge, not fetched** (their help pages were not reachable from the sandbox; recorded as unverified) | 2026-12-15 | Both model a Stripe account as a clearing/bank account and a payout as a **transfer** from Stripe to the main bank account (Xero's Stripe feed "Transfer to/from"; QuickBooks Online "Transfer" or a deposit from the Stripe clearing account). A failed payout is undone by removing or reversing that **transfer only**: the money is back in the Stripe account, the fees and sales stay recorded; the funds are paid out again in a later payout. Neither reverses the fee expense. |

## Analysis and conclusion

- **Q1 — catch-up sweep.** `GET /v1/payouts?status=paid&arrival_date[gte]=<now − 30 days>&limit=100`,
  following `starting_after` while `has_more` (S2), read-only, through the existing fetch client
  (ADR-0048). Each listed payout runs exactly the webhook's checks and post (automatic,
  reconciliation `completed`, AUD, livemode = deployment mode; GP-027 through
  `processStripePayout`). **Window 30 days of arrival dates:** Stripe retries an undelivered
  webhook for 3 days and settles a payout's final status within 5 business days (S1); 30 days
  covers both with a wide margin and a monthly close, while keeping the list small (an automatic
  daily schedule gives about 30 payouts). Older payouts missed before the owner was configured are
  not guessed: they need a person (follow-up card T-0437). **Bounded:** at most 10 pages (1,000
  payouts) per status per run, beyond which the client refuses (`too_many_payouts`) rather than
  sweep a partial list silently; each payout's balance transactions keep the T-0130 cap. Nightly,
  one job (the deployment has one payout owner, DL-1486) scheduled by the owner-side scheduler and
  run by the worker as lf_app only when the Stripe key and the payout owner are configured.
- **Q2 — failure after paid.** A payout can show `paid` and turn `failed` (S1); Stripe then sends
  `payout.failed` "at a later time" (S3) and creates a `payout_failure` balance transaction that
  returns the payout's funds to the Stripe balance (`failure_balance_transaction`, S1, S4). The
  returned funds are paid out again by a later automatic payout, in which the `payout_failure`
  transaction is one of the listed balance transactions (S4, S5). The sweep catches a missed
  `payout.failed` with the same List Payouts call and `status=failed`.
- **Q3 — journal.** A full reversal of GP-027 would be wrong: the charges' fees and fee GST were
  incurred whether or not the bank transfer succeeded (S6), and the later payout credits clearing
  only with the `payout_failure` amount (the net), so reversing the fee lines would leave the fees
  unrecorded for good. Comparable systems undo the transfer only (S7). The failure entry is
  therefore **Dr Stripe clearing / Cr payout bank account, the payout amount** (new golden
  **GP-061**, source `payments.stripe.payout_failure`, class `payout` as GP-027). Proof that
  clearing ties out: after GP-003 (Dr clearing 1,375.00), GP-027 (Cr clearing 1,375.00) and
  GP-061 (Dr clearing 1,351.32) clearing holds 1,351.32 = the money back in the Stripe balance;
  the later payout (`payout_failure` 1,351.32 → Cr clearing 1,351.32, Dr bank 1,351.32) brings it
  to 0.00 with the bank at +1,351.32 — exactly as if the first payout had arrived. No GST effect
  (a transfer of money), no party, no subledger. The GP-027 entry itself is not reversed and
  stays `posted`; the failure is recorded in a new insert-only table `app.stripe_payout_failure`
  (unique per payout; failure code; failure balance transaction; entry) — migration 0109.
- **Q4 — failed before posted.** If the payout was never posted (it failed before `paid`, or its
  webhook was missed), its charges' fees are still unrecorded and the returned net arrives in a
  later payout as `payout_failure`. Booking only that later payout would leave the fees in clearing
  for ever. So on `payout.failed` for an automatic payout whose reconciliation is `completed` and
  which has no GP-027 entry, GP-027 is posted first (from its listed balance transactions, dated
  the arrival date) and GP-061 right after, in one transaction: the bank nets to zero and the fees
  are expensed. If reconciliation is not `completed` the event is ignored (`payout_reconciliation_pending`)
  and the nightly sweep (`status=failed`) posts both once Stripe completes it. A manual payout is
  ignored as in T-0130. No new journal shape: GP-027 + GP-061 (GP-062 is not needed).
- **Q5 — date.** The failure is an event of its own date, not an error of the arrival date (GP-053
  reasoning, S6). The entry date is the UTC date of the `payout_failure` balance transaction's
  `created` (UTC as GP-027/GP-028 date Stripe), never before the payout's arrival date. The client
  retrieves that one balance transaction (`GET /v1/balance_transactions/<id>`, read-only) and the
  connector refuses it unless it is a `payout_failure` of the payout's currency with
  amount = net = the payout amount and fee 0 (anything else — e.g. a failure fee — has no golden
  and is refused, so Stripe retries and the issue is visible in the log). A closed or locked
  period refuses the post as for any payout (Stripe retries the webhook; the sweep job retries).
- **Q6 — one lock, one dedupe.** The sweep and the webhook call the same function
  (`processPayoutObject`) per payout: the same advisory lock key `stripe_payout:<id>`, the same
  idempotency (GP-027 on `app.stripe_payout`, GP-061 on `app.stripe_payout_failure` and the engine
  key `stripe-payout-failure:<id>`), the same audit rows. Whichever runs second answers
  duplicate and posts nothing. The sweep never calls a Stripe create (GET only).

## Decision

DL-1566 (sweep: List Payouts window, bounds, schedule), DL-1567 (GP-061 approved under DL-0263:
transfer leg only), DL-1568 (failed before posted: GP-027 then GP-061), DL-1569 (failure date and
the failure balance transaction check), DL-1570 (scope and follow-up cards T-0436, T-0437).
ADR-0142 records the accounting treatment and the integration-contract change (`payout.failed`,
the sweep). Migration 0109 adds the source type and `app.stripe_payout_failure`.

## Addendum 2026-12-21 (T-0448) — Q7 failure `source`, Q8 Connect `account`

Opened by the T-0402 security review (`.agent/evidence/T-0402/security-review-1.md`, L1 and I1).
`docs.stripe.com` is still blocked by the agent proxy (403), so, as above, the facts come from the
`stripe@19.1.0` type definitions (`npm pack` into the session scratchpad, read only, never
installed or imported).

| # | Source | Date | Finding |
|---|---|---|---|
| S8 | `stripe@19.1.0` `types/BalanceTransactions.d.ts` | 2026-12-21 | `source: string \| Stripe.BalanceTransactionSource \| null` — "This transaction relates to the Stripe object." The type is nullable because some transaction types relate to no object (e.g. `adjustment`, `stripe_fee`); nothing says a `payout_failure` may lack one. |
| S9 | `stripe@19.1.0` `types/BalanceTransactionSources.d.ts` | 2026-12-21 | `BalanceTransactionSource` includes `Payout`: the object a payout's balance transactions relate to is the payout. |
| S10 | `stripe@19.1.0` `types/Payouts.d.ts` `failure_balance_transaction` | 2026-12-21 | "the ID of the balance transaction that reverses the initial balance transaction and returns the funds from the failed payout back in your balance" — it is about that payout. |
| S11 | `stripe@19.1.0` `types/Events.d.ts` `interface Event` | 2026-12-21 | `account?: string` — "The connected account that originates the event." Present only on events of connected accounts. |
| S12 | `stripe@19.1.0` `types/WebhookEndpointsResource.d.ts` `WebhookEndpointCreateParams.connect` | 2026-12-21 | "Whether this endpoint should receive events from connected accounts (`true`), or from your account (`false`). Defaults to `false`." |
| S13 | `stripe@19.1.0` `types/lib.d.ts` `stripeAccount` | 2026-12-21 | Requests on behalf of a connected account carry that account (the `Stripe-Account` header); without it a request reads the platform's own objects. |

- **Q7 — may a `payout_failure` balance transaction have a null `source`?** No source says so.
  The nullable type is shared by every transaction type (S8); the payout is a listed source type
  (S9) and the failure transaction is defined as reversing *that payout* (S10). Accepting null
  only widened the check, against its own comment. **Conclusion:** require `source` to equal the
  payout id; a null or other source is refused (`INVALID_PAYOUT`). If Stripe ever sends null, the
  payout is not posted wrongly: the webhook answers 5xx and the nightly sweep's final attempt
  raises a Sync issue for it (T-0448 AC-3), so a person sees it. The client already refuses an
  expanded object (only a string or null passes its shape check).
- **Q8 — must payout events of a Connect `account` be refused?** LedgerForce runs on the
  platform's own Stripe account (DL-1486, one payout owner per deployment). A connected
  account's event reaches the endpoint only when the endpoint was created with `connect: true`
  (S12), and carries `account` (S11). Processing one would read the payout's balance transactions
  with the platform key and no `Stripe-Account` (S13): Stripe answers 404, the webhook 5xx, and
  Stripe retries; nothing posts wrongly. A Connect payout is not the owner company's money and
  must never post to its books. **Conclusion:** yes — a payout event that carries `account` should
  be answered `ignored` (a new reason, e.g. `connected_account_event`) before any Stripe call, and
  logged; the refund events should get the same rule. It changes the webhook's integration
  contract, so it is carded as T-0458 rather than folded into this hardening card (DL-1623).
