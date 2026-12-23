# Accounting re-review 5: T-0457

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

- Scope: `git diff bdf700fc e252ed2f`, reviewed 2026-12-23/24. Builder: claude. Reviewer: a separate Claude agent, so the cross-provider gate stays pending.
- Fixture: a decrease of net 750.10, GST 75.01. Paths are relative to `/home/user/Ledgerforce` at e252ed2f.

## Verdict: PASS for merging as pre-release code

T1, T2 and t1 to t3 are fixed. I found no case where LedgerForce prepares a wrong BAS figure without having warned about it, when its records can show the problem. U1 and U2 should be fixed, but neither makes a figure wrong. Two judgements behind the PASS are stated openly in U1 and check 2, because a stricter reading could go the other way.

## Major (does not block merging)

### U1. The model's check (B) is not true, and an earlier BAS prepared late gives no warning
`packages/modules/ar/src/single-supply-bas.ts`, `staleClaimWarnings` (`l.period_to < from`); `bas-history.model.prop.db.test.ts`, check (B)

| Step | LedgerForce shows | Warnings |
|---|---|---|
| July (decrease, no note) lodged 21 Aug; note 25 Aug; September lodged 21 Oct. None recorded | September 1B 0.00 | |
| 2 Nov: July, then September, recorded | September stored as claiming 75.01 | On September's page |
| August prepared late | 1B 0.00 | **none** |
| October prepared, before or after August is lodged | 1B 0.00 | Warns about September |

**Why this is not a FAIL.** September was the first BAS lodged while the note was held, so under ADR-0140 R10 the decrease belongs to September. A missed claim in September is corrected in a BAS for a later period, not in August's. So August's 0.00 is right, and October, where the correction belongs, warns. This rests on the ATO extracts and R10, not on the Act text (T-0428).

**Why it matters.** The model says August should have the decrease, so its check (B) fails on this history. It passes today only because these histories are rarely generated. When I added period orders with a gap (July then September, or July then October), seed 5501 gave 4 violations in 250 histories, all of this kind.

**Fix.** Simplest: also show the warning on an unlodged BAS whose period is before the claiming BAS but after the decrease's own period. Otherwise, correct the model's definition of "belongs here". Add the history as a fixed case either way.

## Minor

- **U2. The recording-form guidance can send people the wrong way** (`apps/web/src/reports/BasPreparationPage.tsx:413`).
  - It says to "correct the difference with the ATO". If the BAS as lodged was right and LedgerForce's figure is wrong, there is nothing to correct.
  - "Still record the lodgement on the day you lodged it" can be read as an instruction about when to do the recording.
  - Suggested: "If the BAS you lodged differs from these figures, still record it, and enter the day you lodged it. Keep a copy of the BAS as lodged. If the lodged BAS was wrong, correct it with the ATO in a later BAS or a revision. If it was right, nothing needs correcting, but check each later BAS: LedgerForce will assume the figures shown here."
- **U3. The new warning does not say what to do.** It ends "Check that BAS as lodged". Add for a missed claim: "If it was not claimed, add it to 1B on this BAS when you lodge it, and keep a note." On the BAS's own page it says "that BAS" where it means "this BAS". "(… was recorded as lodged on 2026-11-02 later)" reads badly.
- **U4. The warning is long and technical.** It runs to about 100 words with ISO dates. Put the consequence first: "GST of $75.01 may never have been claimed."

## Your checks

**1. STORED_CLAIM_AFTER_LODGEMENT_DAY: right in both directions.**

| Variant (July, August and September lodged, then recorded on 2 Nov) | October | Correct? |
|---|---|---|
| Recorded in order July, August, September | 0.00, warns about August | yes |
| July, September, August | 0.00, warns about September | yes |
| August, July, September | 0.00, warns about September | yes |
| September, July, August | 0.00, warns about August | yes |
| September, August, July | **75.01**, no new warning | yes: nothing is stored as claiming it |

