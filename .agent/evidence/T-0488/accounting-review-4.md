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

---

# Re-review 1 (91ea292a, 2026-12-24)

Scope: `git diff 1c430f36 91ea292a`. The disclosure at the top of this file applies.

## Verdict: FAIL, on one sentence (W1)

V1 is fixed. The new V2 sentence sets a condition that is false in the very case it was written for, so a careful reader is told, in effect, that nothing needs correcting while GST stays underpaid. Again it is only wording.

## Critical

### W1. The "claimed twice" correction is tied to the wrong BAS
`packages/modules/ar/src/single-supply-bas.ts`, `staleClaimWarnings`, `const both`

| BAS | Lodged | Claimed the 75.01? | Stored as |
|---|---|---|---|
| August | 21 Sep | yes | claiming it |
| September | 21 Oct | yes, again | leaving it out |

September's page and October both say: "If a BAS **lodged since** also claimed RH-1, the GST was claimed twice: correct one of them with the ATO."

The other claim is in August, which was lodged **before** September. No BAS lodged since September claimed it. A reader who checks exactly what the text asks concludes that there was no double claim. GST stays underpaid by 75.01. This is the reviewer's V2 example and the builder's own test history. The test passes because it looks only for "correct one of them with the ATO".

The sentence is true only when the other BAS was lodged later (my probe REV2).

**Which BAS to correct does matter.** Under R10 the decrease belongs to the first BAS lodged while the note was held. The BAS lodged later is the one in error, in both orders. "One of them" could lead someone to correct the right one.

**Fix.** Use "another BAS" and name it, because LedgerForce stores which BAS claims the decrease: "The BAS for 1 Aug 2026 to 31 Aug 2026 is stored as claiming RH-1. If both BASs claimed it, the GST was claimed twice: correct the BAS lodged later with the ATO, and do not claim RH-1 again." Test both lodgement orders.

## Minor

- **W2. Length.** The text is 111 words on the next BAS, 123 on the BAS in between, and 125 on the next BAS with two decreases. The 100-word ceiling is tested only on the claiming BAS's own page (97). See check 3.
- **W3. Two decreases.** "If it did not claim these decreases … add these decreases" does not cover a BAS that claimed only one of them. Say "add any of these that no BAS has claimed".
- **W4. "No BAS lodged since".** This is right for V1. "No other BAS has claimed RH-1" is shorter and holds whatever the order. I suggested "since" myself.
- **W5. A9 overstates the repetition** (check 5).

## Your checks

**1. V1: fixed.** I re-ran the sequence. October, November with October recorded, November with October not recorded, and August's own page all carry both conditions. Someone who follows October's advice and then reads November's is told not to add it again.

Texts that tell someone to claim, or that LedgerForce will claim:

| Text | Where shown | Both conditions? |
|---|---|---|
| Stored claim, own page: "add … on your next BAS" | page, API | yes |
| Stored claim, next or later BAS: "add … on this BAS" | page, API | yes |
| Stored claim, BAS in between: "add … on a BAS lodged after it" | page, API | yes |
| `ADJUSTMENT_NOTES_NOT_HELD`: "claim them in the first BAS you lodge while you hold the note" (`single-supply-bas.ts:1241`) | page, API | **no** |
| Confirmation form: "it is then carried into the first BAS lodged while its note is held" | page | not an instruction: LedgerForce does it |
| `ATO_CORRECTION`: "LedgerForce carries an unclaimed decrease into the next BAS you lodge" | page, API | not an instruction |

- So the builder's statement is not quite right: the fourth text is a separate instruction to claim. It is older than T-0488. It goes on to say that LedgerForce carries the decrease in, so I rate it minor. Adding "LedgerForce adds them; do not add them by hand" would close it.
- The recording form tells no one to claim: confirmed. I found no export with such a text.
- Never claiming: the only quiet path is the known one. Once a BAS lodged after the late record is recorded, later BASs stop warning (A8), and August's page keeps the warning.

**2. V2: not fixed.** See W1.

**3. V3 and length.** The BAS and the decrease are now named, and the text is unambiguous for one decrease. The length is acceptable for merging, but it does push the action to the end, after 61 to 79 words of explanation. I would put the action straight after the first sentence and the reasons last, or in a separate paragraph. Raise the tested ceiling to the real maximum and test all three forms.

**4. V4: fixed.** The minimum is one BAS in between per 20 histories. The earlier runs (1 to 3 per 400) would now fail against a minimum of 20. My seed 7717, 120 histories: 20 reached, minimum 6, all checks passed.

