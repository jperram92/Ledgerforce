> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0464 accounting re-review 1 (entered, revised and corrected lodged BASs)

Author provider: Claude (same as the builder, so this does not satisfy the cross-provider gate). Reviewed: 6c8c9bfe against a9c67d43. Date: 2026-12-25 UTC. Company: AU, monthly BAS, accruals unless stated.

## Verdict: FAIL (no blockers, 4 majors)

Both blockers of review 1 are fixed. The figures are right in every probe. What fails is the rule "warn until it is dealt with": four warnings accuse a correct BAS, contradict another record, or never end.

## Findings

| # | Severity | Finding |
|---|---|---|
| R1 | MAJOR | STATEMENT_LABELS_DIFFER accuses a correct BAS. It compares 1A and 1B one by one, and LedgerForce nets a decrease into 1A. July lodged with 1A 1,000.00 and 1B 75.01 has the same net GST as LedgerForce's 924.99 and 0.00, but it warns on both labels. LedgerForce's own stored-claim text tells the preparer to "add $75.01 to 1B", so following it on a BAS that also has sales causes this warning, and only untrue labels clear it. When the lodged BAS really was wrong, the text says "check" and not what to do next (revise it, or correct it on a later BAS). **Fix:** compare 1A less 1B; if the net differs, give the amount, the direction and the next step. |
| R2 | MAJOR | A double claim that was properly corrected on a later BAS can never be recorded as dealt with (minor 5). July and August both claim 75.01; September is lodged with 1A 75.01 to pay it back. July and August keep DECREASE_CLAIMED_TWICE for ever, and September gets STATEMENT_LABELS_DIFFER for ever. The text offers this route and then says to "record the revision or correction here". The only record that clears July and August is a `correction` saying August did not claim it, which is false; I recorded it and both warnings went. **Fix:** let a statement on the later BAS say that it paid back this decrease, by amount, and settle all three warnings from that. |
| R3 | MAJOR | LedgerForce can tell the preparer to claim again a decrease that another BAS's checked record claims. August is stored as claiming it, but its stored claim is doubtful. The preparer follows the advice, claims it in September and records September with the answer checked. October still says "may never have been claimed ... add $75.01 to 1B on this BAS". August shows that text beside "is claimed twice", which is the opposite. Correcting August's record clears everything, but no text says that plainly. **Fix:** drop "may never have been claimed" when another effective record claims the decrease, and leave one message: correct August's record if August did not claim it. |
| R4 | MAJOR | REVISIONS_OUT_OF_ORDER stays after its own remedy. Revisions of 1 December and then 10 September are recorded; the text says to record the 1 December one again. I did, and the same warning stays, because the check looks at every pair in the history. **Fix:** warn only when the effective version is a revision older than another recorded revision. If 10 September is truly the last word, a checked answer needs to settle it. |
| m1 | MINOR | An answer is lost after an unrelated correction. August is checked as "not claimed" for a July decrease, and both doubts end. A later typo correction without the tick brings back "cannot rely on that" on August and September, while the stored-claim warning stays settled. The row for an earlier-period decrease is only stored when checked. Carry the answer forward. |
| m2 | MINOR | Statements without labels keep the old ones. A revision sent without labels shows the labels of the BAS before the revision as "as revised". If the preparer empties every box, the form sends no labels and the old ones stay, although it says to leave a label empty if they do not have it. |
| m3 | MINOR | Only 1A and 1B are compared. G1 999,999 gives no warning. Say so, or compare the G and W labels too. |
| m4 | MINOR | No BAS still to be lodged mentions an open double claim or a label difference. They show only on the lodged BASs concerned. |
| m5 | MINOR | When September's record claims a July decrease, the unrecorded August BAS prepares 0.00 without saying why. CLAIMED_IN_ANOTHER_BAS covers only decreases of the BAS's own period. |
| m6 | MINOR | Migration number 0121 is also used by T-0499 (`0121_tax_basis_change_guard`). Renumber one at merge. |

## The seven checks

1. **Review 1 findings.**
   - B1 fixed: the API test posts the form's 14 labels, G7 and G18 included, and they are stored, returned and audited. That test uses 0.00 for G7 and G18.
   - B2 fixed: August leaves the decrease out and names September, and recording August works.
   - M1 fixed. M2 and M3 fixed, apart from m1. M4 fixed as a record, but its ending is R2. M5 fixed in storage, display and audit, but its check is R1. M6 fixed.
   - Minors 1, 3, 4, 6 and 7 fixed. Minor 2 is R4. Minor 5 is R2. Minor 8 is in the model.
2. **Warnings.** Vanish without being dealt with: only through a false correction (R2). Stay after being dealt with: R2, R4. Accuse a correct BAS: R1, R3. Texts: R1 to R4.
3. **Claimed twice or never without a warning.** Not found. Probes covered claims of unrecorded periods, double claims, both BASs revised out (the next BAS carries it once), revisions out of order, an unconfirmed BAS in between, and claims before a note. On the cash basis a refund decrease of 300.00 was carried once, and warned when claimed twice.
4. **Next BAS and ledger.** The next BAS follows the recorded claims and ignores the entered labels. With 1A 5 and 1B 900 entered, journal entries (2) and lines (9) did not change and the unexplained GST stayed 0.00. The reconciliation's excluded amount follows the claims, as it should.
5. **T-0482, T-0488, T-0510.** Statements take the recording fence. The cash-basis figures agree. The late-BAS texts agree except for R3.
6. **Minor 5.** Not acceptable as documentation only. It is a release condition in the small form of R2: a statement that the later BAS paid it back. The ATO limits need not be built. Removing the route from the text is not enough, because a preparer may lawfully use it.
7. **Acceptance.** A10 and R19a, R19b, R20a, R24 and R25 of A11 can be accepted; DL-1739 to DL-1741 and DL-1783 can be accepted. R23 and DL-1784 need R1 and R4. The minor 5 consequence in A11 and DL-1785 needs R2. T-0464 is not yet complete as a release condition.

## Run

- 32 probe histories, including the review 1 probes. All the figures quoted above come from them.
- Targeted tests: 24 files, 197 passed (AR and tax BAS, API BAS, web reports).
- The branch's model: 200 runs each with seeds 464 and 777, passed.

## Not verified

- Playwright (I did not run it or open the screenshots), full verify.sh, a parallel-recording probe of my own.
- The GST Act and ATO pages. No source was opened in this re-review. That a decrease may be reported at 1B with 1A gross is my inference and matches LedgerForce's own advice. The ATO correction limits stay open questions in RQ-0257.
