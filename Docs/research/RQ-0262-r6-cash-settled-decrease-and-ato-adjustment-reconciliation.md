---
id: RQ-0262
title: R6 on the cash basis and under credit_note_bas = ato_adjustment — which period a decrease settled in cash across periods is left out of, and how the GST reconciliation explains moved 1B adjustments
status: answered
opened: 2026-12-24
resolved: 2026-12-24
opened_by: claude
linked_tasks: [T-0456, T-0475, T-0499, T-0505]
linked_adrs: [ADR-0140]
superseded_by:
---

# RQ-0262: R6 on the cash basis and under `ato_adjustment`

## Question

T-0427 applies ADR-0140 R6 to single-supply BAS preparation (RQ-0253). A decrease with GST over
$75 whose adjustment note is not held when its own period's BAS is lodged is left out of that BAS
(`excludedLabels`). It is then carried into the first BAS lodged while the note is held
(`carriedInLabels`). The amounts moved are the label contribution of the decrease's journal entry
on the period's basis, and the GST collected control account is reconciled to 1A. Its tests cover
only the accruals basis with `credit_note_bas = net`. T-0456 asks:

- **Q1 (AC-3).** On the cash basis, a decrease may be settled in cash across periods. Which period
  is it left out of, and which period is it carried from?
- **Q2 (AC-2).** On the cash basis, is the amount moved the share reported in the decrease's own
  period, and is the amount carried equal to the amount left out?
- **Q3 (AC-1).** Under `ato_adjustment`, the decrease is reported at 1B (GP-058) and G1 is
  unchanged. Does the reconciliation explain a moved decrease without a false difference?
- **Q4.** Afterwards, are the T-0475 notices for cash-basis and `ato_adjustment` companies (m4,
  DL-1676) still needed for these cases?

## Access to sources (2026-12-24)

- `www.ato.gov.au` answered **HTTP 403** to a plain request from this session. No attempt was made
  to get round the refusal.
- `central.xero.com`, `help.myob.com` and `quickbooks.intuit.com` are **not allowed** by this
  session's network (proxy refusal). They were not probed further.
- ATO material is therefore taken only from the extracts already recorded in earlier research
  records, cited by record. Vendor behaviour is labelled "as known to the builder, not re-read".

## Sources

| # | Source | How read | What it says |
|---|---|---|---|
| S1 | GST Act s 29-5(2), recorded in RQ-0171 Finding 3 and RQ-0134 | primary, read by the builder of RQ-0134 (2026-11-10) | A cash-basis entity attributes GST on a supply "to the extent" the consideration is received in the period. |
| S2 | ATO *Identify your accounting basis* and *Choosing an accounting method*, RQ-0097 Finding 2 | search extracts (RQ-0097) | On the cash basis, GST is attributable to the period in which the consideration is received, "but only to the extent that the consideration is received in that tax period". A part payment attributes only that part. RQ-0097 records the proportional formula as its own inference. |
| S3 | ATO extract on cash-basis adjustments, T-0168 accounting review finding 13 (`.agent/evidence/T-0168/accounting-review-20261116.md`); RQ-0184 Q2 | search extract via an independent review | "cash-basis adjustments go in the period of payment". RQ-0184 applies it: a GP-044d refund's decreasing adjustment is attributed to the refund period. |
| S4 | RQ-0253 S1–S3: ATO *Adjustment notes*, GSTR 2000/29 para 30, GSTR 2000/37 | search extracts (RQ-0253) | A decrease above $75 cannot be attributed until the note is held. It goes to "the first activity statement you lodge after receiving the adjustment note". The test is the time the BAS is lodged. |
| S5 | RQ-0253 S5: ATO *How to make adjustments* | search extract | Under the accounts method, decreasing adjustments are at 1B and increasing ones at 1A, and G1 is still completed. |
| S6 | GP-058 (Approved), GP-029, GP-044, GP-045, GP-057; `packages/modules/tax/src/bas.ts` | source | Under `ato_adjustment`, an adjustment's base line and its GST collected line both carry GST-ADJ. On the accruals basis the debit on GST collected is a decreasing adjustment at 1B, G1 is unchanged, and 1A − 1B equals the `net` figures. The `credit_note_bas` setting is accruals-only (SS-PLAT-304). On the cash basis an adjustment-coded tax line is ignored, and the base line counts as a sale to the extent settled. |
| S7 | Repository: `single-supply-cancel.ts`, `single-supply-variation.ts`, `single-supply-final.ts` (GP-044, GP-057, GP-022/045) | source | On the cash basis: a cancellation posts **no entry**, and a variation posts **no journal**. A GP-022 final invoice carries **no adjustment note**, and a final invoice below the cash received is refused. The only decrease is the GP-044d refund: one bank payment of **all** the cash held, dated on the refund date, with no AR line. A partial refund is not offered. |
| S8 | Xero, MYOB and QuickBooks Online (Australia) cash-basis GST reports | as known to the builder, not re-read | All three report a cash-basis credit, refund or adjustment in the period the money moves, in proportion to the payment. None applies a held-at-lodgement note test; the user adjusts by hand. Xero shows documents of filed periods as adjustments in the next return, at their own labels (RQ-0253 S8). |

## Findings

