# Accounting re-review 3: T-0457

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

- Scope: `git diff 514cd7d4 1f8b968a`, reviewed 2026-12-23. Builder: claude. Reviewer: a separate Claude (Opus 5.6) agent, so the cross-provider gate stays pending.
- Security changes were read only for accounting effect.
- Fixture: a decrease of net 750.10, GST 75.01.

## Verdict: FAIL

R1, R2 and r1 to r4 are fixed as reported. One silent double claim remains (S1), found by preparing periods out of order. It fails under the rule set for these reviews: a wrong BAS figure with no warning on the BAS being prepared.

S1 is not a regression. My last report asked only for days *between* the decrease's own period and this BAS, and the builder did that correctly. I should have included days *after* this BAS.

## Critical

### S1. Double claim still silent when a later BAS was lodged but not recorded
`packages/modules/ar/src/single-supply-bas.ts:1510`, `packages/modules/ar/src/bas-coverage.ts` (`carryGapPeriods`)

| Step | LedgerForce shows | Warnings |
|---|---|---|
| July has the decrease, no note, recorded as lodged without it. Note issued 25 Aug | | |
| September is prepared. August has not been lodged | 1B 75.01 | Warns that August is not recorded |
| August was not lodged, so there is nothing to record. September is lodged but not recorded | | |
| August is prepared late | 1B 75.01 **again** | **none** |
| August, then September, are recorded | September stored as 1A **0.00** | **none** |

GST is underpaid by 75.01, and the stored history hides it. The preparer read the September warning and acted reasonably on it.

**Fix:** when a decrease is carried into a BAS, also look after that BAS. Warn if days after it have no lodgement record and belong to a period that has already ended, or fall before a later recorded lodgement. Normal use should stay quiet: when August is prepared in September, September has not ended.

## Major

### S2. A BAS that overlaps a recorded lodgement is prepared without a warning
`single-supply-bas.ts:571` onwards. This predates T-0457.

- Example, quarterly setting: July is recorded as lodged with 1A 924.99. July to September is then prepared and shows 1A 924.99 again, with no warning. If both are lodged, GST of 924.99 is reported twice.
- LedgerForce refuses to *record* the overlap, but only after the preparer may have lodged it.
- The screen's default month makes this easy for a quarterly company (question 6).
- **Fix:** warn on the preparation when any day of it is covered by a different recorded lodgement. I rank it below S1 because the preparer must first choose an overlapping range, but it must be fixed before release.

### S3. Recording after the fact can store a claim that was never lodged
Already covered in principle by T-0464; this example should be added there.

- August left the decrease out and is not recorded. September is prepared at 0.00 with the correct warning, and is lodged that way.
- The preparer then records August, then September. September's snapshot now says it claimed 75.01. October shows nothing and gives no warning, so GST is overpaid by 75.01.
- The form and page do say the stored figures may differ from what was lodged. That is acceptable for merging, not for release.

## Minor

- s1. A confirmed record counts as reliable even when it was made after the later claim (`:1364`). In a probe, August was recorded without a snapshot after September had claimed the decrease. The confirmation never listed the decrease, yet both pages then said "Nothing to correct". I reached this only through the tax module, not the current API. Require the confirmation to list the decrease.
- s2. If the next lodgement was itself recorded without a snapshot, r3's warning never appears on any later BAS (`:996-999`). Ignore such lodgements when finding the "next BAS".
- s3. The property test misses one boundary: a lodgement that starts on the last day of the gap. Changing `<=` to `<` there passed. The code is right; add that example.
- s4. The cautious text ends with the full general ATO paragraph, so it is long. Its content is right.

## 1. R1: day coverage

