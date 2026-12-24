# Accounting review: T-0488

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

- Scope: `git diff 7c45723a 1c430f36`, reviewed 2026-12-23/24. Builder: claude. Reviewer: a separate Claude agent, so the cross-provider gate stays pending.
- Fixture: a decrease of net 750.10, GST 75.01. Paths are relative to `/home/user/Ledgerforce` at 1c430f36.

## Verdict: FAIL, on the wording of one warning (V1)

The figures, the U1 fix and the speed check are sound. V1 fails under your second rule: a warning tells the user to do something wrong. **The faulty sentence is the one I suggested in re-review 5 (U3).** I did not think through what happens after someone follows it. The fix is a wording change.

## Critical

### V1. Following the new advice twice claims the GST twice
`packages/modules/ar/src/single-supply-bas.ts`, `staleClaimWarnings`: the texts ending "add it to 1B on this BAS when you lodge it", "claim it in your next BAS" and "claim it in a BAS after it"

July, August and September were lodged in time but not recorded. August as lodged did not claim the 75.01.

| Step | Warning |
|---|---|
| 21 Nov: the preparer records July, August and September, then prepares October | "If it did not claim it, add it to 1B on this BAS when you lodge it" |
| They add 75.01 by hand, lodge October on 21 Nov and record it that day | |
| 5 Dec: November is prepared | **The same instruction again** |

August still did not claim it, so the condition is still true. Doing as told claims 75.01 a second time: GST underpaid, a debit error. Catching up on records on the day the next BAS is lodged is ordinary use.

- It also happens when October is lodged the next day but not yet recorded. Once October is recorded, November is quiet in that case.
- August's own page says "claim it in your next BAS" for good, including after October has claimed it.
- LedgerForce stores October at 0.00, so nothing else warns.

**Fix the text wherever the user is told to claim.** Suggested: "If the August BAS did not claim it, and no BAS lodged since has claimed it, add it to 1B on this BAS and keep a note. Claim it once only."

Optional: end the warning after a BAS lodged on the *same* day as the late record, if it was recorded after it. Keep the text fix even then, because an unrecorded October cannot be seen.

## Major

### V2. The "claimed twice" warning leaves out the correction
Same function, texts ending "do not claim it again".

July is recorded on time. August claims 75.01 and is not recorded. September claims it again. August, then September, are recorded late, so September is stored without the claim. If September as lodged did claim it, the GST has **already** been claimed in both BASs. The warning says only not to claim it again, so a reader may think nothing more is needed.

Suggested: "If it did claim it, the GST was claimed in both BASs: correct one of them with the ATO, and do not claim it again." The old text had the same gap and I did not raise it in re-review 5. I would fix it together with V1.

## Minor

- **V3.** "If it did not claim it, claim it in your next BAS" uses "it" for both the BAS and the decrease. Name the BAS and the decrease.
- **V4.** The model rarely reaches the new case: 2 to 4 BASs in between per 250 histories. The fixed history covers it; raising the weight of gap orders would help.

## Your checks

**1. U1: fixed.**

| Variant | BAS in between | Later BAS |
|---|---|---|
| July and September recorded in one batch | August 0.00, "not claimed in this BAS either way" | October warns |
| Two gaps (July and October lodged) | August and September both warn | November warns |
| Quarterly setting, July and October lodged as months | August to September warns | November to December warns |
| September confirmed late as claiming it | quiet, correct | quiet, correct |
| September confirmed late as not claiming it | August carries 75.01 and warns about unrecorded later days | October carries it and warns |

- The text on the BAS in between is right. The text on the later BAS needs V1.
- Year end: not run. The test company has no fiscal period before July 2026, and a BAS cannot be recorded with a future lodgement day. The code compares dates only and has no year-end rule.

**2. Speed check: safe.**
- By reading, its condition covers everything the replay can claim: own decreases with a note held, and decreases carried from a period recorded by then.
- By test, I changed a copy so that it always replays and reports any difference the check would have skipped. Seeds 5501, 9311 (with snapshot-less and confirmed lodgements) and 4242, 250 histories each: 1,600 skipped replays, **none** would have found a difference.
- To show that the comparison works, I broke each half of the check in turn. Both faults were reported.

**3. Model check (B): correct as now stated.** Seed 5501 gave 4 violations last time and gives none now. Seeds 9311 and 4242 also give none. In the seed 9311 copy the in-order check (C) failed because my change records lodgements without snapshots, which are meant to warn; I do not count it.

**4. Texts.**
- The amount is right: it is the GST of the decreases listed, for the BAS named in the warning. It is not GST on the BAS shown. The opening could be misread that way on a BAS in between, but the next sentences make it clear.
- "Add it to 1B" is the right label, but needs V1.
- The recording form (U2) is accurate and clear.
- The warning is shorter and starts with the consequence.

**5. ADR-0140 A9: accept after corrections.**
- "Warning text": replace the three claim instructions as in V1, and the reverse ones as in V2.
- State that the next-BAS warning can repeat after a BAS that already made the claim, because LedgerForce cannot store a claim added by hand until T-0464.
- The U1 rule, the replay rule and the model paragraph are correct.

**6. Release condition: not complete yet.** V1 and V2 are open, as are the card's own steps 3 to 5 (`verify.sh`, reviews, finish). The recording-form row can be closed. T-0464 stays open and should let the preparer settle this warning.

## What I ran

- 10 probe histories, judged by reading the printed figures and warnings.
- `bas-lodged*`, `bas-stored*` and tax `bas-lodgement` database tests, including the timing test: 8 files, 51 tests passed. API BAS tests: 12 passed.
- `Docs/accounting` and `packages/db` are unchanged in this diff.
- Kept in `/tmp/claude-0/s/154804194945/scratchpad/`: `rr488a-probe.db.test.ts.txt`, `rr488a-model.db.test.ts.txt`, `rr488a-precheck-compare.patch` and the logs `rr488a-*.log`.

## Not verified

- GST Act text. Tax rules rest on ATO search extracts from earlier reviews; no new sources.
- Web pages: source read only. No Playwright, web unit tests or full `verify.sh`.
- Cash basis, `ato_adjustment`, and decreases other than variations.
- I read the builder's timing figures and did not measure separately.
