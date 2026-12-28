# T-0516 accounting re-review 3

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

Commit 0a84e18c (feat/T-0516-first-company), changes since 30f531af. Builder: Claude. Reviewer: Claude, a separate agent, so this does not satisfy the cross-provider gate. Date: 2026-12-28 (UTC).

## Verdict: PASS, with two minors to change before merge

M3 is closed. n1 to n3 are done.

- **w1. The tick stays when the month changes.** On the page I ticked the box for October 2026 and then changed the month to July 2025. The box was still ticked. After saving October, choosing July 2025 also showed it ticked, and the second save went through with `confirm_earlier_start: true`. The note does show the new day, but the person confirmed another day, and the save cannot be undone. Clear the tick when the month changes and after a save (`TaxSettingsPage.tsx`, the "Applies from" `onChange` and the save's `onSuccess`). Add a page test.
- **w2. A start in a year that does not exist is accepted.** I confirmed `2006-10-01` through the API: 200, `first_from` 2006-10-01. Nothing can be posted there, so the confirmation cannot be true, and a mistyped year is permanent. T-0503's link would then offer periods from 2006. For a save before the first settings date, refuse when no financial year covers the day: "No financial year of this company covers 1 Oct 2006. Add the financial year in Company settings first, or choose a later month." Add an API test.

## 1. M3 on the page and in the API

Tried over HTTP on a real database; today was 28 December 2026.

| Case | Result | Right? |
|---|---|---|
| Settings start 1 January; open the page | "Set from 1 Jan 2027: accrual basis, quarterly BAS. Nothing is in force today.", form filled, month 2027-01 | Yes |
| December probe: save October without confirming | Page sends nothing; API 422 `EARLIER_START_NEEDS_CONFIRMATION`, nothing written | Yes |
| Another basis with October | 422 for the confirmation first; confirmed, 422 `BASIS_CHANGE_REFUSED` naming the first settings date | Yes |
| Another frequency with December | 422; confirmed, saved from December | Yes |
| The same month and values again | 200, nothing changed, no confirmation | Yes |
| A later month after that | 200, no confirmation | Yes |
| A still earlier month | API asks again; the page keeps the old tick | w1 |
| Basis and frequency changed from the first settings date | 200, no confirmation | Yes |
| One row in force, another starting later | Shows only the row in force; `starts_later` is null | Yes, see below |
| October 2006, no financial year | Accepted when confirmed | w2 |

- **A later row while another is in force:** what the page says is true, but a change already saved for a later month cannot be seen there. This is older than T-0516 and no BAS is wrong. An extra line, "From 1 Jan 2027: monthly BAS", would help later; it is not needed for this merge.
- **A quarterly BAS from a month inside a quarter** can still be confirmed. The text names the day, and the BAS screen then says it is part of a quarter. Acceptable.

## 2. The sweep of readers

Complete for the application code: I searched for every use of the table and its readers and found none outside the list. I checked these myself, in code:

1. **Credit-note coding** (`credit-note-bas.ts`): reads the row on the event date. With none, it returns no adjustment code, so the note is netted. Right.
2. **Waiting decreases and earlier-period warnings** (`single-supply-bas.ts`, two places): read every row, without a "today" limit. Right.
3. **Release check T-0510**: reads the row on the allocation date. Right; its first count reads all rows.

The table leaves out the database functions in migration 0122 (the one-basis check, `tax_basis_changed_on`, and the basis stored with a recorded BAS). They read the whole history or the period's first day, so they are right. Add one line so that "every reader" is true.

## 3. n1 to n3 and T-0528's card

- **n1:** done in the BAS text and the set-up note. Clear and correct.
- **n2:** AC-1, AC-2, AC-4 and SS-PLAT-584 now hold the right rule, and AC-2 no longer contradicts AC-4. Two leftovers in the card: the heading and the goal still say "inside its period", and Q1 is still listed as open although it is answered below. Q2 (cash basis) is rightly open.
- **n3:** the known-limits row and card T-0536 are right. Its AC-2, telling the owner when a job's posting is refused, is a good addition.

## 4. Acceptance, accounting side

DL-1844, DL-1849 and ADR-0150 can be accepted. w1 and w2 change neither decision; add w2's refusal to ADR-0150 item 7 when it is built.

## Run and not verified

- Targeted tests: 24 files, 178 tests, all passed. Two probes of mine passed: one over HTTP, one of the page in jsdom.
- Copies: `zz-t516r3b.db.test.ts` and `zz-t516r3c.test.tsx` in `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/`.
- Not run: verify.sh, my own browser tests (I looked at the builder's screenshot of the confirmation at 1440), and the merge with T-0503.
- No new legal point is relied on; no outside source was opened. Nothing was committed and the worktree is removed.