- July confirmed after August's lodgement day: August's page and September warn, naming the confirmation.
- July and August both recorded on August's lodgement day: no warning. Correct, because the order within a day cannot be known (A8 says so).
- Reverse (September claimed it but is stored without it): September's page and October warn of a debit error.
- Quiet when each BAS is recorded a few days late, both with no carried decrease and with a carry that was not affected.

**2. Can a wrong figure appear with no warning later? Yes, after one warned BAS.** July and August are recorded on 5 Oct. September warns, and is lodged at 0.00 on 21 Oct. Once September is recorded, October shows 0.00 with no warning, although the decrease may still be unclaimed.
- I accept this: I suggested the next-BAS limit in review 4, the warning appears before the first affected BAS is lodged, and it stays on August's page.
- It also holds if September was prepared before the batch, because September's page shows the warning until it is recorded.
- Repeating it would be a false alarm for anyone who added the claim by hand, since LedgerForce cannot store that yet. T-0464 should let the preparer settle the warning, and keep it on later BASs until then.

**3. Model test: true days work, and the exclusions are mostly justified.**
- Builder's test with my seed 6620, 200 histories: passed. My copy with gap orders, seed 5501: only the U1 violations. My copy with snapshot-less and confirmed lodgements, seed 5502, 220 random histories: none.
- In that last copy the in-order check (C) also failed. My change makes it record lodgements without snapshots, which are meant to warn, so I do not count it.
- Same-day histories (13 of 250 in my run): justified.
- Preparations over an unrecorded lodgement: justified (A7 case 1).
- Preparations over a recorded lodgement: skipping the other checks hides no silent case, because the test requires the overlap warning, which says not to lodge that BAS. The figures on such a BAS are not checked, and the ADR says so.
- `acknowledged` skips a decrease after one warning. That is the case in check 2.
- Still not generated: snapshot-less and confirmed lodgements, decreases other than variations, decreases of $75.00 or less, revisions, cash basis and `ato_adjustment`.

**4. Screen text.** The S1 text is accurate, and its sentence about a quarter that has not ended is clear. The BAS page sentence is accurate and clear. The recording form needs U2.

**5. ADR-0140.** A7 can be accepted as superseded in part by A8. A8 can be accepted with these corrections:
- R17: say that an unlodged BAS for a period before the claiming BAS is not warned, and why (or fix U1).
- R17: say that after one warned BAS, later BASs are silent until T-0464.
- Model section: checks (A) and (B) are also not asserted for `acknowledged` decreases and over recorded lodgements, so "only two kinds of history are excluded" is too strong. Correct the claim for (B) as in U1.

**6. Release conditions.** The BAS list is complete: T-0464, T-0465, T-0475, T-0481, T-0428, T-0456, T-0460, the registered-agent check and the cross-provider review.
- Reopen the recording-form row until U2 is fixed.
- Add to T-0464: settle this warning, and keep it on later BASs until it is settled.

## What I ran

- Probes: 15 histories in `rr457e-probe.log`. They print figures and warnings; I judged them by reading.
- `bas-lodged*` and tax `bas-lodgement` database tests: 6 files, 47 tests passed. `bas-coverage.test.ts`: 12 passed. API BAS tests: 12 passed. No timeouts.
- I read the builder's mutation evidence but did not repeat it.
- `Docs/accounting` and `packages/db` are unchanged in this diff.
- Kept in `/tmp/claude-0/s/154804194945/scratchpad/`: `rr457e-probe.db.test.ts.txt`, `rr457e-model5.db.test.ts.txt`, `rr457e-own-seeds.txt` and the logs `rr457e-*.log`.

## Not verified

- GST Act text. Tax rules rest on ATO search extracts from reviews 1 to 3; no new sources this round.
- The web pages: source read only. No Playwright, web unit tests or full `verify.sh`.
- Cash basis, `ato_adjustment`, and decreases other than variations.
- Speed: each BAS preparation now replays every earlier lodgement recorded late. I did not measure it for a company with many.
