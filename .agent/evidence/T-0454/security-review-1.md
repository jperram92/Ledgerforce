# Independent security review: T-0454 (bank-account and payout locks in the database)

- Reviewer: claude (independent security-reviewer sub-agent, not the builder)
- Diff: `git diff 42fab6db 992b6642` (`feat/T-0454-bank-locks`)
- Date: 2026-12-22

## Verdict: **PASS** (3 Low, 3 Info; no Medium or higher)

The locks work as designed for unmatch, undo and completion INSERT. L1, L3, L4 and I2 are closed for the paths they named; I1 is validly recorded; L2 is recorded, but its stated reason is factually wrong.

F1 is a regression introduced by this diff and has a small fix. I recommend fixing it before merge. Its Low rating is a judgement: it needs a wrong closing balance of exactly one match's amount plus a race of milliseconds.

## Findings

### F1. Low (regression). A completion no longer excludes match inserts, so a statement that does not tie can be completed
- Where: `packages/modules/bank/src/reconciliation.ts:427` (`lockBankAccount`, now FOR NO KEY UPDATE), used by `completeReconciliation`. `build()` in the same file reads the book balance, the unmatched lines and the outstanding book items in three separate READ COMMITTED statements.
- Cause: the old FOR UPDATE conflicted with the FOR KEY SHARE taken by a `bank_match` insert's foreign-key check, so no match could commit during a completion. FOR NO KEY UPDATE does not conflict. DL-1639 considers only locker against locker.
- Scenario, reproduced through the real `completeReconciliation`: the true closing balance is 951.00 and the user enters 1251.00 (out by 300.00). A match of the 300.00 line commits after the lines query and before the book-items query. The report has `balanced: true, difference 0.0000` and the reconciliation row is inserted. Run serially, the same call is refused NOT_BALANCED (difference 300.0000).
- Control: with `lockBankAccount` back on FOR UPDATE, the match insert blocks and the completion is refused NOT_BALANCED.
- More common effect (by reasoning): a correct statement gets a spurious NOT_BALANCED when a match lands in that window.
- Impact: a false completed reconciliation, which then locks its lines; no reopen flow exists. No ledger or tenant impact. The closing balance is typed by the user anyway, so nobody gains a privilege. A similar torn read already exists for a journal posted between the queries (by reading, not run).
- Fix: use FOR UPDATE for the completion only, or read the report from one snapshot (a single SQL statement). With FOR UPDATE restored in `lockBankAccount` (completion, unmatch, undo), all 8 tests in `bank-locks.db.test.ts` still pass, including the I2 deadlock test. Add a test for this interleaving.

### F2. Low (pre-existing since 0057, left open). An UPDATE of `bank_reconciliation.status` skips the new lock, the isolation check and every guard
- Where: `0114_bank_account_locks.sql:104` fires on INSERT only. `0057_bank_reconciliation.sql:59` grants lf_app UPDATE (status, reopened_*). The table has no UPDATE trigger.
- Reproduced as lf_app:
  1. In one transaction: reopen, unmatch a covered line, set the row back to `completed` with the reopened_* columns NULL. All succeed. The end state is a completed reconciliation covering an unmatched line, with no trace of the reopening on the row.
  2. Concurrently: with an unmatch open on a reopened reconciliation, `UPDATE ... status='completed'` does not wait, and both commit.
  3. The UPDATE is also accepted under REPEATABLE READ. The 0114 header (lines 22-26) and DL-1640 say writes to this table are refused there, which is not true for UPDATE.
- Rating: same end state and same need for a direct SQL caller as the earlier L3 (Low). No application code updates this column, and lf_app can already insert a completion with any figures that satisfy the CHECK. The T-0436 M1 finding (reactivating an offset) was a similar gap rated Medium, but it was in that change's own new table.
- Fix: a BEFORE UPDATE trigger that takes the account lock, requires READ COMMITTED and makes `reopened` final (a new completion is a new row). Do this at the latest with the reopen flow. Until then, correct the header and DL-1640.

### F3. Low. DL-1640 (L2) rests on a wrong premise: the surviving match is not limited to the failure date
- DL-1640 says the case is "reachable only when Stripe's failure date equals the deposit date". That ignores a failure that is ingested late (delayed webhook, or the sweep).
- Reproduced: payout with arrival 05/11, its GP-027 matched to a line dated 08/11, then a failure with `failed_on` 06/11 is processed. The failure posts and the match stays active on a line dated two days **after** the failure. RQ-0251 Q4 says such a line cannot come from that payout.
- Impact: a wrong match stands with no flag. It is not hidden: the GP-061 stays an outstanding item, and a person can unmatch unless the line is already covered by a completed reconciliation.
- "New matches only" is still a defensible rule. Fix: supersede DL-1640 with the correct reachability, and card a Sync issue for `failed_on < posted_on`, where the "the money may really have arrived" argument does not hold.

