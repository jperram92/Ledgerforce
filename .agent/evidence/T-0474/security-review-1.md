# Independent security review: T-0474 (reconciliation report from one snapshot)

- Reviewer: claude (independent security-reviewer sub-agent, not the builder)
- Diff: `git diff bdf700fc 84301f3d` (`feat/T-0474-reconciliation-snapshot`)
- Date: 2026-12-23

## Verdict: **FAIL**, on the criterion "a wrong balance can still be completed"

The highest finding is Low. The posting race and the match race are both closed. One input, the report's start date, is still read by an earlier query, and I completed an untied statement through it. That needs direct SQL as lf_app: no application code voids a statement. If direct-SQL paths are out of scope for the criterion, this would be a PASS with one Low. The fix is one predicate, and I tested it.

## Findings

### V1. Low, but meets the FAIL criterion. The start date comes from a different snapshot, so a statement void can still make an untied statement complete
- Where: `packages/modules/bank/src/reconciliation.ts`. `statement()` computes `start_date` (first line of all imported statements of the account). `build()` passes it to `snapshot()`, which uses it in `e.entry_date BETWEEN ${startDate} AND ${asOf}`. The `lines` part re-reads `s.status = 'imported'` in the new snapshot.
- Cause: the completion locks the account row and its **own** statement. `UPDATE app.bank_statement SET status='voided'` on **another** statement of the account takes neither lock, and lf_app holds that grant (0013:137).
- Reproduced with the real `completeReconciliation`: the account's earliest statement (one line) is voided between the locked `statement()` read and `snapshot()`. The voided line is left out, but the book items are still counted from the old start date.

| Run | Result |
|---|---|
| Serial, before the void | NOT_BALANCED, difference -1.0000 |
| Void during the completion | `balanced: true`, reconciliation row inserted |
| Serial, after the void | NOT_BALANCED, difference -100.0000 |

- Same cause, reachable through the app, screen only: `reconciliationReport` takes no lock. A statement import with earlier lines that commits between its two reads showed a difference of 8045.00, where the true value was 8050.00 before and 8735.00 after. Nothing is stored, and a reload corrects it. A completion is not exposed to imports, because the import waits on the account lock.
- By reading, not run: a direct lf_app INSERT of an earlier line into another existing statement also takes no account lock and would move the start date the same way.
- Why Low: a completion needs a direct SQL caller, exact amounts and a window of milliseconds. It pre-dates this change. It matters because 0115 makes the stored row permanent, and because AC-2 and DL-1681 say every figure comes from one snapshot.
- Fix, tested: compute the start date inside the statement, for example `e.entry_date >= (SELECT min(posted_on) ... WHERE status = 'imported')`. With it the void race is refused NOT_BALANCED, both screen races agree with a serial read, and the figures and lists still equal the old code at 40,000 rows. Return the start date from the same query too, so the displayed `startDate` agrees. Add the void race as a test.
- DL-1681 needs correcting: it says the header read depends on "the statement row, which the completion has locked". The start date depends on every statement of the account.

### V2. Info (pre-existing). Line order has no final tie-breaker
- Lines sort by date, `imported_at`, line number. Two statements with the same `imported_at` (its default is the transaction time, so two statements imported in one transaction could share it) can tie. In my synthetic data with such ties, old and new code returned the same lines in a different order; with distinct times the order was identical. Adding `l.id` would make it stable. No figure is affected.

## Answers

**1. Races.** I committed each event after each of the first four queries of the completion (header, account lock, locked header, snapshot) and compared the difference the completion saw with a serial read before and after.

| Event | Result |
|---|---|
| Posting | consistent at every point |
| Match, unmatch | consistent; wait once the account is locked |
| Payout failure, reversal | consistent at every point |
| Import of an earlier statement | consistent; waits once the account is locked |
| Void of the statement itself (rolled back) | consistent; waits once the statement is locked |
| Void of another statement | **inconsistent** between the locked header and the snapshot (V1) |

The two original 300.00 races are covered by SS-PLAT-486 (posting) and SS-PLAT-463 (match). Both pass, and a completion is refused NOT_BALANCED.

**2. Is every figure in the one statement?** Book balance, lines, items and failed payouts: yes. Nothing is queried after it except the insert, which uses those figures. No volatile function is involved. Read before it:
- as-of, closing balance, status and existing reconciliation: safe, since the own statement and the account are locked;
- GL account: safe, since the account row is locked and lf_app has no update grant on that column;
- start date: not safe (V1).

**3. Lock wait before the snapshot.** Yes. The account lock is its own earlier statement, and the header is re-read after it. With a match open first, the completion waited, and its snapshot then showed the line as matched.

**4. Same figures and order.** Yes, apart from the V2 ties. I ran the old and new code on the same data at 4,000 and 40,000 entries and compared the full reports:
- the data had NULL and empty text, NULL entry numbers, mixed-case and accented entry numbers, negative and zero amounts, 0.0001, 99999999999.1234, drafts, reversed entries, undone matches and offsets, and a voided statement;
- failed-payout pairs (3 open, 1 reconciled) were also identical.

Money stays exact: `numeric::text` in SQL, then `Money.of(string)`. The only number is the row position.

**5. Scoping.** No predicate was lost; the four queries are carried over unchanged apart from the moved ORDER BY. The comparison data included a second tenant, another company and a second bank account; the results matched the old code. Tenant isolation still rests on RLS, as before.

**6. Performance.** Plausible. Median of 10 runs, old against new: 53 and 49 ms at 4,000 rows; 490 and 450 ms, then 577 and 568 ms, at 40,000. One run with the V1 fix gave 564 and 664 ms on a shared machine; the builder should measure that again.

## What I ran
In a detached worktree at 84301f3d with the local initdb harness (`LF_TEST_DB_MODE=local`):
- temporary probes for the races, the lock wait, the old-against-new comparison and the V1 fix;
- `npx vitest run --project db --project api-db packages/modules/bank apps/api/src/bank`: 15 files, 125 tests passed.

The bulk comparison rows were inserted by the test superuser with triggers off, in the throwaway database only. The worktree is removed and nothing was committed.

## Not checked
- Full verify.sh, and the builder's mutation runs.
- PostgreSQL 17 against 16 differences.
- Accounts above 40,000 rows, or performance on a cold cache.