- F3, F5, F6 and F7 all now warn, and name only uncovered days. F3 no longer names a range that includes November.
- A one-day gap (31 August) warns.
- The same period recorded twice on the same day replays. Another day, or an overlapping range, is refused.
- Year ends: F7 crosses 31 December correctly.
- Before a company started using LedgerForce: the search starts after a recorded period, so earlier days are never named. No noise found.
- **Oracle:** independent for which days are uncovered. It counts day by day and shares no code with the merging. The check that each range sits in one nominal period does use the code's own `nominalPeriodOf`, but fixed examples cover that. Five of my six deliberate faults were caught; s3 is the sixth.

## 2. R2: correction wording

- August recorded after September claimed: all three pages now say LedgerForce has no record of a claim in August, cannot rely on that, and why. They ask the preparer to check August as lodged. This is correct.
- A genuine correction with every day covered and records in order still says "Nothing to correct". This is correct.
- I could get the reassuring text wrongly only through s1.

## 3. r1 to r4

| Finding | Result |
|---|---|
| r1 | Fixed. The confirmed BAS is described as holding the note but not claiming it. The decrease is carried |
| r2 | Fixed. `claimed_before_note_held` is returned, and the page code shows it instead of the false sentence. If the period also has a missing note, that warning shows instead, which is not false |
| r3 | Fixed for the next BAS; see question 4 and s2 |
| r4 | Fixed ("they may already have been claimed") |

## 4. Can r3's "next BAS only" leave a silent wrong figure?

Only if the preparer changed the figures by hand before lodging July. LedgerForce's own July preparation included the decrease, so its later figure of 0.00 is right for what it prepared. If the preparer ignores the August warning, September is silent, but July's page keeps asking for confirmation. This is acceptable, with s2 fixed.

## 5. ADR-0140 A6 and RQ-0254 addendum 1

- **A6: accept once S1 is added.** Its gap rule looks only backwards from the BAS being prepared. The day-coverage and record-order rules are otherwise sound and match the search extracts.
- **The two inferences can stay open for T-0428.** If the first is wrong, only the wording changes in most cases, because the decrease is still claimed once in a later BAS. The second is cautious. T-0428 should be finished before release.
- The addendum is accurate and states its limits honestly.

## 6. The screen opening on last month (T-0481)

Acceptable for merging, because R1 no longer depends on it. Not acceptable for release: it leads a quarterly or annual company to prepare and record a month, which then causes S2 and blocks recording the real quarter. T-0481 is not marked as a release condition and should be.

## Before release

| Item | Card |
|---|---|
| S1 | This task, before it passes |
| S2, overlap warning | New card, or add to T-0481 |
| Default period by frequency | T-0481, to be marked as a release condition |
| Revisions, entered figures, late records, S3 | T-0464 |
| Stored labels shown on a lodged period, differences warned | T-0465 |
| Lodged-form labels; cash-basis and `ato_adjustment` notice | T-0475 |
| Statutory text and the two inferences | T-0428, to be marked as a release condition |
| Cash basis and `ato_adjustment` proven, or the notice kept | T-0456 |
| A release checklist naming these cards; they are only text in each card today | New |

## What I ran

- 12 probe scenarios on a local PostgreSQL. They print results and do not assert.
- Ten test files, including the coverage properties, carry rules, fence, allocation and API: 86 tests passed. None covers S1 or S2.
- Six deliberate faults in `bas-coverage.ts`, restored afterwards.
- Probe source: `/tmp/claude-0/s/154804194945/scratchpad/rr457c-probe.db.test.ts.txt`. Logs: `/tmp/claude-0/s/154804194945/scratchpad/rr457c-probe.log`, `/tmp/claude-0/s/154804194945/scratchpad/rr457c-tests.log`.
- `Docs/accounting` is unchanged. No superseding journals are needed.

## Not verified

- GST Act text and current correction limits. No new source was opened; sources are those in review 1.
- Playwright, screenshots and full `verify.sh`. Page wording was read in the code.
- Cash basis, `ato_adjustment`, and decreases other than variations.
- That the S1 fix stays quiet in normal use: reasoned, not tested.
