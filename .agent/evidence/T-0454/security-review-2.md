# Independent security re-review: T-0454 review fixes

- Reviewer: claude (independent security-reviewer sub-agent, not the builder)
- Diff: `git diff 42c0d048 ba63ba51` (`fix/T-0454-review-findings`)
- Date: 2026-12-22

## Verdict: **PASS** (1 Low that pre-dates T-0454, 2 Info; no Medium or higher)

F1 and F2 are closed. F3 is correctly recorded and carded. One follow-up card is needed, for R1.

## Findings

### R1. Low (pre-existing, now reproduced). A journal posted during a completion can still make an untied statement complete
- Where: `build()` in `packages/modules/bank/src/reconciliation.ts` reads the book balance first and the outstanding book items two statements later. Postings take no bank-account lock, so FOR UPDATE does not stop them.
- Reproduced with the real `completeReconciliation` and the real payout posting. The closing balance entered was 300.00 too low. Run serially it is NOT_BALANCED (difference -300.0000), both before and after the posting. With a +300.00 entry on the bank GL account posted between the queries, the report is `balanced: true` and the row is inserted. Its stored book balance (1151.0000) omits the new entry, while its outstanding total includes it.
- Condition: a posting of amount a, dated between the account's first line and as-of, and a statement out by exactly -a. More often (by reasoning) the race gives a correct statement a spurious NOT_BALANCED.
- Why Low: it needs an exact amount and a window of milliseconds; the user types the closing balance anyway, so nobody gains a privilege; the ledger stays correct; no tenant impact. It is not caused by T-0454. The effect lasts, though: 0115 now makes the row permanent until a reopen flow exists.
- **A card is needed.** DL-1642 mentions the gap but no card tracks it, and it calls it "noted by reading only"; it is now reproduced. Suggested fix: read balance, lines and items in one SQL statement (one snapshot). An account lock cannot fix it without making every posting take that lock. Not a blocker for this merge.
- Until then, the new comment in `completeReconciliation` ("a statement that does not tie can never read as balanced") is true for matches only.

### R2. Info. Rows and statuses around a completed reconciliation that lf_app can still write directly
- `INSERT` of a new row with `status='reopened'` for a completed statement is accepted. It covers nothing and changes nothing, but it is false history. The reopen flow should refuse it.
- `UPDATE app.bank_statement SET status='voided'` is accepted on a reconciled statement. The covered line still cannot be unmatched afterwards (tested). Pre-existing.

### R3. Info. DL-1640 has no pointer to DL-1658
- DL-1658 supersedes DL-1640 in part, but DL-1640 carries no "Superseded by" note, which is the log's convention.

## Answers

**1. F1: closed, no new deadlock found.** The 300.00 race is now refused NOT_BALANCED, and the match waits and then proceeds. Interleavings run, none with a deadlock:
- a match holding its line, entry and account foreign-key locks, a completion queued behind it, then a second match in the same transaction;
- the same, then an unmatch in the same transaction (a lock upgrade on the account row);
- a completion open, and a match holding its line and entry locks waiting for the account.

The completion takes account, then statement, then only foreign-key locks of its own insert. It never waits for a line, entry, payout or period lock, so there is no cycle.

**2. Torn read from a posting: yes, it can.** See R1: Low, pre-existing, card needed.

**3. F2: closed. No bypass found as lf_app.**

| Attempt | Result |
|---|---|
| DELETE, TRUNCATE, MERGE ... DELETE | 42501 |
| INSERT ... ON CONFLICT DO UPDATE (on id, and on the partial unique index) | 23514 `bank_reconciliation_immutable` |
| MERGE ... UPDATE, UPDATE ... FROM, UPDATE in a CTE | 23514 |
| One granted column only (`reopened_by`) | 23514 |
| Figures or `as_of` | 42501 |
| Second completed row for the statement | 23505 |
| REPEATABLE READ and SERIALIZABLE, through ON CONFLICT and MERGE | 25000 `bank_read_committed` |
| `session_replication_role`, DISABLE TRIGGER | 42501 |
| Changing the isolation level mid-transaction | 25001 |
| Moving a line's date; deleting or moving a match | 42501 |
| Unmatching a covered line, also after voiding the statement | 23514 `bank_match_reconciled` |

- Child rows: no table has a foreign key to `bank_reconciliation`.
- Trigger order: right. The table has one BEFORE INSERT trigger (0114) and one BEFORE UPDATE trigger (0115), so they never compete. ON CONFLICT fires both and takes the same account lock.
- Function: SECURITY INVOKER, VOLATILE, search_path pinned, owned by lf_migrator.
- Existing callers: none break. No code in packages, apps, scripts or tests updates the table except the new test. The API reads it and inserts through `completeReconciliation`. The consequence to know is that a wrong completion cannot be undone until a reopen flow exists; DL-1657 says so.

**4. F3: correct.** DL-1658 now states that any failure posted after the match leaves it, including on a line dated after `failed_on`. T-0466 covers the case I reproduced (arrival 05/11, line 08/11, failure 06/11), including repeat deliveries and the same-day exclusion, with no automatic unmatch. SS-PLAT-465 pins today's behaviour.

## What I ran
In a detached worktree at ba63ba51 with the local initdb harness (`LF_TEST_DB_MODE=local`):
- a temporary probe on the review fixture; results above;
- `npx vitest run --project db --project api-db packages/modules/bank apps/api/src/bank packages/db/src/rls.db.test.ts packages/db/src/migrate.db.test.ts`: 16 files, 1241 tests passed.

The worktree is removed and nothing was committed.

## Not checked
- Full verify.sh (the commit says the coordinator runs it).
- The builder's mutation runs, not repeated.
- PostgreSQL 17 against 16 differences.
- Lock waits under load: imports, bank-account edits and matches now queue behind an open completion, as they did before T-0454.
- Stripe connector tests, not re-run this round.
