> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0503 accounting re-review 2: link to the oldest BAS days not recorded as lodged

- Reviewer: Claude (same provider as the builder; not the cross-provider review). 2026-12-27.
- Reviewed: `origin/feat/T-0503-oldest-unrecorded-bas`, 354ecb4d, since 13619c77, without what came
  from aa45fc8f.

## Verdict: PASS (0 blockers, 0 majors, 4 minors)

## Earlier findings

| # | Status |
|---|---|
| M1 | Closed. Quarterly with July recorded: names 1 Aug to 30 Sep, which prepares and records. Annual with September 2024 recorded: names 1 Jul to 31 Aug 2024. |
| m1 | Closed: the "part of a quarter ... Check that the ATO gave you a BAS" sentence is there. |
| m2 | Closed here for the refused default period. The two-bases part is a merge condition with T-0499, written in DL-1826. |
| m3 | Closed as text, see n1 and n2. |
| m4 | Closed: the limit is recorded in DL-1826. |

## New findings

| # | Severity | Finding | Proposed action |
|---|---|---|---|
| n1 | MINOR | **The "before LedgerForce" sentence appears where it does not fit.** Only August recorded in July to September: the page names 1 to 31 July, says August is recorded, and adds "If you lodged it before you started using LedgerForce, open it and record that lodgement here". A preparer who lodged one BAS for the quarter would then record July as a BAS of its own. | Leave the sentence out when part of the period is already recorded. |
| n2 | MINOR | The same sentence leads to recording LedgerForce's own figures, perhaps nil, for a BAS prepared elsewhere. The form's note says so, and the builder ties the sentence to T-0464's form. | Merge after T-0464 and name that form then. |
| n3 | MINOR | "The recorded dates may be the mistake" gives no next step. The product cannot change the dates of a recorded BAS; T-0464 corrects the lodgement day only. The link then stays, and the only way to end it is a second BAS that was never lodged. | Say: "LedgerForce cannot change those dates yet; do not record a BAS you did not lodge." |
| n4 | MINOR | With a part recorded and a settings cut together, "It is part of a quarter" follows a sentence about days, so "It" is unclear. | "This BAS period is part of a quarter ...". |

## The words, for a period recorded in the middle or in two parts

The days, the period and the recorded parts are right in each case. Middle: n1. Two parts: both are
named, and adjoining parts are joined into one range. After the first gap is recorded, the link moves
to the next (July, then September). A recorded BAS that runs across two quarters is cut at the quarter.

## The oracle

It shares one thing with the code: it takes the end of the last ended period from
`lastFullBasPeriod`, the module's own function. It also never checks where a period starts. So a wrong
quarter or financial year boundary would pass it. I wrote my own calendar from the settings alone
(period starts and ends included) and compared 4,000 random histories: 3,023 named days, **no
difference**. The code is right; the oracle should compute its own period ends, as mine does.

## Decisions

- DL-1767: accept, with its overlap bullet replaced by DL-1826.
- DL-1768: accept, with the sentences added by DL-1826.
- DL-1826: accept. n1, n3 and n4 change words only.

## Run and not verified

- My earlier histories again, four new ones and the 4,000 random cases:
  `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/zz-q503.db.test.ts`, output
  `q503.txt`. Targeted tests: 7 files, 57 passed.
- Not verified: ATO rules on part periods, Playwright, full verify.sh, the merge with T-0499.
