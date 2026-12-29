> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0503 accounting review: link to the oldest BAS period not recorded as lodged

- Reviewer: Claude (same provider as the builder; not the cross-provider review). 2026-12-27.
- Reviewed: `origin/feat/T-0503-oldest-unrecorded-bas`, 13619c77, against merge base 1a3b351b.

## Verdict: FAIL (0 blockers, 1 major, 4 minors)

The periods are right when recorded periods match the settings. A partly recorded period is skipped.

## Findings

| # | Severity | Finding | Proposed action |
|---|---|---|---|
| M1 | MAJOR | **A partly recorded period counts as fully recorded, so unrecorded days are never named.** Quarterly from 1 July 2026, only July recorded: on 27 December the answer is "none", although August and September are not recorded. Annual, only September 2024 recorded: the answer is 1 Jul 2025 to 30 Jun 2026, so the page calls that "the oldest BAS period not recorded as lodged", which is untrue: 11 months of the year before are not recorded. DL-1767's reason (a link "would lead nowhere") does not hold: August to September prepares and records without refusal. The case is realistic: before T-0481 the page opened on a month whatever the frequency. It also disagrees with DL-1672 and the existing warnings on the same page, which count a gap as any day no record covers and link to the uncovered days. | Link to the oldest uncovered days inside an ended period (here 1 Aug to 30 Sep), using the DL-1672 day rule. Say that part of the period is already recorded and that the preparer should check which dates the lodged BAS covered: the recorded dates may be the mistake. Replace the SS-PLAT-550 overlap test, whose expected result is this skip. |
| m1 | MINOR | **A cut period is named as if it were an ordinary BAS period.** Quarterly from July, monthly from 1 November: "1 Oct 2026 to 31 Oct 2026". The default period says "part of a quarter ... Check that the ATO gave you a BAS for these dates" (DL-1759). The link opens with explicit dates, so that note does not appear. | Return `part_of_period` with the reason and add the same sentence to the link text. |
| m2 | MINOR | **Two bases (older data), once T-0499 is merged.** Accruals from July, cash from October, July to September recorded: the link names October. Here it prepares; after T-0499 it answers BASIS_CHANGED. The refusal explains itself, but the link then stays there for good. Also, the link shows only when a BAS has loaded, so a company whose default is refused never sees a link to an earlier period it can still record. | At the merge, stop the walk before the first change of basis and show the link when preparation is refused. Test both. |
| m3 | MINOR | **The oldest period can hide later gaps for ever.** If settings start before the company used LedgerForce, the link stays on a period lodged elsewhere until someone records it. Recording it stores LedgerForce's own figures, perhaps nil, as the lodged ones. | Add to the text: "If it was lodged before you used LedgerForce, leave it", and offer the next unrecorded period, or let the user start from a later one. Decide after T-0464 (entering the lodged figures). |
| m4 | MINOR | Days before the first settings row are never named, even with GST documents on them. This is a stated choice of DL-1767 and sensible, because their frequency is unknown. | Record the limit in DL-1767. No code change needed. |

## The four checks

1. **Period.**
   - Monthly, quarterly and annual are right, and agree with T-0481's default period.
   - A change of frequency cuts at the change, as in T-0481 (DL-1744, DL-1759). **T-0502 on this
     repository is a worker clock test card and holds no such rule**, so I checked against DL-1759.
     Tell me if you meant another card.
   - Nothing depends on transactions, so an empty period is named (a nil BAS). The first GST
     transaction plays no part either; the first settings row does (m4).
   - Never a period not yet over: 3,000 random cases of settings, lodgements and days gave none, and
     none before the first settings row. In no case was the link empty while the default period had no
     recorded lodgement on any of its days. In 442 cases the first uncovered day was skipped, by the
     rule in M1.
   - There is no GST registration date in the schema, so days before registration are kept out only by
     the first settings row.
2. **Overlap and two bases.** No refusal at this head, but M1 for overlaps and m2 after T-0499.
3. **Wording.** Honest: "not recorded as lodged in LedgerForce" and "may have been lodged with the ATO
   without being recorded here". It agrees with the T-0488 sentence above it and with T-0460's "no
   lodgement record". The word "oldest" is untrue in the M1 case.
4. **Decisions.** DL-1767: not yet; its overlap bullet must change. DL-1768: the pointer, the text and
   the silent failure can be accepted, with m1 added.

## Run

- My probes: 5 histories on local PostgreSQL and 3,000 random cases. Kept:
  `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/zz-p503.db.test.ts`, output
  `p503.txt` in the same folder.
- Targeted tests (oldest period, default period, API, web reports): 7 files, 49 tests passed.

## Not verified

- ATO rules on part periods after a change of reporting cycle: not reachable from here, nothing quoted.
- m2 after the merge: read from both branches, not run together.
- Full verify.sh and Playwright: not run by me.
