# Accounting and tax review: T-0457, lodged BAS snapshot

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

- Scope: `git diff 42fab6db b89ab4e3`. Builder: claude. Reviewer: a separate Claude (Opus 5.6) agent. This is not a cross-provider review; gate 8 stays pending.
- Started 2026-12-22, report written 2026-12-23. Australian company, accruals basis, `net` credit-note setting, monthly BAS.

## Verdict: FAIL

Two ordinary sequences produce a wrong BAS figure with no warning on the BAS being prepared: a decrease claimed twice (C1) and a decrease left out (C2). Both start from a missing lodgement record. The snapshot closes the earlier finding (T-0427 M1) only when every lodgement is recorded before the next BAS is prepared.

Fixture for all examples: a contract variation reduces the price by net 750.10, GST 75.01 (GST-inclusive 825.11).

## Critical

### C1. Decrease claimed twice when an intermediate lodgement is not yet recorded
`packages/modules/ar/src/single-supply-bas.ts:905-928` (carry rule), `:1297-1325` (missing-record warning)

| Step | LedgerForce shows | Warnings |
|---|---|---|
| Decrease dated 20 Jul, no note. July recorded as lodged 21 Aug | July leaves it out | (correct) |
| Note issued 25 Aug. August prepared, and lodged with the ATO, but not recorded | August 1B 75.01, G18 825.11 | none |
| September prepared | September 1B 75.01, G18 825.11 **again** | **none** |
| August then September recorded (both on the same day in the probe) | Stored 1A: August -75.01, September **0.00** | none on either |

- Two lodged BASs claim 150.02 for a 75.01 decrease. GST is underpaid by 75.01 (a debit error).
- The snapshots then record September as claiming nothing, so the stored history hides the error.
- `EARLIER_PERIOD_NOT_LODGED` looks only for an unrecorded period that contains the decrease's own entry. July is recorded and August has no decrease of its own, so it never fires. The same silence was seen preparing November with August to October unrecorded.
- The unique claim index cannot help, because it sees only recorded lodgements.

Fix: when a decrease is carried into P, warn if any period between its own period and P has no lodgement record, name those periods, and say the decrease may already have been claimed there.

### C2. Decrease never claimed when its own period's lodgement is not recorded
`single-supply-bas.ts:1309`

| Step | LedgerForce shows | Warnings |
|---|---|---|
| Decrease dated 20 Aug, no note. August prepared and lodged with the ATO, not recorded | August leaves it out | note not held (correct) |
| Note issued 25 Sep. September prepared | September 1B **0.00**; correct is 75.01 | **none** |
| September recorded as lodged | Stored without it | `EARLIER_PERIOD_NOT_LODGED`, after lodgement |

- GST is overpaid by 75.01. The result is the same when July is recorded and August is not.
- Cause: the warning needs `entry_date < max(period_to)` over recorded lodgements, so it cannot fire until a later BAS is already recorded.
- The screen instead says "Every decrease with GST over $75 in this period has its adjustment note held" (`BasPreparationPage.tsx:487`). That is true of September but reassures wrongly.
- RQ-0254 Finding 4 says LedgerForce warns "on each later preparation". It does not.

Fix: drop the `max(period_to)` condition and warn for every decrease over $75 dated before P in an unrecorded period.

## Major

### M1. A lodged BAS page shows recomputed labels, not the stored ones, without saying so
`single-supply-bas.ts:999-1005`, `bas.controller.ts:155`, `BasPreparationPage.tsx:442-447` and `:509`

- Example: August recorded with all labels 0.00. A decrease of net 750.00, GST 75.00 is then posted, dated 20 Aug. The August page now shows 1B 75.00 and G18 825.00 while the snapshot holds 0.00. There is no warning, and September does not carry it, so it is never claimed.
- $75.00 is below the note rule, so it is correctly not tracked as a note decrease. By code reading, any other posting into a lodged period behaves the same way; a late sale would underpay GST. I did not run that case.
- The page says what the BAS reported "is stored: its labels...", but never displays the stored labels. A reader will take the figures on screen as the lodged ones.
- T-0465 cards the comparison. Until then, show the stored labels on a lodged period and warn when they differ. Make T-0465 a release condition.

### M2. "As lodged" labels are not what was lodged
`bas-lodged-snapshot.ts:119`, migration `0114` label table

