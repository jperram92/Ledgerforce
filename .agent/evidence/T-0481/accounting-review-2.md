# T-0481 accounting re-review 1 (75ef4d08)

# Re-review 1 (75ef4d08, 2026-12-24)

Scope: `git diff 234ab4a6 75ef4d08`. The disclosure at the top of this file applies.

## Verdict: PASS

P1, P2 and P3 are fixed. I found no case where the default leads to a wrong or unrecordable BAS without a warning.

## Your checks

**1. P1: fixed.**
- Quarterly from 1 October opens on 1 October to 31 December from the first day, with the note that it has not ended. Annual from 1 July does the same for its whole first year.
- Recording that period is refused for a lodgement day inside it, on its last day, and in the future.
- With monthly already saved from 1 November, 15 October opens on 1 to 31 October, says it is part of a quarter, and names the change.

**2. P2: fixed.**
- The same settings saved again from 1 November: 15 November opens on July to September, and 5 January on October to December.
- A real change of frequency or of GST basis still cuts.
- A change to monthly and back again **from a later month** also cuts (October, November, December). That is right: monthly was in force for November. The note says so.

**3. Part-period notes: right** for a change and for a first setting inside a quarter or a year, ended or not. The reason and the day are correct in every case I read. A change on the first day of a quarter gives no such note, as it should.

**4. P3: fixed, by reading the code and the builder's browser test; I did not run the browser test.** On failure nothing is prepared, the error has "Try again", and both dates are empty and required, so last month cannot slip in by pressing "Show report". Chosen dates then prepare.

**5. The coverage checks: no wrong BAS, no release condition. T-0506 as its own card is right.**

The checks work on **days** that no lodgement record covers. The frequency is used only to describe those days.

| Question | Answer |
|---|---|
| Missing warning? | None found. Every warning is triggered by uncovered days. |
| Refused recording? | No. Recording compares dates only and does not read the frequency. |
| Wrong carry? | No. The carry uses the recorded lodgements, not the frequency. November to December carried correctly. |
| Wrong wording? | Yes, after a change to a **shorter** period, in two places: |

- `LATER_PERIOD_NOT_RECORDED`. Quarterly until 31 October, then monthly; August to September prepared on 20 November. The warning is right, but it ends: "The days 1 to 31 October are in a quarterly BAS period that has not ended: they matter only if a BAS was lodged for some of those days on their own." That period did end on 31 October, and the default itself opens on it. On 10 December the same sentence covers October **and** November.
- `EARLIER_PERIOD_NOT_LODGED`. It names "1 October to 30 November" and "1 to 30 November" as two periods. They overlap; they should be October and November.

The first sentence softens a correct warning, so it is the one worth fixing. It is not a release condition: the warning still appears, names the right days, and tells the user to record any BAS lodged for them. After monthly to quarterly the descriptions are right.

For T-0506: cut the described periods with the same function as the default, `joinedSettings` and `periodAt`, so that there is one rule. Leave the day-based triggers as they are.

**6. Release condition: complete**, apart from `verify.sh` and the cross-provider review.

## Optional
- While a period has not ended, the page still offers the form to record a lodgement, which will be refused. Hiding it would be clearer.

## What I ran
- A property check over 200 random settings histories: 229,449 days and 3,925 periods. The periods follow each other without gap or overlap, each has ended, none mixes two frequencies or bases, and each part period has a reason. 26 periods ran across an unchanged row without being cut. My first version of this check was too slow and did not finish; this is the result of the second.
- 11 settings cases with their notes, and 4 database histories including preparing and recording.
- Targeted tests: 6 files, 49 passed.
- Not run: Playwright, `verify.sh`. ATO and GST Act sources as in the first review.
- Kept in `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/`: `p481.*.test.ts.txt`, `p481*.log`, `t481.log`.
