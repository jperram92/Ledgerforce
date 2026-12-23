# Accounting re-review: T-0457 fixes

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

- Scope: `git diff 7b798b36 f3a041bf`, reviewed 2026-12-23. Builder: claude. Reviewer: a separate Claude (Opus 5.6) agent, so the cross-provider gate stays pending.
- Security changes (fence, migration 0117) were read only for accounting effect. They need their own re-review.

## Verdict: FAIL

C1, C2, M5, M6 and M7 are fixed as first reported. Two problems remain:
- **R1 (critical):** the C1 double claim is still silent when the BAS periods do not line up with the frequency setting.
- **R2 (major):** after a real double claim, the new text can say "Nothing to correct".

Both fixes look small. Fixture as before: a decrease of net 750.10, GST 75.01.

## Critical

### R1. Double claim still silent when periods and the frequency setting do not line up
`packages/modules/ar/src/single-supply-bas.ts:1248` (`periodsWithin`), `:1320` (`unrecorded`), `:1494`

Gaps are looked for only as whole nominal periods from the frequency setting. A gap that does not contain a whole nominal period is dropped, and a nominal period counts as recorded if any lodgement overlaps it.

| Probe | Setting | Recorded | Not recorded | BAS prepared | 1B | Warnings |
|---|---|---|---|---|---|---|
| F5 | quarterly | Jul | **Aug** | Sep | 75.01 | **none** |
| F7 | quarterly | Jul-Sep, Oct | **Nov, Dec** | Jan-Mar | 75.01 | **none** |
| F3 | quarterly, monthly from 1 Nov | Jul-Sep | **Oct** | Nov | 75.01 | **none** |
| F6 | monthly, annual from 1 Aug, monthly from 1 Oct | Jul | **Aug, Sep** | Oct | 75.01 | **none** |

Worked example (F5):
1. July has the decrease with no note and is recorded as lodged without it.
2. The note is issued on 25 August. August is prepared with 1B 75.01 and lodged, but not recorded.
3. September is prepared with 1B 75.01 again, with no warning. GST is underpaid by 75.01.

This is easy to reach. The BAS screen opens on the previous calendar month whatever the frequency (`apps/web/src/reports/logic.ts:95-103`), any from/to range can be prepared and recorded, and a frequency can start on the first of any month.

A related error: in F3, a 10 October decrease makes the November BAS name "2026-10-01..2026-12-31" as unrecorded. That range includes November itself. Recording it would block recording November (`PERIOD_OVERLAPS_LODGEMENT`).

**Fix:** find the days between the end of the decrease's own period and the start of this BAS that no lodgement covers. Warn if there are any. Use the frequency only to describe the uncovered range, clipped to it.

## Major

### R2. "Nothing to correct" shown for a real double claim
`single-supply-bas.ts:1421-1425`, `:1482`

1. July left the decrease out. August claimed it and was lodged, but not recorded.
2. September is prepared, correctly warns, and is lodged and recorded anyway.
3. August is then recorded. September already holds the claim, so August's snapshot stores 1A 0.00.
4. Both pages now say August "did not claim it (a credit error)" and "Nothing to correct: no further action except records". In fact 75.01 was claimed twice, which is a debit error.

The code knows only that no claim was *recorded* for August. September's `CARRIED_PAST` warning also disappears at this point.

In the M5 example the November page has a similar conflict: it says "Nothing to correct" beside a warning that September may already have claimed the decrease.

**Fix:** use the reassuring text only when the attributed BAS was recorded before the claiming BAS and no uncovered days remain between them. Otherwise say LedgerForce has no record of a claim in that BAS, and ask the preparer to check the BAS as lodged, because a claim in both is a debit error.

## Minor

- r1. A confirmed BAS whose note was held, but whose decrease the preparer left unticked, now says "no adjustment note held when this BAS was lodged" (`:1125`, `:904`). That is false. The missed claim is also no longer flagged as a credit error. The amount is still carried correctly.
- r2. A confirmed BAS that claimed a decrease before its note was held now shows "Every decrease with GST over $75 in this period has its adjustment note held" (`BasPreparationPage.tsx`, when `lodgement_warnings` is empty). That is false. This is a regression, softened by the attribution warning on the same page. From the API output and screen code.
- r3. Legacy July BAS with no snapshot and its note held: August shows no decrease and no warning until July is confirmed. LedgerForce's own July figures did include it, so the assumption is reasonable, but it is the same pattern as M6. Extend `CARRY_ASSUMED_BY_UNCONFIRMED` to it.
- r4. Grammar for several decreases: "them may already have been claimed there" (`:1503`).