- The snapshot stores `reportedRaw`: signed, in cents, before presentation. A BAS reported at 1B 75 and G18 825 is stored as 1A -75.0100 and G1 -825.1100.
- ATO guidance (search extracts) is whole dollars, cents dropped, not rounded up, no negative figures. The preparation screen also shows cents.
- Fix: also store the presented labels (including G7 and G18) and the whole-dollar figures, or name the stored values "prepared figures".

### M3. A late record looks like the lodged figures (T-0464)
`BasPreparationPage.tsx:326-388` and `:445`

- The lodgement form gives no notice that recording stores today's preparation permanently.
- The stored-snapshot note ends "as prepared when the lodgement was recorded", but opens with "What this BAS reported is stored". A user could believe these are the lodged figures.
- `LODGEMENT_RECORDED_LATE` compares recording order between periods. Recording months after the lodgement day gives no warning if no later period was recorded first.
- Fix now: change the wording, add a notice on the form, and flag a record made after the lodgement day.

### M4. After the ATO revision the guidance recommends, the decrease can never be claimed
`packages/modules/tax/src/bas-lodgement.ts` (ALREADY_LODGED), `single-supply-bas.ts:919-921` and `:1105-1111`

- Example: the preparer confirms July claimed the decrease before its note was held. The warning says to revise the earlier BAS where the limits do not allow a later correction. The preparer revises July with the ATO, removing 75.01. LedgerForce cannot record a revision: a second July lodgement on another day is refused, and the claim is immutable.
- August and September both prepare 0.00 with no warning. GST is overpaid by 75.01. The July page keeps its original warning.
- The same applies to a mistyped lodgement day or a wrong tick on the confirmation form.
- Fix: a superseding snapshot or revision record that releases the claim. Add this to T-0464.

### M5. Guidance calls a proper correction an error
`single-supply-bas.ts:1252-1258` and `:1105-1111`

- Example: October should have claimed an August decrease and did not. November carries it, as the product advised. November's page then says it was "claimed in this BAS, but the law attributes it to the BAS for October" and that "a decrease claimed in a BAS it did not belong to is a debit error (GST underpaid)".
- November is the permitted correction of October's credit error. The text could lead the preparer to reverse it, losing the claim.
- Fix: choose the text by case. Where the attributed BAS was lodged earlier and did not claim, say "this corrects a credit error of <period>; no further action except records".

### M6. Lodgements recorded before snapshots: the later BAS gets no warning
`single-supply-bas.ts:922-928` and `:1336`

- Example: July and August are both recorded without snapshots and neither claimed the July decrease. The rule assumes August took it. September prepares 0.00 with no warning. The confirmation warnings appear only if the user opens July or August.
- Fix: on P, warn for each decrease that is withheld only because an unconfirmed lodgement is assumed to have taken it. This too is a wrong figure without a warning on the BAS being prepared. I rank it below C1 and C2 because it affects only legacy records, and other pages do warn.

### M7. A note issued on the day of lodgement moves the decrease back into the lodged BAS
`single-supply-bas.ts:419-424`, `:977-984`

- Example: August is lodged and recorded today without the decrease, and the note is issued later today. The August page changes from 1B 0.00 to 75.01 although its snapshot says "excluded". September also shows 75.01.
- The carry to September is right. The August page and its warning ("attributable to this BAS") are wrong, because the note was not held when August was lodged. September, once lodged, is then called a possible debit error.
- Fix: for a snapshotted BAS, let the stored `excluded` treatment decide the labels and the attribution.

## Minor

- m1. The guidance omits that a debit error cannot be corrected later if it came from recklessness or intentional disregard. RQ-0254 S1 records this condition.
- m2. ATO extracts say a GST error correction is entered at 1A or 1B. When a carry is an error correction (M5), LedgerForce also changes G1/G18. The extracts do not settle whether the G labels should move; research it.
- m3. Warning React keys use only code and period (`BasPreparationPage.tsx:464`). Two attribution warnings naming the same period would share a key. From code reading only.
- m4. Cash basis and `ato_adjustment` remain unproven (T-0456), and the screen shows no notice. Snapshots now make those figures permanent.

## Answers to the seven questions

1. **Double or missed claims: not closed.**

