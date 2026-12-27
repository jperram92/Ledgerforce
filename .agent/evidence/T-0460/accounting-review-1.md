> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0460 accounting review 1 (earlier decreases still waiting for an adjustment note)

Author provider: Claude (same as the builder, so this does not satisfy the cross-provider gate). Reviewed: b8210b93 against eaa81e1d. Date: 2026-12-27 UTC. Company: AU, monthly BAS, AUD.

## Verdict: FAIL (0 blockers, 1 major, 5 minors)

The list itself is right: every probe listed the decreases it should and no others, and the labels do not change. The failure is one untrue sentence on the page. It is a text fix.

## Findings

| # | Severity | Finding |
|---|---|---|
| M1 | MAJOR | For a decrease in a period with no lodgement record, the list promises something LedgerForce does not do. The text says "Each is claimed in the first BAS lodged while its note is held: LedgerForce carries it in then." Probe: a decrease of 20 October (GST 75.01), October not recorded. After its note was issued on 1 December, the row left the November list and November and December both prepared 1A 0.00 with nothing carried in. It was carried into November (1A -75.01) only after October was recorded. The warning on the same page says the opposite: "nothing carries it forward". The warning stays, so the decrease is not silent, but a preparer who follows the list alone overpays GST. **Fix:** keep the sentence for decreases of recorded periods. For the others say, for example: "No lodgement is recorded for this period. Get the note, and record that BAS if it was lodged; until then LedgerForce does not carry this decrease in." Test the sequence: note issued, not carried, period recorded, carried. |
| m1 | MINOR | A lodged BAS can call a decrease "waiting" when another BAS's record now says it was claimed. October was recorded without its figures, November was lodged, and then the preparer confirmed that October claimed it. November still lists it and still says it will be carried in; December does not list it. Keep the list as at lodgement, but head it "when this BAS was lodged" and show on the row where it is now claimed. T-0464 will make this common. |
| m2 | MINOR | When the page has both a warning and the list, the sentence above the labels points only to the warnings. In the builder's own screenshot, OCT-1 is only in the list, and the sentence does not mention it. Mention both. |
| m3 | MINOR | Two decreases on contracts with the same reference and the same date give two identical rows (T-0488 named such pairs by note number, and here there is no note). Only the link tells them apart. Add the customer. |
| m4 | MINOR | "Dated after 5 Dec 2026: it counts once that day is reached" does not say which day. Name the note's day. The cash notice shows the internal number "RQ-0262" to the user; leave it out. |
| m5 | MINOR | The builder's tests do not cover a final invoice below the contract price. My probe shows it works (check 1). Add it, with the case where no GST was reported before. |

## The eight checks

1. **Right decreases listed?** Yes.
   - $75 limit: 75.01 is listed and 75.00 is not (builder's test, passed).
   - Several on one contract: a decrease, an increase and another decrease gave two rows, 100.00 and 200.00. A later cancellation leaves the earlier decrease waiting for its own note.
   - A cancellation with a separate refund gave 700.00 and 300.00, which add up to the 1,000.00 of GST; nothing is counted twice.
   - Final invoice below the price: 100.00 listed when GST had been reported, nothing when it had not.
   - Reversal: I found no product path that reverses a posted decrease; only contract receipts can be reversed.
   - Note issued but not held for this BAS: listed, with its number and date. Note held: not listed.
   - Claimed in another BAS: not listed.
   - Credit notes outside the contract are not listed. I agree: the credit note is itself the adjustment note, so nothing waits.
   - Foreign currency: not probed. I found no currency on the contract in the code I read; amounts are handled as AUD.
2. **Recorded and unrecorded periods.** Both are listed with the right period. A lodged BAS keeps the list it had when recorded; a later note or a later-posted decrease does not change it. See M1 and m1.
3. **Cash basis and `ato_adjustment`.** Right. On cash the refund is listed with the notice; a contract change posts no decrease and is not listed. The notice is honest: it calls the rule a conservative reading and not confirmed. Under `ato_adjustment` a change and a cancellation both say 1B, which matches how they are posted.
4. **Named twice?** Keep both. They ask for two different things: record that BAS, and get the note. Leaving the row out would hide that the note is missing, because the warning does not say so. But the list must then say only its own part, and say it truly (M1).
5. **The total.** Not misleading. It stands in the sentence "no adjustment note held for this BAS (GST 200.00). They are not in the labels above", away from the labels and without a total row.
6. **No time limit warning.** Acceptable for release, with the question open for the registered agent as the release-condition row now says. A warning at four years could make someone give up a valid claim. My own search also found no source that settles it: ATO extracts tie the four-year limit to GST credits and say a decreasing adjustment needs the note first ([time limits on GST credits](https://ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/claiming-gst-credits/time-limits-on-gst-credits-and-refunds), [adjustment notes](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/adjustment-notes)). Do not tell users that there is no limit; the product does not.
7. **T-0464 merge.** See the list below.
8. **Acceptance.** DL-1792 and RQ-0267 Findings 1 and 2 can be accepted. DL-1791 and RQ-0267 Findings 3 and 4 can be accepted once they say that a decrease of an unrecorded period is not carried in until that period is recorded. T-0460 is complete as a release condition after M1 is fixed.

## What to check when T-0464 merges

Git reports conflicts in `BasPreparationPage.tsx`, `client.ts` and the decision log against T-0464's current head (f384be32, still in progress). `single-supply-bas.ts` merges without a conflict, so the points below will not show up as conflicts.

1. `waitingForNotesOf` must read lodgements from the effective view. It reads `app.bas_lodgement` directly for the uncovered days, and `recordedAtOf` changes in T-0464.
2. An entered BAS that claims an earlier decrease with no note: that BAS must not also list it as waiting. The list reads only what was recorded before the lodgement, so it will miss the BAS's own statement.
3. An earlier BAS later entered or revised as claiming the decrease: not listed on a BAS still to be lodged; on a lodged BAS, m1 applies.
4. An earlier BAS revised to leave a decrease out, with no note held: it must come back to the list. With a note held: carried in, not listed.
5. A decrease of an unrecorded period that another BAS claims: not listed, and CLAIMED_IN_ANOTHER_BAS shows once.
6. A decrease claimed twice, or paid back on a later BAS: not listed.
7. A corrected lodgement day changes the "lodged" day on the row and whether the note was held.
8. A decrease "checked, not claimed" on a later BAS is listed once, under its own period.

## Run

- 9 probe histories against a real PostgreSQL (two more attempts at the final-invoice case failed in my own set-up before the third worked).
- Targeted tests: 19 files, 133 passed (AR BAS, API BAS including the browser test, web reports).
- I looked at two of the builder's screenshots.

## Not verified

- The faked-API Playwright spec, full verify.sh.
- GST Act and ATO pages in full; the ATO text here and in RQ-0267 is search extracts only.
- The merge with T-0464 itself; the list above comes from reading the code.
