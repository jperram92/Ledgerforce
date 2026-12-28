# T-0464 accounting re-review 5 - 1deb1014

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

Reviewer: Claude, same provider as the builder, so this is not the cross-provider review.
Date 2026-12-28 (UTC). Commit 1deb1014, compared with f0b559e8.

## Verdict: PASS (no blocker, no major, 3 minors worth fixing before merge)

T1 and T2 are closed. In 36 random histories of my own, following only the next step ended at a count of one with
the note held in 34. The other 2 never showed a count warning (one claim, no note): see v3.

## Findings

| # | Severity | Finding | Proposed action |
|---|---|---|---|
| v1 | MINOR | **The waiting list promises a carry that does not happen.** February claims without a note, March pays it back, the note arrives in April. The list says "Once it is held, LedgerForce carries the decrease into the first BAS lodged". April's figures do not include it (1B 0.00), because February's record still claims it. The count warning then rightly says to claim it by hand, so the page contradicts itself. Whoever trusts the list lodges April without the claim. The warning stays, so this is not silent. | For a decrease that is on the list because it was paid back while a record still claims it, say: "Get the note. Then check the claim count here: LedgerForce does not carry this one in by itself." |
| v2 | MINOR | **A lodged BAS says "claim $75.01 on the next BAS you lodge" when that BAS already carries it.** March pays back, February is revised out, note held. April's own page says "this BAS already claims it: lodge it"; March's page says to claim it. Taken as an extra claim, April takes 150.02. With the labels entered, LedgerForce says April under-paid by 75.01. Without labels nothing on April can show it. | On a lodged BAS, when no record claims the decrease, say: "The next BAS you lodge already carries it in: lodge it as prepared." |
| v3 | MINOR | **If the note never comes, the text stops one step early.** Two claims, no note: in all under-paid by 150.02, right. After one payback the count is one, and the open BAS shows nothing, although 75.01 is still under-paid. The warning on a lodged BAS stays, so it is not silent. The last claim can be paid back through the API, and then all is right (count 0, "the GST is right while no adjustment note is held"). The form does not offer it: it lists only decreases claimed twice or more. | Add to the text: "If you cannot get the note, pay back the last claim too." Offer a single claim for payback in the form while no note is held. |

## The seven checks

1. **T1 and T2: closed.** I followed the text by program, on accruals and cash.
   - Covered: no note, a note held from the start, a note arriving after any of the first four months; counts from -2 to
     4; periods lodged on paper; revisions; a payback never lodged (taken out of the record).
   - All 34 histories with a count to repair, or already at one with the note, ended at one with no count
     warning left on any BAS. Every amount named was the GST once. No circle.
   - Examples: count -1, claim, claim; count 4, pay back three times; count -2, take out, claim.
   - With one claim, one record and one amount each time, a count of one with the note held is the true total.
2. **"In all" without a note: right in arithmetic.** Two claims are 150.02 under-paid, and none in effect is right.
   The rule that no claim counts before the note is the one I accepted in ADR-0140 R6. For a note that never
   comes, see v3.
   **$75 or less: treated as needing no note.** Decreases of exactly 75.00 and of 50.00 were in the BAS of their own
   period at once, gave no warning and were not on the waiting list. They cannot be ticked as claimed
   or paid back (`NOT_A_CANDIDATE`), so they are outside the count.
3. **The carry rule: no double claim by hand and automatically in the records.** While any record claims the
   decrease, nothing is carried, before or after the hand claim is recorded. I then also revised out the old claim
   and took out the payback: still no carry. When no record claims it, the open BAS carries it and says so. The one
   way to take it twice is the wording in v2.
4. **u1 to u6: closed.** "claimed 3 times" with the full amount; words and "twice" for one BAS; an entered statement
   no longer ends the order warning; the release row is up to date. Headings, and "The other lodged BASs in the
   count", are right: they name lodged BASs, not missing ones. The form keeps the payback its record holds.
5. **Tests.**
   - The three older tests keep the same facts: the count, the BASs, the amount and both remedies. Nothing lost.
   - The property would have found both. T1: every amount must be the GST once, so 150.02 fails. T2: a
     claim without a note ends with 75.01 lodged against a true total of nought.
   - It does not cover a note arriving half-way, a payback taken out, or the text on a lodged BAS. My run covered the
     first two; v2 is in the third.
6. **With T-0499: they fit.** The lodgement keeps its basis (`accrual`) through an entered statement and a revision.
   A change of basis was refused before and after them, from the first date and from a later one. In that test the
   first refusal named the contract, not the BAS, so the guard was not tried with a BAS alone. My cash histories used
   one basis throughout.
7. **Acceptance.** DL-1784, DL-1785, DL-1807, DL-1808 and DL-1836: accept, as corrected in part by the later entries.
   DL-1840 and ADR-0140 A13 with R30d and R24c: accept. v1 to v3 change texts and one form list, not the rule.
   From the accounting side T-0464 is complete once v1 to v3 are done or have a card. The cross-provider review is still due.

## Run

- Targeted tests: 35 files, 256 passed. The next-step property ran with my own seed (77123) and 4 runs per variant.
- Probes: `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/`, `zz-r7.db.test.ts` and `zz-r7b.db.test.ts`,
  outputs `r7.txt`, `r7b.txt`, `r7c.txt`, tests `r7t.log`. They print results; the figures above are read from them.
- The worktree is removed. Nothing was committed.

## Not verified

- GST Act s 29-20 and ATO pages: not opened. The note rule and the $75 limit are taken from ADR-0140.
- The page was read in source, not opened in a browser. Playwright, mutation runs, full suites and verify.sh were not
  rerun.
- Histories used one decrease each, on monthly BASs.