| Case | Result |
|---|---|
| Late, backdated record (August after October) | Correct: both periods warn and November carries it. M5 affects the later text |
| Periods lodged and recorded out of order (September before August) | Correct: claimed once |
| Lodged but not recorded | **Wrong and silent**: C1, C2 |
| Revised lodgement | Not supported: M4 |
| Same lodgement repeated, same day | Correct: replay returns the stored snapshot |
| Lodged before this feature | Works once confirmed; M6 until then |
| Note issued after lodgement | Correct on a later day; M7 on the same day |
| GST $75.00 versus $75.01 | Threshold correct. $75.00 posted after lodgement is lost: M1 |

2. **Carry rules.** R11 and R12 match the extracts: a decrease over $75 goes in the first BAS lodged while the note is held, and an error is corrected once. The warnings promised in R13 are incomplete (C1, C2, M6) and one text is wrong (M5). The time and value limits are described cautiously and correctly not calculated.
3. **Warning rather than refusal (DL-1635): defensible.** The lodgement is a fact, and refusing it would remove the evidence for the held-at-lodgement test. The defect is that the warnings are missing or late, not that they are warnings.
4. **T-0464: yes, make it a release condition,** including revisions (M4). The screen is not clear enough today (M3).
5. **Stored labels:** not as lodged (M2), and the page recomputes them later (M1). The snapshot rows themselves are immutable.
6. **Error without tax settings: acceptable.** `NO_TAX_SETTINGS` is refused before any figure exists, and the same screen already cannot prepare that period. Limitation: a period before the first setting cannot be recorded.
7. **Ledger and goldens: clean.** The only inserts are into the three snapshot tables and `app.bas_lodgement`. `Docs/accounting` is unchanged, and no superseding journals are needed.

## What I ran

- Nine probe scenarios, then three cleaner ones, on a local PostgreSQL. Probes print results and do not assert, so their "pass" means only that they ran.
- Builder tests: `bas-lodged-snapshot`, `bas-r6-labels`, `adjustment-notes-lodgement`, `bas-lodgement` and the API `bas` test, together with the three probes: 6 files, 36 tests passed. None covers C1, or C2 before the later BAS is recorded.
- Logs: `/tmp/claude-0/s/154804194945/scratchpad/rr457a-probe.log`, `/tmp/claude-0/s/154804194945/scratchpad/rr457a-probe2.log`. Source of the last three probes: `/tmp/claude-0/s/154804194945/scratchpad/rr457a-probe2.db.test.ts.txt`. The source of the first nine was overwritten; their log remains.
- Probe limit: notes are stamped with the real clock, so earlier dates in the tables are issue dates, not recording dates. C1 and C2 depend on the previews, where only the issue date counts.

## Sources (search extracts only, 2026-12-22; no ATO page was fetched)

- [Correcting GST errors determination, LI 2023/32](https://www.ato.gov.au/law/view/print?DocID=OPS%2FLI202332%2F00001&PiT=99991231235958) and [Types of GST errors](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/in-detail/managing-gst-in-your-business/reporting-paying-and-activity-statements/correcting-gst-errors/types-of-gst-errors): under $20m turnover, 18 months and $12,500; larger businesses 12 months and up to $560,000; credit errors have no value limit and use the period of review (4 years and one day from lodgement).
- [Completing your BAS to correct GST errors](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/correcting-gst-errors/completing-your-bas-to-correct-gst-errors): corrections at 1A or 1B, once only, on a BAS not yet lodged.
- [Adjustment notes](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/adjustment-notes): report in the first activity statement lodged after receiving the note.
- [F2022L01272 explanatory statement](https://legislation.gov.au/F2022L01272/asmade/2022-09-29/es/original/pdf): the extract says a supplier or recipient must hold the note, and the rule does not apply at $75 or less. Useful for T-0428.
- [Complete your BAS](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/complete-your-bas): whole dollars, cents dropped, no negative figures.

## Not verified

- The text of GST Act Div 29, s 29-20(3) and s 29-80 (T-0428 still open), including whether "first tax period" means lodgement order.
- Current value and time limits against the instrument itself.
- Cash basis, `ato_adjustment`, quarterly periods, and decreases other than variations.
- Playwright and full `verify.sh`: not run by me. I read the screen code and did not open the screenshots.

## Needed to pass

Fix C1 and C2 with failing tests first, plus M6, which is the same failure on legacy records. M5 and M7 should be fixed in the same change. M1 to M4 must be resolved before release (T-0464, T-0465).
