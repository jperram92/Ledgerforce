# Independent security re-review: T-0474 fixes for V1 and V2

- Reviewer: claude (independent security-reviewer sub-agent, not the builder)
- Diff: `git diff 84301f3d 7540260c` (`feat/T-0474-reconciliation-snapshot`)
- Date: 2026-12-23

## Verdict: **PASS** (1 Low, 3 Info; no Medium or higher)

V1 and V2 are closed. I found no order of commits that completes a wrong balance. One screen-only mismatch remains (N2). It needs direct SQL and stores nothing.

## Findings

### N1. Low (test gap). Three parts of the fix have no test that fails without them
I changed each part and ran the two T-0474 test files:

| Change | Result |
|---|---|
| Re-check disabled | 2 tests fail (import on screen, void during completion) |
| As-of date dropped from the comparison | all 7 pass |
| Limit of 3 reads removed (300) | all 7 pass |
| `l.id` tie-breaker removed | all 7 pass |

- `CONCURRENT_CHANGE` appears in no test. My probes show all three parts work today, but a later edit could remove any of them unnoticed.
- Fix: add a test where the start date moves after each of three reads (refused, nothing stored), and one for the tie order. The as-of comparison is hard to trigger as lf_app, because importing never adds lines to an existing statement; a direct line insert can do it for the screen report.

### N2. Info. On screen, a statement voided mid-report is still shown as imported
- `statement()` reads status and closing balance first, and the snapshot does not re-check the status. When I voided the statement itself between the two reads, the report was returned without that statement's own lines but with its closing balance. A serial read is refused STATEMENT_VOIDED.
- It needs direct SQL (no application code voids statements) and stores nothing. A completion is safe because it locks the row. The module header says these values are "shown as read", so this is disclosed.
- Simple fix: return the status from `hdr` as well, and refuse when it is not `imported`.

### N3. Info. The module header's list is nearly right, with two inaccuracies
- "bank_account of name, status and csv_mapping only" is incomplete: migration 0075 also grants `apca_user_id`, `aba_user_name` and `aba_fi_mnemonic`. None of them feeds the report.
- `app.company.base_currency` is also read earlier and is not listed. lf_app **can** update it (0002:48 grants UPDATE on the whole table; I confirmed the update is accepted). It only decides the UNSUPPORTED_CURRENCY refusal and feeds no figure, so no wrong balance follows.

### N4. Info. The CONCURRENT_CHANGE message shows an internal id
- The user would read: "We could not complete this reconciliation: the statements of bank account 01a2... kept changing while the report was read; try again". It says what to do, but the id means nothing to them; the account name, or no id, would be better.
- When every statement of the account is voided mid-read, the refusal is EMPTY_STATEMENT ("has no lines and no period end"), which is misleading but safe.

## Answers

**1. Races.** I committed a void, an import, and a direct insert of an earlier line into another statement, after each of the first four queries of a completion. Every completion saw a difference equal to a serial read just before or just after the event. A void during the screen report also gave a full serial view. The builder's tests cover the original V1 cases: the import on screen, and the void that used to complete, now NOT_BALANCED with nothing stored. For the exception on screen, see N2.

**2. Acceptance check: sound.**
- The dates come from the `hdr` CTE in the same SQL statement as the figures, so from the same snapshot. The accepted figures were filtered by exactly the dates that snapshot sees.
- NULL dates: a NULL never equals the filter date, so the snapshot is not accepted and the report is refused. Tested by voiding every statement mid-read.
- Format: both sides use the same `to_char(..., 'YYYY-MM-DD')` on `date` columns, and the parameter is an ISO string. Under four time zones and DateStyle settings there was no false retry (always 2 queries), and the figures equalled the old code.

**3. CONCURRENT_CHANGE.**
- Clean: with three voids during one completion it was refused and no row was stored; afterwards the lock was free and a completion with the right balance succeeded.
- Normal use: practically unreachable. The start date must move between each of three consecutive reads. One or two moves are absorbed. During a completion, imports wait on the account lock, so only direct SQL can cause it.
- Message: by reading the code, it is a 422, and `BankRefusal` shows the text for both the report and the completion (N4 on the wording).

**4. Header list.** True where it matters for the figures; see N3.

**5. V2 closed.** Six statements imported in one transaction (same import time and line number) now list in id order. The other sort keys and figures are unchanged: the small-data comparison with the previous code was identical, and the bank tests pass. I did not repeat the 40,000-row comparison; the SQL changes are the `hdr` read and the extra sort key.

**6. Decision log.** DL-1683 is accurate about the cause, the fix and why it differs from the re-read DL-1681 rejected. The DL-1681 pointer names the superseded sentence. One slip: it groups importing with voiding as taking no account lock. An import does wait on the account lock during a completion, through its foreign key; the comment in `completeReconciliation` repeats this. The mistake is on the safe side.

**7. Re-check disabled.** Confirmed: 2 tests fail (see N1).

## What I ran
In a detached worktree at 7540260c with the local initdb harness (`LF_TEST_DB_MODE=local`):
- a temporary probe: races, exhaustion, NULL dates, time zones, ties, base currency;
- the four code changes in N1, each restored afterwards;
- `npx vitest run --project db --project api-db packages/modules/bank apps/api/src/bank`: 16 files, 128 tests passed.

The worktree is removed and nothing was committed.

## Not checked
- Full verify.sh.
- The CONCURRENT_CHANGE message in a running browser or through HTTP.
- Performance: I read the builder's figures in DL-1683 and did not repeat them.
- PostgreSQL 17 against 16 differences.
