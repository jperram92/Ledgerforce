---
id: RQ-0266
title: Cash basis — how a reversed payment, refund or allocation is attributed on the BAS
status: answered
opened: 2026-12-25
resolved: 2026-12-25
opened_by: claude
linked_tasks: [T-0510, T-0499]
linked_adrs: []
superseded_by:
---

# RQ-0266: reversed cash allocations on the cash basis

## Question
On the cash basis, when a payment, refund or allocation of cash is reversed after it was counted
(a failed Stripe refund, GP-053), how much is attributed, and to which period?

## Access to sources (2026-12-25)
- `www.ato.gov.au` 403; `www.legislation.gov.au` and `www.austlii.edu.au` refused by the proxy
  (as in RQ-0262 and RQ-0264). Not worked around. No new source could be read.

## Sources
| # | Source | Kind | What it says |
|---|---|---|---|
| S1 | RQ-0097 (cash basis), `packages/modules/tax/src/bas.ts` | design, source | LedgerForce attributes a cash-basis document to the extent of cash allocated to it in the period (`CASH_SETTLEMENT_SOURCE_TYPES`). |
| S2 | RQ-0262 / T-0456 accounting review 1, ATO search extract | primary (extract, not page-verified) | On the cash basis an adjustment leading to a payment is made in the period of payment. |
| S3 | GP-053 (Approved) | golden | A failed refund never discharged the customer's credit (AASB 9 para 3.3.1); the allocation is reversed, the credit note is open again; "Tax/BAS: none (GST stays with the credit note)". |
| S4 | migration 0028 | source | A reversal is a new allocation with the amount and base releases negated; one per allocation. |
| S5 | `.agent/evidence/T-0510/red.txt` | test | The figures before the fix. |

## Findings
1. **Inference (S1, S3; corrected after T-0510 accounting review 1, minor 6).** The cash basis
   attributes to the extent paid; a reversed payment was not a payment, and the ledger records that
   (S3). So a reversal takes back exactly the share its original counted. S2 supports the period of
   the refund, not of its failure.
2. **Period (inference from S1, S2).** The take-back is attributed in the period of the reversal:
   the same period nets to nothing; a later period carries a negative share. LedgerForce never
   changes a lodged period; a lodged BAS that over-claimed is corrected with the ATO (a later BAS or
   a revision), which a registered agent decides (release query, DL-1778).
3. Not verified here: the exact provision for a refund that fails after it was claimed. Listed for
   T-0428 when the legislation sites are reachable.

## Conclusion
Signed releases (DL-1777). No golden changes.

## Questions for a registered tax or BAS agent (added 2026-12-25, DL-1789)
- A customer refund that fails after the BAS claiming it was lodged: an adjustment in the period of
  the failure, or an error in the earlier BAS (the refund never received)? If an error: within the
  debit-error limits (ATO extract: 18 months, $12,500 net GST below $20 million turnover) on a later
  BAS, otherwise a revision. Also listed on T-0428.

