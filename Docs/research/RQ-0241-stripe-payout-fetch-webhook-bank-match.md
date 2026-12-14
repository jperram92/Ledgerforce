---
id: RQ-0241
title: How a Stripe payout is fetched, triggered by its webhook, routed to its company and matched to its bank statement line
status: resolved
opened: 2026-12-13
resolved: 2026-12-13
opened_by: claude
linked_tasks: [T-0130, T-0075, T-0060]
linked_adrs: [ADR-0049, ADR-0138]
superseded_by:
---

# RQ-0241 — Stripe payouts: fetch, `payout.paid` webhook and bank line match

## Question

T-0075 posts a Stripe payout as GP-027 from the payout and its balance transactions
(`processStripePayout`, RQ-0107). T-0130 must get those facts from Stripe and match the bank line.
Open points:

- **Q1.** Which API call returns the balance transactions of a payout, how is it paged, and when is
  its answer complete?
- **Q2.** Which event triggers the posting: is `payout.paid` enough?
- **Q3.** A payout carries no LedgerForce metadata (automatic payouts are created by Stripe's
  schedule). How does an unauthenticated-until-verified webhook find the tenant and company?
- **Q4.** Which date is the entry date?
- **Q5.** What does the bank statement line of a payout carry, so the T-0060 exact matcher (amount +
  reference + date window + unique both ways, RQ-0108) can match it to the GP-027 entry?
- **Q6.** Does any of this need a new golden posting?

## Sources consulted