## 1. Earlier findings re-run

| Finding | On the BAS being prepared, before lodgement | Guidance text |
|---|---|---|
| C1 (monthly) | Warns on September, naming August. November names August to October | Correct |
| C2, nothing recorded | Warns on September, naming August | Correct |
| C2, July recorded | Warns on September, naming August | Correct |
| M5 | November carries it; once lodged it is described as correcting October's credit error | Correct here, but see R2 |
| M6 | Warns on September, naming August to confirm | Correct |
| M7 | August stays 0.00, September carries 75.01 with no false debit-error text | Correct |

M3 and m1 are also fixed. m3 is fixed by code reading.

## 2. Other cases looked for

| Case | Result |
|---|---|
| Four decreases over July, August and October, several periods unrecorded | Correct: both warnings, right periods and amounts. Recording August moves its decrease into the carry |
| Quarterly and annual, aligned | Correct |
| Quarterly to monthly on 1 October, aligned | Correct |
| Change inside a quarter, or periods unlike the setting | **R1** |
| Late record | Warned, but see R2 |
| Period partly covered by its snapshot (second decrease posted later) | Correct: carried once its note is held |
| Note issued before but recorded after the lodgement record | Left out of the lodged BAS and carried once, matching the stored figures. If the BAS as filed did claim it, only T-0464 can record that |

One limit remains in the last case. If a lodgement is recorded days late, a note recorded on the lodgement day counts as held even if it came after lodging. The page flags the late record. T-0464 should cover it.

## 3. Noise

None found. A company with no decreases gets no warnings, and empty periods are never named for a mid-year start. I also tried a contract starting before the first tax setting: it was refused, so I could not create a decrease in a period whose lodgement cannot be recorded. A company that never records lodgements sees every past decrease over $75 on each BAS. That is noisy but right, because LedgerForce cannot tell what was claimed.

## 4. ADR-0140 amendment A5

**Not yet acceptable as written; the direction is right.** It is marked Accepted already. Its rules match the search extracts: hold the note at lodgement, correct once, credit errors within the period of review, debit errors within limits and not after recklessness. Two rules need changing:
- "Periods are derived from the BAS frequency in force" must become "days not covered by a lodgement record" (R1).
- The credit-error rule must be limited to cases where the records support it (R2).

A5 should also state two inferences: that an unclaimed decreasing adjustment is a "credit error" (RQ-0254 S3 says an unclaimed GST *credit* is not one), and that a note recorded after the lodgement record was not held. T-0428 should confirm both. RQ-0254 does not mention A5 or these points; add an addendum.

## 5. Release conditions

| Finding | Card | Assessment |
|---|---|---|
| M1 | T-0465 | Correct, with my example and a test criterion |
| M4, M3 | T-0464 | Correct, including mistyped days and wrong ticks. Add the late-record limit above |
| M2 | T-0475 | Correct |
| m2 | T-0475 | Carded, as research |
| m4 | T-0475 | Carded, but the release condition covers M2 only. Include the cash-basis and `ato_adjustment` notice, since snapshots make unproven figures permanent |

The conditions exist only as text in the cards. I found no release checklist or gate that names them, so nothing stops a release while they are open.

## What I ran

- 17 probe scenarios on a local PostgreSQL. They print results and do not assert.
- Seven test files (snapshot, review fixes, carry labels, note lodgement, tax lodgement, fence, API): 53 tests passed. None covers R1 or R2.
- Probe source: `/tmp/claude-0/s/154804194945/scratchpad/rr457b-probe.db.test.ts.txt`. Logs: `/tmp/claude-0/s/154804194945/scratchpad/rr457b-probe.log`, `/tmp/claude-0/s/154804194945/scratchpad/rr457b-tests.log`.
- `Docs/accounting` is unchanged. No superseding journals are needed.

## Not verified

- GST Act text and the current correction limits. Sources are the search extracts listed in review 1; no new source was opened.
- Playwright, screenshots and full `verify.sh`.
- Cash basis, `ato_adjustment`, and decreases other than variations.

## Needed to pass

Fix R1 and R2 with failing tests first (F3, F5, F7 and the late-August case), and amend A5 to match. r1 and r2 are small enough to fix in the same change.
