---
id: RQ-0264
title: BAS after a change of GST basis — which documents cross the change, how LedgerForce reports them today, and what may be done before the transition rule is sourced
status: answered (step 1, safety); open for step 2 (transition rule)
opened: 2026-12-24
resolved: 2026-12-24 (step 1 only)
opened_by: claude
linked_tasks: [T-0499, T-0456, T-0464, T-0505]
linked_adrs: [ADR-0146 (to be written for step 2)]
superseded_by:
---

# RQ-0264: documents crossing a change of GST basis

## Questions

- **Q1.** After a change of GST basis, which documents does the BAS report twice or never, in each
  direction? (T-0499 AC-1)
- **Q2.** Until the transition rule is known from a source, how can preparation avoid giving a
  wrong figure without warning? (AC-2, step 1)
- **Q3.** What is the transition rule: how is a document that crosses the change reported? (AC-3,
  step 2; **open**)

## Access to sources (2026-12-24)

- `www.ato.gov.au` answered **HTTP 403** to a plain request (as in RQ-0262).
- `www.legislation.gov.au` and `www.austlii.edu.au` were **refused by this session's proxy**
  (403, no rule allows the host). No attempt was made to get round either refusal.
- So neither the GST Act nor ATO guidance on a change of basis could be read. **GST Act
  Division 159** (changing accounting bases) is named by the accounting reviewer and by the builder
  **from memory only**. Nothing in this record quotes it, and nothing below depends on what it says.

## Sources

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | RQ-0153 S1, Finding 1; RQ-0223 S5 (ATO extracts recorded there) | 2026-12-24 | primary (extract, via RQ) | Cash basis is allowed below $10m aggregated turnover, or with permission. A change of basis or reporting cycle applies from the start of a tax period. |
| S2 | Accounting review 1 of T-0456 (`.agent/evidence/T-0456/accounting-review-1.md`) | 2026-12-24 | review | Reproduced: accruals → cash counts a GP-044a refund and a paid invoice twice; cash → accruals never reports an invoice unpaid at the change. Names Division 159 from memory and an ATO search extract (not page-verified): on the cash basis an adjustment leading to a payment is made in the period of payment. |
| S3 | `packages/modules/tax/src/bas.ts` (`basLabels`) | 2026-12-24 | source | The labels of a period follow the period's basis only. Accruals: entries by entry date. Cash: a document with open items counts by the share of cash allocations in the period; without items, on its date. No record of an earlier basis is consulted. |
| S4 | `packages/modules/tax/src/bas-preparation.ts` | 2026-12-24 | source | Preparation refuses a period across which the basis changes (`BASIS_CHANGED_IN_PERIOD`); nothing is said for periods after the change. |
| S5 | `packages/db/migrations` (`tax_settings`, `allocation`), `SOURCE_TYPES` | 2026-12-24 | source | `tax_settings` keeps one row per effective month. Allocations reference subledger entries, with negative rows for reversals. No source type posts a supplier credit. |
| S6 | `.agent/evidence/T-0499/red.txt`; `packages/modules/tax/src/bas-basis-change.db.test.ts`; `packages/modules/ar/src/bas-basis-change-credit.db.test.ts` | 2026-12-24 | test (real postings) | The figures below, measured on real postings (GP-001, GP-008, GP-024, GP-026, GP-029, GP-044a). |
| S7 | `feat/T-0464-entered-bas` (5cf4cd32), read only | 2026-12-24 | source | T-0464 builds the entry of lodged figures that differ from preparation. Not merged; not depended on. |

## Findings

1. **Q1 — measured (S3, S6).** Change on 1 October, monthly.
   - accruals → cash: every document dated before the change and settled after it is counted
     again as it is settled. Invoice paid in part before and the rest after: the rest is counted
     again (G1 825, 1A 75). Invoice with a credit allocated after: counted again on payment, net of
     the credit (1A 105). Credit note refunded after: 1A −20 again. Supplier bill paid after: 1B 250
     again. GP-044a cancellation (note held) refunded after: 1A −1,000 again.
   - cash → accruals: the share not settled at the change is never reported (the November payment
     of an invoice adds nothing; 1A 125 only from a new document).
   - Bad debt written off before the change and recovered after: reported once on both paths
     (GP-024 and GP-026 are journal-dated adjustments).
   - A credit allocated to an invoice moves no cash and by itself changes nothing.
   - Supplier credits: no product path posts one (S5). Recorded, not tested.
2. **Q2 — decision (inference, not law).** A figure known to be wrong must not be given without
   warning. Every BAS on the new basis lists the documents dated before the change that were open
   at it and are still open at the period start or settled in the period, with the amount and GST
   open at the change and the GST settled in the period. Recording the lodgement of such a period
   is refused unless the preparer states that they adjusted the figures. The settings screen lists
   the same documents before the basis is changed. This changes no posting and no golden: it reads
   only. (DL-1762, DL-1763.)
3. **Q3 — open.** How a crossing document is reported (once, in which period, and whether the
   unsettled share is reported in the last period before the change or the first after) cannot be
   read here. The extract in S2 is about adjustments on the cash basis, not about a change of basis,
   and is not page-verified. **Step 1 stays the release behaviour** until step 2 sources the rule
   or a registered tax or BAS agent confirms it (ADR-0146, Proposed, step 2).

## What a registered agent must confirm (for step 2)

- accruals → cash: that GST already reported on accruals for a document is not reported again when
  it is paid or refunded after the change (and for a part-paid document, only the unreported share).
- cash → accruals: in which period the GST on the share not paid at the change is reported.
- Whether bad debts and decreasing adjustments (GP-044a) follow the same rule.
- Whether the rule is written in GST Act Division 159 and the ATO's guidance on changing your
  accounting method, and the section numbers.

## Conclusion

Q1 and Q2 answered; step 1 built on them. Q3 open: no transition rule is built until it is sourced.