| # | Source | Date | Finding |
|---|---|---|---|
| S1 | Stripe Node SDK `stripe@19.1.0` (generated from Stripe's OpenAPI spec), `types/Payouts.d.ts` `interface Payout` (downloaded with `npm pack`, read only, not installed) | 2026-12-13 | `arrival_date` (seconds): "Date that you can expect the payout to arrive in the bank"; `automatic`: `true` when created by the automated payout schedule, `false` when requested manually; `status`: `paid`, `pending`, `in_transit`, `canceled`, `failed` — "Some payouts that fail might initially show as `paid`, then change to `failed`"; `reconciliation_status` `completed` / `in_progress` / `not_applicable`: "If `completed`, you can use the Balance Transactions API to list all balance transactions that are paid out in this payout"; `statement_descriptor`: "Extra information about a payout that displays on the user's bank statement" (nullable); `trace_id { status, value }`: "A value that generates from the beneficiary's bank that allows users to track payouts with their bank. Banks might call this a 'reference number'", `value` only when `status` is `supported`; `metadata` nullable. |
| S2 | Same SDK, `types/BalanceTransactionsResource.d.ts` `BalanceTransactionListParams` | 2026-12-13 | `payout`: "For automatic Stripe payouts only, only returns transactions that were paid out on the specified payout ID"; standard list paging `limit` (1–100) and `starting_after`; list answers `{ object: 'list', data, has_more }`. |
| S3 | Same SDK, `types/BalanceTransactions.d.ts` and `types/EventTypes.d.ts` | 2026-12-13 | Balance transaction fields `id` (`txn_…`), `object: 'balance_transaction'`, `amount`, `fee`, `fee_details[]`, `net`, `currency`, `type` (includes `payout`); no `livemode` field. Event types `payout.paid` and `payout.reconciliation_completed` both carry the Payout object. |
| S4 | Repository: `packages/connectors/stripe/src/payout.ts` (T-0075), `client.ts` (list paging precedent `#listRefunds`, 20-page cap), `webhook.ts` (ADR-0049: verify the raw body before parsing, route by signed metadata, run in `withTenant`), `apps/api/src/config.ts` (one Stripe account per deployment: `LF_STRIPE_SECRET_KEY`, `LF_STRIPE_MODE`, `LF_STRIPE_WEBHOOK_SECRET`) | 2026-12-13 | The deployment talks to one Stripe account; receipts and refunds find their tenant from `lf_*` metadata LedgerForce wrote on objects it created. Payouts are created by Stripe, so no such metadata exists. |
| S5 | Repository: `packages/db/migrations/0056_bank_matching.sql`, `packages/modules/bank/src/matcher.ts` (T-0060, RQ-0108, DL-0312) | 2026-12-13 | `app.bank_match.source_kind` already allows `journal_entry` (the guard then requires `source_id = journal_entry_id`); `app.bank_match_suggestion.source_kind` allows only `customer_receipt` and `supplier_payment`, and the migration runner refuses `DROP CONSTRAINT`, so that CHECK cannot be widened (DL-0304). |
| S6 | Stripe support "Payouts and Reconciliation with Xero and Stripe" (https://support.stripe.com/questions/payouts-and-reconciliation-with-xero-and-stripe) and Synder "How to reconcile Stripe payments in Xero" (https://synder.com/blog/how-to-reconcile-stripe-payments-in-xero/), via web search result summaries (the pages themselves and docs.stripe.com/reconciliation/bank-reconciliation were not fetchable from the sandbox) | 2026-12-13 | Xero's Stripe feed treats a Stripe account as a clearing account: charges, fees and payouts are lines in it, the payout is a transfer to the main bank account, and the main bank feed line (the net payout) is matched to that transfer; Xero lists the balance transactions of each payout to tie its charges to invoices. Same model as GP-027 (clearing account, net payout to bank) and as this card (bank line matched to the payout entry). |
| S7 | `Docs/accounting/postings.md` GP-027 (Approved, DL-0256) | 2026-12-13 | GP-027 is the payout journal; its subledger note already says "the bank statement line 1,351.32 matches this entry in reconciliation (UC-08)". |

`docs.stripe.com` is not reachable from the sandbox (as in RQ-0107); the SDK types are generated
from the same OpenAPI specification and carry the field documentation quoted above.

## Analysis and conclusion

- **Q1 — fetch.** `GET /v1/balance_transactions?payout=<po_…>&limit=100`, following
  `starting_after=<last id>` while `has_more` (S2), read-only, through the existing fetch client
  (no SDK, ADR-0048). The list is only complete once the payout's `reconciliation_status` is
  `completed` (S1), and it works for **automatic** payouts only (S2). The answer includes the
  payout's own `payout`-type transaction, which `payoutFigures` already skips. Cap: 100 pages
  (10,000 transactions) — far above a daily payout of a small business; beyond it the client throws
  rather than post a partial payout (the T-0075 netting check would refuse it anyway).
- **Q2 — trigger.** Handle both `payout.paid` and `payout.reconciliation_completed`. Post only when
  the (signed) object says `status = paid`, `reconciliation_status = completed` and
  `automatic = true`; otherwise answer 200 `ignored` with a reason (`payout_reconciliation_pending`,
  `payout_not_paid`, `manual_payout`) so Stripe stops retrying — the later
  `payout.reconciliation_completed` event posts it. Whichever arrives second is a replay (posts
  nothing: idempotent on the payout id, T-0075). A manual payout's balance transactions cannot be
  listed by payout (S2), so it is not guessed. A payout that turns `failed` after `paid` (S1) needs
  a reversal and a golden posting of its own: follow-up card T-0402.
- **Q3 — tenant.** The deployment has one Stripe account (S4), so the company that owns that
  account's payouts is **deployment configuration**: `LF_STRIPE_PAYOUT_TENANT_ID` and
  `LF_STRIPE_PAYOUT_COMPANY_ID` (both UUIDs; both or neither). It is never read from the event
  (nothing in a payout is ours) and never looked up across tenants. Without it a payout event is
  answered 200 `ignored` (`payout_owner_not_configured`) with a warning log line: a 503 would make
  Stripe retry for three days and eventually disable the endpoint, which would also stop card
  receipts. Payouts missed that way are caught up by the sweep on card T-0402. Stripe Connect
  (`event.account`) is out of scope (design §5.7 has one account).
- **Q4 — date.** `arrival_date` is a Unix timestamp of the expected arrival day (S1); its UTC date
  is the entry date (as GP-028 dates Stripe by UTC). Currency must be AUD (GP-027, T-0075).
- **Q5 — bank match.** The payout's references are the payout id, the bank trace id when Stripe
  has one (`trace_id.value`, S1: what banks call the reference number) and the payout's
  `statement_descriptor` (S1: what shows on the statement). They are stored on `app.stripe_payout`
  (additive columns, migration 0104), and the T-0060 matcher gains a third candidate kind,
  `stripe_payout`: amount = the entry's net debit on the bank account's GL account, date = arrival
  date, references as above. The exact rule is unchanged (amount + whole-token reference + 14-day
  window + unique both ways). The match is stored as `source_kind = 'journal_entry'`,
  `source_id = entry id` — already allowed and guarded by 0056 (S5); no CHECK changes. An
  ambiguous payout candidate cannot be stored as a suggestion (S5) and is left unmatched; storing
  payout suggestions needs a new table: follow-up card T-0403. A generic "STRIPE" token is not
  used as a reference: it is not unique to a payout, and RQ-0108 requires an exact reference.
- **Q6 — golden.** No new journal shape: the webhook posts exactly GP-027 through
  `processStripePayout`; the match posts nothing. No new golden posting (GP-061/062 unused).

## Decision

DL-1485 (fetch and trigger), DL-1486 (deployment-configured payout owner), DL-1487 (bank match as
a `journal_entry` source, references stored by migration 0104), DL-1488 (scope and follow-up
cards). ADR-0138 records the integration-contract change (new event types and configuration).