1. **No R6 decrease is settled in cash across periods today (Q1; sourced from S7 and the code).**
   On the cash basis the four R6 sources reduce to the GP-044d refund. It is a single bank payment
   with no open item, so `basLabels` counts it in full on its entry date (fraction 1). Its own
   period is the refund period, and no other period receives any share of it.
   - Cancellation, variation and final-invoice reduction are accruals-only shapes; on the cash
     basis they post nothing that needs a note (S7).
   - A refund always repays the whole cash held. A partial refund cannot be recorded.
   - A partial *payment* (several GP-020 receipts) or a receipt reversal changes what is held
     before the refund. Neither is a decrease that needs a note.
2. **Rule for a decrease that is settled across periods, should one appear (Q1; sourced from S1–S3
   with the rule from S4; the combination is inference).**
   - Each cash-settled share is a decreasing adjustment of the period in which the cash is paid
     (S1–S3).
   - R6 applies to each share in its own period. A share is left out of the period whose BAS is
     lodged while the note is not held, and carried into the first BAS lodged while it is held
     (S4).
   - The $75 threshold stays on the whole decrease (RQ-0253 Finding 3: "the adjustment"). A $100
     decrease settled in two halves still needs a note for each half, the conservative reading.
   - LedgerForce today selects R6 decreases by the entry date and moves the entry's label
     contribution on that period's basis. That is right only while the entry has no open item on
     the cash basis (Finding 1).
   - Any future command that posts a cash-basis R6 decrease with an AR or AP open item (a partial
     or instalment refund, or a cash-basis credit note) must first extend R6 to select by settled
     share (card T-0505). SS-PLAT-540 checks that no R6 decrease entry of its own fixture has an
     open item; it does not detect a new command, so it is not a guard (accounting review 1, m3).
3. **The cash-basis amounts moved (Q2; source, tested).** The share reported in the refund's own
   period is the whole refund: G1 −gross and 1A −GST. That is exactly the amount `excludedLabels`
   leaves out. The carried-in amount is computed from the same entry over its own period, so it is
   equal (SS-PLAT-539).
4. **Reconciliation under `ato_adjustment` (Q3; source analysis, tested).**
   - The GST collected movement of a period includes the decrease (Dr GST collected). Under
     `ato_adjustment` the reported 1A does not include it, because the decrease is at 1B (S5, S6).
   - The T-0427 reconciliation compares the control movement with 1A alone. It therefore shows a
     false difference equal to the decrease's GST in two cases:
     - a decrease that stays in its own period because its note is held;
     - a decrease carried into a later BAS, which adds −GST to the control side but nothing to 1A.
   - The excluded case comes out right only because both errors cancel.
   - The control account must be compared with **1A − the decreasing adjustments of GST collected
     reported at 1B** (the GST-ADJ debits on the GST collected account in the reported set). That
     set is the period's own, less the excluded entries', plus the carried-in entries' from their
     own periods.
   - GST-ADJ debits on GST collected from other sources, such as a written-off sale (GP-024), are
     also at 1B and also in the control movement. The same term explains them.
   - On the cash basis the term is zero, because adjustment-coded tax lines are not reported there
     (S6).
   - Comparable systems reconcile a by-date ledger to the return by listing adjustments separately
     (RQ-0253 S8–S10).
5. **A finding outside R6, carded rather than fixed here.** Under the accruals basis, a GP-044a
   cancellation leaves a customer credit (an AR open item). If the company moves to the cash basis
   before that credit is refunded, the cash-basis query counts the 44a entry in the refund period.
   It does so by allocation to a cash refund, so a decrease already reported on the accruals basis
   could be reported again. This is a basis-change transition question (not R6, and not the
   card's scope). It is recorded in card T-0499 (accounting review 1 reproduced it, M1). The cross-period selection of Finding 2 is card T-0505.

## Conclusion

- **AC-3.** A decrease is left out of, and carried from, the period in which it is attributed. On
  the cash basis that is the period in which its cash is paid, share by share. Today every R6
  decrease on the cash basis is one payment in its entry period, so that period is the one it is
  left out of, whole, **for a company that has always been on the cash basis**. It does not hold
  after a change from accruals to cash: a GP-044a credit reported on the accruals basis and refunded
  after the change is counted again in the refund period, and the same happens to ordinary invoices
  and bills (accounting review 1, M1, reproduced; card T-0499, a release condition). SS-PLAT-540
  checks only its own fixture. Card T-0505 holds the extension for the day a split settlement can
  be recorded. Decision DL-1749.
- **AC-2.** The moved amount is the refund's whole contribution in its own period, and the carried
  amount equals it (SS-PLAT-539).
- **AC-1.** The reconciliation gains `adjustment1B`, the decreasing adjustments of GST collected
  reported at 1B, and `unexplained = reported1A − adjustment1B − controlAfterMoves`. Decision
  DL-1750. Labels are unchanged: the T-0427 label moves were already right under `ato_adjustment`
  (SS-PLAT-538 proves them, with mutations).
- **Q4.** The cash-basis and `ato_adjustment` figures of R6 are proven for every decrease
  LedgerForce can post while the company's GST basis stays the same, so the T-0475 m4 notice is no
  longer needed for these cases (DL-1751). It stays for a company whose basis has changed, until
  T-0499 is done (DL-1765). T-0475's other items (M2 lodged-form labels, m2 G labels on error
  corrections) are unaffected.

## Confidence

- Finding 1, Finding 3 and Finding 4: **high**. They follow from the code, the Approved goldens and
  the tests.
- Finding 2: **medium**. The cash-basis attribution and the note rule are each sourced from
  extracts (S1–S4). Combining them per share, and keeping the threshold on the whole decrease, is
  inference. No product path needs it today.
- S8: **low**. The vendor documentation was not reachable from this session.
