> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0510 accounting review: reversed cash allocations on the cash basis

Reviewed: dcd2fb7b against d3695141. Author: Claude; reviewer: Claude (same provider, so NOT the
cross-provider gate). 2026-12-25.

## Verdict: PASS WITH MAJORS (0 blockers, 1 major in T-0510, 1 major already owned by T-0465, 6 minors)

The code fix is right and can merge. The release query (M1) must be corrected before the release. M2 is an older
gap that this path can reach. T-0465, already a release condition, owns it but needs one addition.

Probe source: `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/p510.db.test.ts.txt` (copy to
`packages/modules/ar/src/zz-p510.db.test.ts`).

## Majors
**M1. The release query can reassure falsely and does not say what to correct.**
- **Unrecorded lodgements.** The header says "Without a lodgement, preparing the period again gives the right figure". A NULL `lodgement_id`
  only means no lodgement is recorded in LedgerForce. The BAS may have been lodged with the ATO from the wrong figures. Say: check whether it was lodged.
- **Empty result.** Run without a tenant set, it returns 0 rows (run), which looks like "nothing affected". Add a control row or a
  count of cash-basis companies checked, and make the instruction explicit for every tenant.
- **No GST, no direction.** It gives only the gross reversed. The error is TWICE the share reversed in both cases: 1A -40 instead of 0, or -20 instead of
  +20, for a credit note with GST $20. The card says the difference is "the GST reversed", which is half. For a failed customer refund GST was
  UNDERPAID (a debit error); a reversed receipt would be overpaid. Show document, GST, wrong and right label amounts, and direction.
- **"That BAS was prepared with the error" is not always true.** A reversal recorded after the lodgement was not in the lodged figures: the BAS then
  holds the original claim only, and the difference is $20, not $40. A BAS recorded after the fix is right. Compare `created_at` of the reversal and
  the lodgement with the deployment time, and compare the stored snapshot labels with today's preparation.
- **The card's fallback is wrong.** It says that without the query the GST reconciliation shows the over-claim. On the cash basis the reconciliation differs
  for any unpaid invoice (run: -116.67 with an ordinary unpaid invoice in the period), so it identifies nothing.
- **Instruction.** "A later BAS or a revision" needs: a debit error may go on a later BAS only within the ATO time and value limits; otherwise revise; ask a registered tax or BAS agent.

**M2. A failure recorded after its period was lodged, but dated inside it, disappears.** (probe 3)
1. October: credit note refunded, 1B 20.00. October recorded as lodged (snapshot 1A -20).
2. A reversal dated 27 October is then recorded. October now prepares as 0.00. November shows nothing for this credit note (0.00). No warning on either page.
3. The $20 is never given back: GST underpaid.
- Reachable by the code: the Stripe handler uses the event's own day, and moves it only when the ledger date is locked; a recorded BAS does not lock it.
  It needs a late or replayed event, or a failure at the end of a period with the BAS recorded before the event arrives. I did not run that through the webhook.
- The gap is general: any entry posted into a lodged period behaves so. It is not caused by this fix, and before it October would have shown -40.
- Action: T-0465 (release condition, status todo) already covers changes to a lodged period, and its next-BAS warning would cure this. Its
  criteria speak of entries posted into the period. Add: on the cash basis the change can come from an ALLOCATION or its reversal, while the
  affected document is dated elsewhere. Use this example as a RED test. No code change is needed in T-0510.

## Minors
1. A reversed receipt for a GST-free sale in a later month makes G3 negative, and the whole BAS is refused (NEGATIVE_LABEL_UNPRESENTABLE, probe 5). It fails
   visibly, and no product path reaches it today. Record it for the card that adds unapplying a receipt or supplier payment.
2. The positive +20 appears in the later BAS without an explanation. A single-supply receipt reversal is marked `error_correction`; do the same for a failed refund.
3. The query repeats the cash document types from `bas.ts`. The test copies it by hand too; assert it against `CASH_SETTLEMENT_SOURCE_TYPES`.
4. The card's table says the single-supply void allocation is positive and "unaffected". True, but the reason is different: see check 3.
5. Rounding across periods is not covered by the property test, which uses exact tenths only.
6. RQ-0266 S2 supports the period of the refund, not of its failure. Finding 1's "sourced as far as reachable" should say "inference".

## The seven checks
1. **Fix.** Right. Run: part payments, several receipts, reversal in the same period and a later one, supplier payment (G10, G11, 1B), refund,
   credit without cash, and a foreign-currency TAXABLE invoice at 1.5 with receipt at 1.6: 150.00, -50.00, then +50.00 when allocated again. The invoice's own base
   amount is used, so the exchange difference stays out of GST. Rounding is symmetric for negatives. Thirds of $1,375: 125.00, -41.67, -41.67 leaves
   41.66 against an exact 41.67: one cent, as for positive shares. W labels: payroll entries have no open items, so they are untouched (from the code).
2. **Sign.** Yes. Migration 0028's CHECK makes every row that is not a reversal positive, and reversals negative on both sides. It has been there since the table was
   created, rows cannot be updated or deleted, and all inserts go through one function. Voids are ordinary positive allocations. A zero base release from rounding is allowed and harmless.
3. **Other paths.** I found none. In product code `reverseAllocation` is called only by the Stripe refund failure, and `reverse` only there and by the single-supply
   receipt reversal; no API route posts a void. On the cash basis a single-supply receipt has no receivable line, so no open item and no void allocation: receipt and mirror
   entry count on their own dates, which is right. Existing cash tests with a reversal in the same and a later period pass.
   Watch point: a cash entry with BOTH an open item and GST-coded lines would count wrongly when voided. None exists today.
4. **Whole effect.** R6 decreases on the cash basis have no open items, so they do not change; T-0456's figures and the lodged-snapshot tests pass. The reconciliation, presentation
   and T-0499 list all read the same labels and follow the fix. Stored snapshots keep the old figures, correctly. Coverage warnings use periods and are not affected.
5. **Failed refund after lodging.** +20 in the period of the failure is an acceptable figure. Not verified: whether the law sees an adjustment in that period, or an error in the
   earlier BAS because the refund was never received. An ATO extract says only that on the cash basis an adjustment is generally made in the period in which
   you make the payment. Both readings allow +20 in the later BAS, but the second only within the debit-error limits (extract: 18 months and $12,500 net
   GST for turnover under $20 million), otherwise a revision. Add this to T-0428 and to the questions for the registered agent.
6. **Release query.** It finds the reversals of cash allocations on the cash basis, and leaves out credits without cash. Not clear enough and can falsely reassure: M1.
7. **Decisions and completeness.** DL-1777 stands. DL-1778 stands on sign safety and paths; its third point needs M1. T-0510 is complete as a release condition once M1 is
   corrected. M2 stays with T-0465, with the addition above.

## Run
- 5 probe tests, completed; findings are their printed results.
- Existing targeted tests: 15 files, 102 passed, including the Stripe failure through the connector.

## Not verified
- GST Act, GSTR 2000/19 and the ATO pages (search extracts only); full verify.sh; the merge with T-0464 and T-0499; M2 through the Stripe webhook.

Sources (search extracts, not read directly, December 2026):
- [ATO, When to make adjustments](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/when-to-make-adjustments)
- [ATO, Types of GST errors](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/correcting-gst-errors/types-of-gst-errors?page=3)
- [Correcting GST Errors Determination 2023](https://legislation.gov.au/F2023L01284/asmade/2023-09-25/text/original/pdf)
