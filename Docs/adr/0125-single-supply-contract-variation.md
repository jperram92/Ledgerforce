---
adr: 0125
title: "Single-supply contract variation: a document dated at agreement that attributes the change through the GP-040 mechanism (GP-057) and varies the contract total"
status: Accepted
date: 2026-11-30
author: claude
category: accounting
human_gate: yes
supersedes: none
superseded_by: none
---

# ADR-0125: Single-supply contract variation dated at agreement (GP-057)

## Status
Accepted by claude under the product owner's standing accounting delegation (DL-0263, gate 1 and
the golden posting GP-057). Research: RQ-0207. Decisions DL-1150 to DL-1156. It changes the data
model (one table, migration 0093) and the accounting treatment of a price change agreed before the
final invoice (design §10.6). It extends ADR-0089 (R5, R6, R7 and addendum A); it supersedes
nothing.

## Context and problem statement
ADR-0089 R6 (addendum A) posts a price change on the final invoice (GP-045b/c) only when the
variation is agreed on the invoice date; otherwise the final invoice is refused
(VARIATION_NOT_ON_INVOICE_DATE). On the accruals basis an adjustment belongs to the period in which
the supplier becomes aware of it (s 29-20(1), ATO extract in the accounting review of T-0168,
finding 7), so a variation agreed earlier must be reported in the period of agreement. R5 also
refuses receipts above the original total even after an agreed increase.

## Decision drivers
- Report each adjustment in the period of agreement; repeat no GST on the final invoice.
- Revenue only when the single performance obligation is satisfied (the final invoice).
- No new accounts, tax codes or BAS rules: the code-driven BAS query stays unchanged (ADR-0089).
- Posted is immutable: the variation is its own document; a correction is a further variation.

## Considered options
1. **Post the change on revenue at agreement (the GP-045b/c delta lines dated earlier).** Rejected:
   recognises revenue before completion and forces the final invoice to split revenue already
   recognised.
2. **Keep refusing; require the final invoice on the variation date.** Rejected: wrong period for
   any variation agreed before completion (review finding 7).
3. **A variation document that attributes the change exactly as 40a attributed the supply (coded
   line on CUSTOMER_PREPAYMENTS, uncoded contra, GST through GST_ATTRIBUTED_UNBILLED), or removes
   it as 44c does, and varies the contract total for receipts, the final invoice and the
   cancellation.** Chosen.

## Decision outcome
- `recordSingleSupplyVariation` records a variation of an open contract: the varied GST-exclusive
  total, the date of agreement and a reason, idempotent by key, serialised with receipts on the
  contract lock.
- Accruals with GST attributed: an increase posts GP-057a (source `ar.prepayment`, source id the
  contract), a decrease GP-057b (source `ar.credit_note`) with adjustment-note particulars also
  within $75; the change's GST is the GST on |Δ| by the company rounding rule.
- Accruals with nothing attributed, or cash basis: no journal; only the total changes.
- The contract's known net = original + Σ changes; attributed GST = attribution + Σ posted GST.
  Receipts are limited by the varied total (R5); the final invoice at the varied total is GP-045a
  with varied amounts (GP-057c/d); the cancellation is GP-044 with the varied N and T.
- Refused with nothing written: contract not open; varied gross below the cash received; no change,
  varied net ≤ 0 or not whole cents, reason not 1–500 characters; a date before the contract, its
  last receipt or last variation; a basis change. Receipts, the final invoice and the cancellation
  are dated on or after the last variation. Reversing the attributing receipt after a posted
  variation is refused (VARIATION_AFTER_ATTRIBUTION).
- `app.single_supply_variation` (0093): immutable, tenant-owned, RLS ENABLE + FORCE, lf_app
  SELECT/INSERT, covered by the cross-tenant suite.

## Consequences
Good: correct period for every variation; final invoice repeats no GST; receipts after an
increase are possible; no new account or code. Bad: the variation journal nets to zero on
CUSTOMER_PREPAYMENTS (as 40a, documented in the golden); a variation cannot be reversed, only
offset by another variation. Neutral: primary law (s 29-20, s 19-10, s 29-80, AASB 15) still
unread from the build environment; the AC-11 reading stays with T-0218.

## Compliance and verification
| Check | Where |
|---|---|
| GP-057 tables balance, parsed Approved; engine replay | `packages/ledger/src/golden/*.test.ts` |
| Variation journals, final invoice and cancellation after a variation, refusals, idempotency, BAS | `packages/modules/ar/src/single-supply-variation.db.test.ts` |
| Invariants over random variations (R11) | `packages/modules/ar/src/single-supply-variation.prop.db.test.ts` |
| Table immutable, RLS, cross-tenant | `packages/db/src/testing/cross-tenant.ts`, the db test above |

## Amendment A1 (2026-12-07, T-0292; DL-1360..DL-1363; RQ-0222; GP-060)
- **Ordering narrowed (DL-1360, supersedes DL-1153's ordering refusals).** Only two orders are
  refused: a first, GST-attributing receipt dated before a variation that posted nothing, and a
  variation dated before the attribution date of a contract whose GST is attributed. A variation
  may be dated before a later receipt or an earlier-recorded variation; receipts that do not
  attribute, the final invoice and the cancellation may be dated before a variation. The other
  refusals of the decision outcome stand.
- **Change GST (DL-1361, GP-060).** "The change's GST is the GST on |Δ|" is replaced by
  δ = round(rate × varied net) − the contract's attributed GST (company rounding rule); the change
  on a final invoice (GP-045b/c) uses the same difference. The GST reported on a contract is then
  always round(rate × final net) (ADR-0089 R11). GP-057 and GP-045 figures are unchanged.
- **Minors (DL-1362).** Variations are listed in single-supply BAS preparation; variation lines
  carry "Contract variation" line memos; a posting variation in a locked period is refused by the
  engine (PERIOD_LOCKED), one that posts nothing is accepted.
- **Migration number (DL-1363).** The table is created by `0092_ar_single_supply_variation.sql`,
  not 0093 as written above; the file is not renamed.
No other rule changes; the status stays Accepted. Primary law (s 19-50/19-55, s 29-20) remains
unread from the build environment (RQ-0222 S1).

## Amendment A2 (2026-12-07, T-0292 accounting review 1; DL-1406..DL-1409; RQ-0222 addendum A)
- **Ordering (DL-1406, supersedes DL-1360 in part).** A variation, the final invoice and the
  cancellation are again refused when dated before the contract's last variation (review B1–B3);
  every document carries the contract's figures as at its own date. Non-attributing receipts before
  a variation, and a variation after the attribution but before a later receipt, stay allowed.
- **Before the attribution (DL-1407).** Refused; the message names the reversal remedy and its
  dead ends (last-in-first-out reversals, PERIOD_LOCKED, VARIATION_AFTER_ATTRIBUTION). A correction
  posted at the attribution date is T-0351.
- **Lock policy (DL-1408).** The GST-ADJ coding uses the posting date resolved by the tenant
  lock-date policy; BAS preparation lists posted variations by entry date with `movedFrom`.
- **Drift (DL-1409).** A residue between the attributed GST and round(rate × net) that a
  variation or final invoice cannot correct is refused GST_DRIFT and listed in BAS preparation.
No other rule changes; the status stays Accepted.

## Links
RQ-0207, RQ-0171, RQ-0178, RQ-0184; ADR-0089; GP-040, GP-044, GP-045, GP-057; DL-0263, DL-1150..DL-1156; amendment A1: RQ-0222, GP-060, DL-1360..DL-1363; amendment A2: DL-1406..DL-1409, T-0351.
