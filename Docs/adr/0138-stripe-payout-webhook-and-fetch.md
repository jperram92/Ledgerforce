---
adr: 0138
title: "Stripe payouts post from the signed payout.paid / payout.reconciliation_completed webhook into a deployment-configured company, with the payout's balance transactions fetched from the API"
status: Accepted
date: 2026-12-13
author: claude
category: integration
human_gate: no
supersedes: none
superseded_by: none
---

# ADR-0138: Stripe payout webhook, balance-transaction fetch and payout owner configuration

## Status

Accepted 2026-12-13 (T-0130). Research RQ-0241; decisions DL-1485..DL-1488. Extends ADR-0049 (the
Stripe webhook endpoint) and ADR-0048 (fetch-based client, no SDK). No new runtime dependency, no
new journal shape (GP-027, Approved), no change to the signature check.

## Context and problem statement

T-0075 posts a payout as GP-027 given the payout and its balance transactions. Stripe tells us a
payout arrived with an event, but the payout object carries no LedgerForce metadata (automatic
payouts are created by Stripe's schedule), so the ADR-0049 routing by signed `lf_*` metadata does
not apply, and the balance transactions must be read from the API.

## Decision

1. **Events.** `POST /webhooks/stripe` also handles `payout.paid` and
   `payout.reconciliation_completed` after the unchanged signature and timestamp check. A payout
   posts only when the signed object says `status = paid`, `reconciliation_status = completed`,
   `automatic = true`, currency AUD and the event's `livemode` matches the deployment mode;
   otherwise the answer is 200 `ignored` with a reason (`payout_reconciliation_pending`,
   `payout_not_paid`, `manual_payout`, `livemode_mismatch`, `malformed_payout`).
2. **Owner.** The company that owns the deployment's Stripe account payouts is configuration:
   `LF_STRIPE_PAYOUT_TENANT_ID` and `LF_STRIPE_PAYOUT_COMPANY_ID` (UUIDs, both or neither), plus
   the existing `LF_STRIPE_SECRET_KEY` for the fetch. Without them a payout event is answered 200
   `ignored` (`payout_owner_not_configured`) and logged; a 503 would make Stripe retry and finally
   disable the endpoint, stopping card receipts too.
3. **Fetch.** `StripeClient.listPayoutBalanceTransactions(payoutId)`:
   `GET /v1/balance_transactions?payout=…&limit=100`, following `starting_after` while `has_more`,
   at most 100 pages; each item is validated (`txn_…`, integer amounts, fee details) or the
   response is refused as malformed. The fetch runs outside any database transaction.
4. **Post.** In the owner tenant (`withTenant`), under a transaction advisory lock on the payout id,
   `processStripePayout` posts GP-027 once (idempotent on the payout id; a replay answers
   `payout_duplicate`) and stores the payout's bank references (statement descriptor, trace id;
   migration 0104), with an audit row `stripe.payout_posted`.
5. **Bank match.** The T-0060 matcher treats posted payouts as exact-match candidates (references:
   payout id, trace id, statement descriptor); the match is stored as a `journal_entry` source.

## Consequences

- Positive: payouts post without a person; the bank line matches the payout entry instead of a
  second journal; no new dependency or CHECK change.
- Negative: one Stripe account per deployment maps to one company (as the rest of the connector);
  a payout that fails after `paid`, payouts missed while unconfigured, and suggestions for
  ambiguous payout lines are follow-ups (T-0402, T-0403).