**5. ADR-0140 A9: accept after two corrections.**
- Replace the V2 text and its explanation as in W1.
- "The warning shows again on each later BAS not yet lodged" is too broad. It stops once a BAS lodged on a later day than the late record is itself recorded with a snapshot. It repeats when that BAS was lodged on the same day as the late record, or is not recorded yet.

**Release condition.** Complete once W1 is fixed and the card's `verify.sh`, cross-provider review and finish steps are done. The repetition does not need to hold T-0488 open: the text makes it safe, and T-0464 is itself a release condition.

## What I ran

- 6 probe histories, judged by reading. `bas-lodged*` and `bas-stored*` database tests: 8 files, 50 tests passed. Model test with seed 7717: 8 passed.
- `Docs/accounting`, `packages/db` and `apps` are unchanged in this diff.
- Kept: `rr488b-probe.db.test.ts.txt`, `rr488b-probe.log`, `rr488b-model.txt`.
- Not verified: the same items as in the first review. I read the builder's Playwright and mutation evidence but did not repeat it.

---

# Re-review 2 (ac3ecdea, 2026-12-24)

Scope: `git diff 91ea292a ac3ecdea`. The disclosure at the top of this file applies. I produced the texts myself (`rr488c-probe.log`).

## Verdict: FAIL, on one naming problem (X1)

W1 is fixed in every order. X1 is new to this review but not to the code: "RH-1" is the **contract's** reference, not the decrease's. When a contract has two decreases, the literal instruction leads to GST never being claimed. In review 1 (V3) I asked for the decrease to be named, and I missed this in re-review 1.

Everything else I found is minor. The full replacement texts are below so that this can be the last round.

## Critical

### X1. The text names the contract, and a contract can have two decreases
`packages/modules/ar/src/single-supply-bas.ts`, `staleClaimWarnings`, `named()`: `ms[0].reference` is `contract.reference`

| One contract, RH-1 | GST | Note | Claimed |
|---|---|---|---|
| Price reduction 10 Jul | 75.01 | 12 Jul | in July's BAS, correctly |
| Price reduction 20 Jul | 75.01 | 25 Aug | stored on August, never claimed as lodged |

July and August are recorded late in one batch. September's page says: "If neither it nor any other BAS has claimed RH-1, add RH-1 to 1B on this BAS."

July's BAS **did** claim an RH-1 decrease. A reader who checks exactly what is asked finds it and adds nothing. The second 75.01 is never claimed, and GST is overpaid. Only the reasons at the end give the date that tells the two apart. I produced this history (probe "ONE").

The "claimed twice" text has the same weakness: with two decreases from one contract it can read "is stored as claiming RH-1 and RH-1".

**Fix.** Identify the decrease by reference **and date** in the action, then call it "this decrease".

## Minor

- **X2.** "Add RH-1 to 1B" does not say how much. A tired owner could add the net amount or the contract amount. State the GST: "add $75.01 to 1B".
- **X3. Same lodgement day.** If both BASs were lodged on one day, "the BAS lodged later" points to neither. Name the BAS to correct. LedgerForce knows both days; on a tie it is the BAS for the later period, which is the order R10 already uses.
- **X4. BAS in between.** "On a BAS lodged after it" is also true of this BAS, and of another BAS in between, because both will be lodged after the claiming one. Say "on a BAS for a later period than October 2026".
- **X5. Reasons.** All records made after the lodgement day are listed as causes, including ones that have nothing to do with the decrease. My probe listed three, of which one mattered. List only the BAS of the decrease's own period (credit form) or the BAS stored as claiming it (debit form).
- **X6. Word ceiling.** With three causes and ranges that are not whole months the text is 128 words, so "every form stays within 105 words" is not true. X5 removes most of this.
- **X7.** "Stored as claiming RH-1; on its lodgement day it would not have been" and "it would have claimed it" are hard to follow.
- **X8.** The heading "Stored claim resting on a later record" means little to an owner. Suggest "Check a BAS that was recorded late".
- **X9.** SS-PLAT-504 in `Docs/specs/success-scenarios.md` still quotes the superseded sentences next to the new one.

## Replacement texts

Values in `<>` vary. On the claiming BAS's own page, "the BAS for <August 2026>" becomes "this BAS".

**Never claimed, one decrease**

> GST of <$75.01> may never have been claimed (GST overpaid, a credit error). It is for the <RH-1> decrease of <20 Jul 2026>. Check the BAS for <August 2026> as lodged. If neither that BAS nor any other has claimed this decrease, add <$75.01> to 1B on <this BAS> and keep a note. Claim it once only. Why: the BAS for <August 2026> was lodged on <21 Sep 2026> and recorded on <2 Nov 2026>. It is stored as claiming this decrease, but LedgerForce would not have claimed it on the lodgement day, because the BAS for <July 2026> was not recorded until <2 Nov 2026>.