### I1. Info. Direct SQL and rolling-deploy deadlocks (detected, no bad state)
- PostgreSQL locks the target row before BEFORE UPDATE triggers fire, so a direct unmatch or undo takes row then account, while the module takes account then row. Reproduced: `unmatchLine` succeeds and the direct UPDATE gets 40P01. DL-1638 admits this. The 0114 header's "no path takes them the other way round" should say "no module path".
- During a rolling deploy the old `unmatchLine` (line, then the trigger's account lock) can deadlock the same way (by reasoning).

### I2. Info. The payout key is not tenant-scoped
- `app.stripe_payout_lock_key` hashes only the payout id, as before. Two tenants holding the same payout id would serialise on it. The guard only locks a payout found in the caller's own tenant, and any database role can take any advisory key directly, so 0114 adds no new denial-of-service route.

### I3. Info. READ UNCOMMITTED is refused too
- PostgreSQL runs it as READ COMMITTED, but the setting reads `read uncommitted`. This is a harmless false refusal; no caller uses it.

## Answers

**1. Earlier findings**

| Finding | Result |
|---|---|
| L1 | Closed. One SQL key function, used by the guard and by the connector's `lockPayout`; the test drives the connector's own function |
| L2 | Recorded, but the reason is wrong (F3) |
| L3 | Closed for unmatch, undo and completion INSERT; the status UPDATE path is open (F2) |
| L4 | Closed for match and offset insert, unmatch, undo and completion INSERT; not for `bank_reconciliation` UPDATE (F2) |
| I1 | Validly recorded. Reconcile is idempotent by state, needs bank.reconcile and step-up, and returns ids the bank.read report already shows |
| I2 | Closed for the reported pair (test passes); the lock-mode change caused F1 |

**2. Bad states by direct SQL.** Yes, through F2.
- Refused or serialised: an unmatch after a completion (`bank_match_reconciled`); a completion against an open unmatch (it waits); an unmatch or undo against an open completion (they wait).
- An undone pair cannot be reactivated (0111). A match insert during an uncommitted undo still sees the active pair and is refused (by reading 0110).
- Allowed: inserting a new match on a line already covered by a completion. 0057 restricts only unmatching, so this is existing design. Also allowed: setting `bank_statement_line.status` alone to `unmatched` on a matched, covered line. The match itself stays active and the report reads `bank_match`, so no figure changes. Both pre-date this diff.

**3. Lock modes.** FOR NO KEY UPDATE conflicts with itself and with FOR UPDATE, so lockers exclude each other. It no longer excludes foreign-key inserts of matches (F1) or statements. For module code I found no new inversion between account, line, entry, payout and period locks. An accept against a matching run can still cross on line and entry locks, as before this diff (by reading).

**4. Trigger order.** Confirmed from the catalogue: `bank_match_account_lock` before `bank_match_unmatch_guard`, `bank_book_offset_account_lock` before `bank_book_offset_update_guard`, and both `_0_read_committed` triggers first on INSERT. The guards are VOLATILE plpgsql, so each statement takes a fresh snapshot after the wait. The wait-then-refuse test passes through `unmatchLine`, whose own check refuses first; the direct-SQL tests prove the wait, not the refusal after it.

**5. New functions.** All are SECURITY INVOKER, owned by lf_migrator, with `search_path=pg_catalog, pg_temp` and default PUBLIC EXECUTE (harmless here). With tenant A's account row locked, tenant B's attempts returned in under 10 ms without waiting: own tenant_id gives 23503, A's tenant_id gives 42501, UPDATE affects 0 rows. No cross-tenant lock or timing probe found.

**6. Isolation.** No existing caller breaks. The only REPEATABLE READ use in packages, apps and scripts is the read-only backup (`packages/db/src/ops/backup.ts:67,87`). `withTenant` relies on the server default rather than setting the level; I found no `default_transaction_isolation` override in the repo. If an operator set one, bank writes would fail closed.

**7. Rolling deploy.** The re-created 0112 guard differs only in the lock line and its comment. The new key equals the old expression, so old and new code share the payout lock. Old FOR UPDATE and new FOR NO KEY UPDATE conflict. The migration must run before the new connector, which calls the new function.

## Role checklist

| Check | Result |
|---|---|
| Tenant isolation | pass (no new table; RLS probes above) |
| Roles | pass |
| Money-movement controls | pass (no permission or step-up change) |
| Secrets | pass (none in the code, migration or docs diff I read) |
| Input and transport | pass (no route change) |
| Ledger | pass (no ledger write) |
| Dependencies | pass (none added; `pnpm audit --prod`: no known vulnerabilities) |
| Logs | pass (no new logging) |

## What I ran
In a detached worktree at 992b6642 with the local initdb harness (`LF_TEST_DB_MODE=local`):
- `npx vitest run --project db --project api-db packages/modules/bank apps/api/src/bank packages/connectors/stripe/src/payout packages/connectors/stripe/src/stripe-payout packages/db/src/rls.db.test.ts packages/db/src/search-path.db.test.ts`: 20 files, 1266 tests passed.
- Two temporary probe files (`zz-probe`, `zz-late`) on the T-0454 fixture: catalogue, torn read, both completion orders, reopen and recomplete, deadlock, cross-tenant, late failure. Results are quoted above. The torn read was timed with a Kysely result plugin that pauses between the real queries.
- `lockBankAccount` switched to FOR UPDATE: the torn-read probe is refused, and `bank-locks.db.test.ts` passes 8 of 8.
- `pnpm audit --prod`.

The worktree is removed. The main checkout was not edited and nothing was committed.

## Not checked
- Full verify.sh; the card says a clean full run is still owed.
- A real two-version rolling deploy; judged from code, key equality and lock modes.
- PostgreSQL 17 against 16 differences; only the harness version was run.
- Load or lock-wait timeouts when a completion is held open for long.
- The card's mutation runs: read, not repeated.
- The evidence files in the diff, other than `mutation.txt`, were not read.
- The merge renumbering of migration 0114/0115.
