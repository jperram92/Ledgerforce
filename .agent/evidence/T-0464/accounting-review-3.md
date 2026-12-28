> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0464 accounting re-review 3 (entered, revised and corrected lodged BASs)

- Reviewer: Claude (same provider as the builder; not the cross-provider review). 2026-12-27.
- Reviewed: `origin/feat/T-0464-entered-bas`, 5283f3de, since 6c8c9bfe, without what came from aa45fc8f.
- Assumptions: Australian company, monthly BAS, accruals unless stated.

## Verdict: FAIL (0 blockers, 3 majors, 6 minors)

R1, R2 and R3 are closed, and the advice followed literally puts every amount on a BAS once. What
fails is silence after a wrong declaration (S1), after a typo correction (S2), and one false alarm (S3).

## Findings

| # | Severity | Finding | Proposed action |
|---|---|---|---|
| S1 | MAJOR | **A correction that corrects nothing, or corrects twice, is accepted and hides the over-payment.** All four histories end with no warning about it on any BAS: (a) July alone claims 75.01 and August "pays back" July's claim, with or without labels; (b) July and August both claim, and September and October each pay it back; (c) September pays back both claims in one record; (d) September pays back, then August is also revised to take the claim out. In each, GST is over-paid by 75.01: the decrease is in effect never claimed. The code only asks whether claims less paybacks are two or more, never whether they fall below one. The form invites (a), because it lists every decrease the earlier BAS claimed, not only double claims. (e) Also silent: August records a label correction of −500.00 for July, for which no labels were ever entered. By contrast, a label correction made twice does warn (−20.00 for a 10.00 difference). | Warn on the BASs concerned when a decrease has a payback and claims less paybacks are below one: GST over-paid by that amount, and which record to correct or how to claim it back. Warn also when a label correction names a BAS with no entered 1A and 1B. Do not refuse either: it may be what was lodged. Offer only open double claims in the form, or say so. |
| S2 | MAJOR | **An unrelated typo correction silences REVISIONS_OUT_OF_ORDER (R4, now the other way).** A revision of 1 December, then one of 10 September: the warning shows. A `correction` with the same claims and the reason "typo" follows: the warning is gone, nobody answered it, and LedgerForce still uses the September claims for the next BAS. The check runs only when the latest version is itself a revision, although a correction keeps the revision day. | Judge the latest version by its kept revision day, and keep `latest_confirmed` through a correction. Test revision, revision, correction. |
| S3 | MAJOR | **An empty 1A or 1B is counted as nil, and the text states a wrong payment as fact.** The form says "Leave a label empty if you do not have it". July with only 1A 1,000.00 entered (1B not known, LedgerForce net 924.99): "this BAS over-paid GST by $75.01", with advice to report 75.01 less GST. With only 1B entered: "under-paid GST by $1000.00". The text never says that a label is missing. Followed literally, the advice would move GST that was never wrong. | Compare only when both 1A and 1B are entered. With one missing, say which, and ask for it or for 0. |
| m1 | MINOR | **Re-review 2's m1 is closed in the module, not in the form.** The form always sends `checked`, and starts it empty. A typo correction with an empty list, as the form sends it, brought back "cannot rely on that" on August and September. | Prefill the earlier answers for a correction, or leave `checked` out when nothing was changed. Test through the form. |
| m2 | MINOR | A decrease claimed twice: the waiting list on August names October (recorded first), the warnings name September (lodged first). A11 R19b says every reader takes the first lodged. | Order the waiting list's claimer by lodgement day. |
| m3 | MINOR | Negative amounts read "$-75.01" and "$-20.00". | Write "-$75.01", or "20.00 less". |
| m4 | MINOR | A label difference shows only on its own BAS, although its remedy belongs to a later one. See check 3. | One line on the next BAS, or in the release notes. |
| m5 | MINOR | The T-0465 items are stored but not yet safe to use. See check 2. | Merge conditions for T-0465. |
| m6 | MINOR | DL-1807 still says migration 0121; it is 0122. | A note with the renumbering. |

## The six checks

1. **R1 to R4, m1 to m6.**
   - R1, R2 and R3 closed. R4: its own remedy now ends the warning, but S2 is new. Old m1: the form
     (above). m2 to m6 closed; m4 as in check 3.
   - I played 16 histories, July to October, reading the amount from the warning and following it on
     the next BAS: GST 10.00 too much, 10.00 too little, a decrease claimed twice, a decrease never
     claimed; with and without sales in September; accruals (GST 75.01) and cash (a paid refund, GST
     300.00). A BAS with nothing but the credit, so a refund BAS, is among them. **All 16 lodged totals
     equal the true total to the cent.** No amount advice was left at the end; a later period without
     a record and the attribution note remain where they are true.
2. **The correction table.**
   - Wrong sign: the label warning stays, with double the amount. Declared twice in one record: refused
     for the same item, accepted for two sources (S1 c). On two later BASs: labels warn, double claims
     do not (S1 b).
   - Earlier BAS confirmed again afterwards: July recorded without figures, August claims, September
     pays back August. Confirming July as claiming is refused, with the advice to enter a statement;
     entered so, the result is right. Until then September's payback stands with one claim, and nothing
     on September says so (S1).
   - T-0465: the storage is sound (immutable, only with its statement, tenant-bound by the builder's
     tests). Three points to settle there, from reading: the items have no amount, so 1A less 1B would
     not count them and would warn; the form sends only label and double-claim rows, so any new
     statement would drop them; and a row can belong only to a statement, not to the record made at
     lodgement.
3. **DL-1808 on the label difference.** Acceptable for the first release, but not because the pages
   would be slow. It is acceptable because the preparer sees the difference when entering the labels,
   and it stays there until corrected. The next BAS says nothing, while a double claim is told
   forward; hence m4.
4. **The eight merge checks.** Each has its own test, and all eight pass. The mutations on file turn
   checks 1, 4, 5, 7 and 8 red; none is on file for 2, 3 and 6. List, warnings and labels agree in my
   histories, apart from m2.
5. **1A less 1B.** False alarm: S3. False silence: S1 (a) and (e). An equal error in both 1A and 1B is
   not seen; the GST is then right, so that is correct. The text says G and W are not compared.
6. **Acceptance.**
   - DL-1784 and DL-1785: accept, as superseded in part by DL-1807 and DL-1808.
   - "DL-1787's part": this branch has no DL-1787; that number is T-0499's. DL-1783 is the T-0464
     decision not in your list, and I accepted it in re-review 2. Tell me if you meant another.
   - DL-1807 and A13 R26: after S1. A13 R23a: after S3.
   - DL-1808: R27, R28 (module) and R29 can be accepted; R24a after S2.
   - A13 as a whole: not yet. T-0464 is not complete as a release condition until S1 to S3 are closed.

## Run

- My probes: 10 test cases on corrections, labels, revisions and confirmations; the 16 histories; two
  more on the waiting list and the form's request. Kept in
  `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/`: `zz-r3a.db.test.ts`,
  `zz-r3b.db.test.ts`, `r3a.log`, `r3b.log`, `r3b-cash.log`.
- Targeted tests (AR and tax BAS, API tax, web reports, the model and the advice property at their
  default runs): 34 files, 257 tests passed.

## Not verified

- The form in a browser: the empty `checked` list was read in the code and sent to the module.
- The long model seeds, Playwright and full verify.sh. The mutations were read, not run again.
- GST Act and ATO pages: not opened. The limits for correcting on a later BAS stay open (RQ-0257).