- Own page: "on your next BAS" instead of "on this BAS".
- BAS in between: insert "It is not claimed in this BAS either way." before "Check", and use "on a BAS for a later period than <October 2026>".
- If the cause was a confirmation: "was not confirmed until".

**Never claimed, several decreases**

> GST of <$150.02> in total may never have been claimed (GST overpaid, a credit error). It is for <2> decreases: <RH-1 of 20 Jul 2026, $75.01>; <RH-2 of 22 Jul 2026, $75.01>. Check the BAS for <August 2026> as lodged. For each decrease that neither that BAS nor any other has claimed, add its GST to 1B on <this BAS> and keep a note. Claim each once only. Why: (as above, with "these decreases" and "them")

**Claimed twice, one decrease**

> GST of <$75.01> may be claimed twice (GST underpaid, a debit error). It is for the <RH-1> decrease of <20 Jul 2026>. Check the BAS for <September 2026> as lodged. The BAS for <August 2026> is stored as claiming this decrease. If both BASs claimed it, correct the BAS for <September 2026> with the ATO: <it was lodged later>. If only one claimed it, nothing needs correcting. If either claimed it, do not claim it again. Why: LedgerForce would have claimed this decrease in the BAS for <September 2026> on its lodgement day, <21 Oct 2026>. It was left out when that BAS was recorded on <2 Nov 2026>, because the BAS for <August 2026> was already recorded as claiming it.

- "correct …" names whichever BAS was lodged later. On a tie, name the BAS for the later period and write "both were lodged that day, and it is for the later period".

**Claimed twice, several decreases:** list them as above, one sentence per BAS stored as claiming them, then "For each decrease that both BASs claimed, correct the BAS lodged later".

These replace the word "only" problem (check 3) as well. Set the word ceiling from the real longest form.

## Your checks

**1. W1: fixed.** The BAS stored as claiming the decrease is named, and "lodged later" picks the right BAS, in all of these:

| Lodged first | Lodged later | Claim stored on | To correct |
|---|---|---|---|
| August, 21 Sep | September, 21 Oct | August | September |
| August, 21 Sep | September, 21 Oct | September | September |
| September, 21 Oct | August, 30 Oct | August | August |
| both on 21 Oct | | August | text points to neither (X3); it should be September |

The same-day case is awkward rather than wrong: the reader still learns of the double claim, and correcting either BAS repays the right amount.

**2. The new condition.** Right for a contract with one decrease, in all three forms and for decreases on different contracts. I found no reading that claims twice: October, November with October recorded or not, and August's own page all stay safe. It can lead to never claiming when a contract has two decreases (X1).

**3. The builder's two limits: awkward, not wrong.**
- "Was recorded only on 21 Oct 2026" for a BAS recorded on its lodgement day is a true date with a misleading "only". The replacement above avoids it.
- Only one BAS claimed it: the text gives no instruction, which is correct, but the reader is left to work that out. Add "If only one claimed it, nothing needs correcting."

**4. Ceiling and `ADJUSTMENT_NOTES_NOT_HELD`.** The tested forms are 87 to 101 words, but see X6. The action now comes first, which matters more than the count. `ADJUSTMENT_NOTES_NOT_HELD` is accurate and closes my point. On a BAS already lodged it still says "Issue the notes before you lodge", which is older than T-0488 and harmless.

**5. ADR-0140 A9.** The rule, the "lodged later" reasoning and the repetition paragraph are correct. Accept it after the quoted texts are replaced as above and the 105-word sentence is corrected.

**Release condition.** T-0488 is complete apart from X1, `verify.sh`, the cross-provider review and the finish step. X2 to X9 need not hold a release, but most are in the same sentences and are best done together.

## What I ran

- 8 probe histories, judged by reading. `bas-stored*`, `bas-lodged*` and `adjustment-notes-review` database tests: 10 files, 63 tests passed.
- I did not repeat the model test, because this diff changes only texts and the query that names the claiming BAS.
- `Docs/accounting`, `packages/db` and `apps` are unchanged in this diff.
- Kept: `rr488c-probe.db.test.ts.txt`, `rr488c-probe.log`.
- Not verified: the same items as in the first review. My replacement texts have been read against these histories but not run.

# Re-review 3 (4803a315, 2026-12-24)

Scope: `git diff ac3ecdea 4803a315`. The disclosure at the top of this file applies. I produced the texts myself (`rr488d-probe*.log`).

## Verdict: FAIL, on one narrow case (Y1)

The X1 example is fixed, and so is everything else from re-review 2. Y1 is your own question 1: same contract reference, same day, same GST. It is rare, but the text then has the X1 fault. The fix is one naming rule, given below. A test of it is enough; I do not need another round on the wording.

My re-review 2 replacement text named a decrease by reference and date only, so this gap was in my text too.

## Critical

### Y1. Reference, date and GST can all be equal
`packages/modules/ar/src/single-supply-bas.ts`, `staleClaimWarnings`, `sameDay` and `nameOf`

| Contract RH-1, both 20 Jul | GST | Note | Claimed |
|---|---|---|---|
| Decrease 1 | 75.01 | 21 Jul | in July's BAS, correctly |
| Decrease 2 | 75.01 | 25 Aug | stored on August, never claimed as lodged |

September's page says: "It is for the RH-1 decrease of 20 Jul 2026 with GST of $75.01 ... If neither that BAS nor any other has claimed this decrease, add $75.01". The reader finds exactly that decrease in July's BAS and adds nothing. The second 75.01 is never claimed. Nothing in the text says there are two.

The same happens across contracts. A reference is not unique: a second contract "RH-1" is accepted (no unique constraint, and I created one). `sameDay` counts per contract id, so two such decreases on one day do not even get their GST added. For this text I set the second contract's reference in the test database.

If both equal decreases are listed together, there is no harm: the GST is added for each, and the total is right.

**Fix.** Count per reference and date instead of per contract id. When there is more than one, use the adjustment note number, which is unique per company and printed on the note:

> It is for the RH-1 decrease of 20 Jul 2026 (adjustment note <number>).

Keep "with GST of $X" only as the fallback when there is no note. DL-1747 rejected the number because a decrease may have no note yet. In this warning a decrease over $75.00 was claimed, or would have been claimed, and that needs a note held; every decrease in my probes had one.

Tests: the table above, and the same with two contracts sharing a reference.

## Your checks

1. **X1.** Right for 10 Jul and 20 Jul, and for one day with different GST. Date and GST both equal: Y1.
2. **"(this BAS)": accept.** It is clearer than "this BAS" alone. It appears only when the page's own BAS is the one to correct, in both lodgement orders and on a tie.
3. **Amount for several decreases: right.** The total is stated as the total, and each decrease has its own GST next to it. The instruction works per decrease, so a mix of claimed and unclaimed gives the right sum.
4. **BAS in between: right month in every order I tried.** July late and claimed on September: "later than September", also when October was already lodged. Claimed on October: August and September both say "later than October".
5. **One cause and the ceiling: accept one cause; do not cut anything.** But 125 is not the longest form:

   | Form | Words |
   |---|---|
   | Claimed twice, tie, seen from the next BAS | 129 |
   | Never claimed, two decreases of two months | 134 |
   | Never claimed, three decreases, BAS in between | 144 |
   | Claimed twice, two decreases | 158 to 166 |

   Set 130 for one decrease and no ceiling for lists. The action comes early, so the length does no harm.
6. **ADR-0140 A9.** The accounting rules are right: accept them. Before merge, change the naming paragraph for Y1, and correct "The forms run to 125 words" and "every form is tested against that ceiling". SS-PLAT-504 says "125 words at most on every form" and needs the same correction.

## Optional wording

- **Claimed twice, several:** "Do not claim any of them again" could stop a reader from claiming one that neither BAS claimed. "Again" makes it defensible. Better: "If either BAS claimed a decrease, do not claim it again."
- Same day in a list: "with GST of $75.01, $75.01" gives the GST twice. The Y1 fix removes it.
- BAS in between, several: "It is not claimed" should be "They are not claimed".
- Two claiming BASs: "the BAS for August 2026 and the BAS for September 2026 **was** already recorded" should be "were".
- Two causes on the same day repeat the date. Harmless.

## What I ran

- 18 probe tests, judged by reading.
- `bas-stored*`, `bas-lodged*` and `adjustment-notes-review` database tests: 11 files, 70 tests passed. Vitest also printed a timeout while stopping one worker after the tests had passed.
- `Docs/accounting` and `packages/db` are unchanged in this diff. In `apps` only the warning heading changed.
- I could not produce a stored-claim warning caused by a decrease or a note recorded late. LedgerForce carried those to the next BAS instead, so "was not recorded until" for a decrease is read, not run. The "confirmed" cause was also not run.
- Kept: `rr488d-probe*.db.test.ts.txt`, `rr488d-probe*.log`, `rr488d-tests.log`.
- Not verified: the same items as in the first review (GST Act text, web and Playwright tests, `verify.sh`, cash basis, `ato_adjustment`, decreases other than variations).
