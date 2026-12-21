# Independent security review: T-0446 and T-0447 (failed-payout pair undo, routes, screen, migration 0112, ADR-0142 amendment 2)

- Reviewer: claude (independent security-reviewer sub-agent, not the builder session)
- Branch: `feat/T-0446-T-0447-failed-payout-pair-ui`, head `8e515fb3`, compared with `git diff 48e33702 8e515fb3`
- Date: 2026-12-21

## Verdict: **PASS** (4 Low and 2 Info findings, no High or Medium)

The server-side controls hold. Both routes need `bank.reconcile` and a fresh 300 s step-up, and these are checked centrally before the handler runs. An API token can never satisfy a step-up. CSRF is enforced by the global middleware. Tenant scoping relies on RLS plus a company check, and nothing leaks across companies. Under READ COMMITTED (which the app uses), the 0112 guard refuses a payout's GP-027 entry for a line on or after `failed_on`, and it serialises against the connector. The new lock order (bank account, then statement) creates no new deadlock cycle.

The Low findings are defence-in-depth gaps. Each one needs a direct `lf_app` caller, an unusual isolation level, a later code change, or a narrow sequence of events. None can move money or cross a tenant. Owners should track L1 (pin the lock key) and L2/L3 (move the lock into the database) as follow-ups, either beside T-0454 or before merge.

## Findings (ranked by severity)

### L1: Low. No test pins the 0112 lock key to the connector's `lockPayout`
- The key appears in two places: `packages/db/migrations/0112_bank_match_payout_failure_guard.sql:43` (`hashtextextended('stripe_payout:' || payout_id, 0)`) and `packages/connectors/stripe/src/payout-webhook.ts:223-226` (`lockPayout`, not exported).
- The only test that touches the key is `packages/modules/bank/src/failed-payout-pair-undo.db.test.ts:330`, and it uses its own **literal copy** of the expression rather than the connector's code. DL-1612 says "the test uses the connector's expression", but it only copies the text.
- What happens if they drift: if either side changes (for example a prefix like `lf.stripe_payout:`), every test stays green. The guard still refuses failures that have already committed. The race protection is silently lost, though: a failure posted while a match is in flight is no longer serialised, which is the TOCTOU from T-0436 L3 again. The result is a GP-027 matched to a deposit on or after the failure date. It can be recovered by unmatching, and no money moves.
- Fix: put the key in one place. Options are a SQL function `app.stripe_payout_lock_key(text)` that both the trigger and `lockPayout` call (as `app.bank_entry_lock_key` does), or an exported `lockPayout` / `payoutLockKey` that the db test drives. Then add a db test where the **connector's** lock function holds the lock and the `bank_match` insert waits.

### L2: Low. A failure recorded **after** a match leaves a match the 0112 guard would refuse
- The guard is `BEFORE INSERT ON app.bank_match` only (`0112:56`). Nothing checks existing matches when the failure is inserted: neither `stripe_payout_failure_guard` (0108) nor `postPayoutFailure` (`payout-webhook.ts:381`).
- Reproduced (probe B): payout S was paid with arrival 2026-11-10. Its GP-027 was matched to the 10/11 line. Stripe then reported the failure with `failed_on` 2026-11-10. The failure **posted**, and the match stayed active (`{"n":1,"failed_on":"2026-11-10"}`). The database now holds a match on a line dated on the failure date, which the guard refuses for new rows.
- Impact: this is an invariant gap, not an authorisation bypass. It is reachable only when Stripe's failure date equals the deposit date (`failedOn = max(failure created date, arrivalDate)`). The pair list stays correct because the GP-027 is not outstanding. The match may actually be right in that case (the money arrived and then returned).
- Fix (choose one and record a DL entry): (a) document in ADR-0142 that the rule only governs new matches and that an earlier match stands, or (b) have the connector flag or refuse, or raise a review task, when a failure posts for a payout whose GP-027 is matched to a line dated on or after `failed_on`.

### L3: Low. The bank-account lock lives only in module code, so a direct `lf_app` UPDATE can undo a pair during a completion
- The lock is taken at `packages/modules/bank/src/reconciliation.ts:423-425`, `:442` and `:574`. The 0111 trigger checks for a completed reconciliation with a plain read (`0111_bank_book_offset_update_guard.sql`, the `SELECT max(r.as_of) ... status = 'completed'` step). It takes no lock that `completeReconciliation` also takes.
- Reproduced (probe D): `completeReconciliation` was held open before commit. In parallel, a direct `lf_app` `UPDATE app.bank_book_offset SET status='unmatched' ...` **did not wait** and succeeded. After both committed, the state was `{"status":"unmatched","recs":1}`. A completed reconciliation (as_of 2026-11-12) now covers a pair (later entry 2026-11-09) that has been undone, which 0111 is meant to forbid. Through the module, the undo waits and is then refused with RECONCILED (SS-PLAT-433 passes).
- Impact: the item list of a completed reconciliation changes after the fact. The pair nets to 0, so no figure changes (same as T-0436 L1). It needs a caller other than `undoFailedPayoutPair` (a compromised `lf_app` or a future code path). DL-1611 records this trade-off openly.
- Fix: take the lock in the database. In `bank_book_offset_update_guard`, lock the bank account row or a per-account advisory key, and take the same key in a BEFORE INSERT trigger on `app.bank_reconciliation`. This should be done together with T-0454 (`unmatchLine` has the same race against 0057).

### L4: Low. A REPEATABLE READ caller can get past the 0112 guard
- The guard relies on READ COMMITTED: each plpgsql statement takes a fresh snapshot after the advisory lock wait (`0112:13-16`). Under REPEATABLE READ or SERIALIZABLE, the statement reuses the transaction snapshot.
- Reproduced (probe C): an `lf_app` transaction set to REPEATABLE READ took its snapshot. The connector then posted payout T's failure (`failed_on` 2026-11-12) and committed. The RR transaction then inserted the T GP-027 → 12/11 line match: **INSERTED**. The READ COMMITTED control with the same insert was refused with `bank_match_payout_failed`.
- Impact: only a direct `lf_app` caller that picks a non-default isolation level can do this. App transactions are READ COMMITTED (`withTenant`), and the 0110 guard has the same property, which the T-0436 review accepted. The result is a wrong match that can be unmatched, and no money moves.
- Fix (optional hardening): in the guard, refuse when `current_setting('transaction_isolation') <> 'read committed'`, or re-read the failure through a locking read. Otherwise, document the READ COMMITTED assumption in the 0112 header and ADR-0142 amendment 2 item 6.

### I1: Info. Idempotency-Key is checked for presence only; replay comes from domain state
- `requireKey` (`bank-rec.controller.ts`, near line 113) only checks that the key is present and at most 200 characters. There is no key store, which is consistent with the other bank-rec writes (unmatch, completion). The key is therefore not bound to a user or a request body, and "replaying another user's key" has no meaning: there is nothing stored to replay.
- Reconcile (`:656-688`): a module replay returns 200 `replayed:true` for **any** authorised user, with no write and no handler audit. Undo (`:695-748`): the latest undone offset returns 200 only if `unmatched_by === actor` (`:741`), and otherwise 409 NOT_MATCHED. Both run behind permission, step-up and the company-ownership check, so the only thing revealed is an offset id in the same company. This is acceptable, but reconcile does not follow the "same user 200, anyone else 409" rule that completion and undo use. Consider aligning it or recording the difference in DL-1613.

### I2: Info. Deadlocks that existed before this change (not introduced here)
- `reconcileFailedPayoutPair` holds the bank-account row (`matching.ts:880`) and then takes the entry advisory locks (0110 guard). `recordMatch` (accept or manual) holds the line row and entry advisory locks, then its `bank_match` insert's FK check takes KEY SHARE on `app.bank_account` (`0056` FK `(tenant_id, company_id, bank_account_id)`), which conflicts with FOR UPDATE. If both target the same entry, PostgreSQL can detect a deadlock and abort one transaction (5xx, retry). Integrity is not at risk. This was in place since T-0436 and `runMatching`.

## Answers to the questions

**1. Migration 0112**
- Other match sources: pass. The guard keys on `journal_entry_id = app.stripe_payout.entry_id` whatever the `source_kind` or `method` (`0112:38-41`), so `journal_entry`/manual, suggestion, rule and auto matches are all covered. A "journal_entry match of GP-027" is refused: the existing SS-PLAT-434 test uses `source_kind 'journal_entry'`. `bank_book_offset` is the intended GP-027/GP-061 pair and is not a statement match. `lf_app` cannot update `bank_match.journal_entry_id`/`statement_line_id`, `bank_statement_line.posted_on` or `stripe_payout.entry_id` (probe A: column UPDATE grants are only status/unmatched_*; `stripe_payout` UPDATE false). An undone `bank_match` cannot be reactivated (0057).
- Failure recorded after the match: not covered (L2). Snapshot under RR: L4.
- Lock key: no test pins it (L1). If the keys drift, the guard stays correct for failures that are already committed, but the race window comes back.
- Catalogue (probe A): `prosecdef=false` (SECURITY INVOKER), `proconfig={search_path=pg_catalog, pg_temp}`, owner `lf_migrator`, default ACL (PUBLIC EXECUTE, which is harmless because a trigger function cannot be called directly). Every table is schema-qualified, and the built-ins come from `pg_catalog`. Triggers run in name order: `bank_match_guard`, `bank_match_offset_guard`, `bank_match_payout_failure_guard`, all enabled. The other-tenant skip (`0112:34`) leaves the refusal to RLS WITH CHECK, as in 0056/0107/0110. No grant was added.

**2. Lock order and the undo**
- No new deadlock cycle. `completeReconciliation` takes bank account → statement and then only inserts `bank_reconciliation`. `undoFailedPayoutPair` takes bank account → offset row → (0111) shared period advisory lock. `recordMatch` takes line → entry/payout advisory locks → KEY SHARE on the bank account, and never waits on anything the undo or completion holds. `unmatchLine` takes line → `bank_match`, with no bank-account or statement lock, so it does not intersect. No module path updates `bank_statement` (no writer found), so no path takes statement → bank account. The `stripe_payout:` lock taken inside the `bank_match` insert does not cycle with the connector either: the connector takes payout lock → posting engine → `stripe_payout_failure` insert, and touches neither bank-account, line nor entry-advisory locks.
- A direct `lf_app` UPDATE skips the module lock. 0111 still refuses an undo once a completion has committed, and it refuses a hard-locked period, a reactivation or any column change. It does not close the race during a completion (L3, reproduced).
- Tenant scoping: pass. The bank account is read under RLS (`reconciliation.ts:569-573`), the failure is filtered by `company_id` of that account, and the offset by `source_id` and `bank_account_id`. Audit: pass. The module writes `audit.audit_log` `bank.failed_payout_pair_undone` (`:624-641`) with the actor, entity and entry ids, and no PII. The route also writes `AuditTrail.describe`.

**3. Routes**
- `@RequirePermission('bank.reconcile')` + `@RequireStepUp(300)` on both handlers. TenantInterceptor checks them before the handler, in the order permission (403) → step-up (401 `step_up_required`, max_age 300) → handler. An API token never satisfies the step-up (`tenant.interceptor.ts`, around line 226). The API db test covers 403 (clerk) and 401 (stale) for both routes.
- Replaying another user's Idempotency-Key: there is no key store to replay. See I1 for the replay semantics.
- 403/409/404 leakage: 403 and 401 come before any lookup. Another company's bank account gives 404 (`owned`) and another tenant's is invisible under RLS (404). A payout of another company gives NOT_FOUND 422 with only the id the caller supplied, the same as an unknown payout. 409 appears only for a pair in the caller's own company and account. No existence leak across companies or tenants.
- CSRF: pass. The global `csrfGuard` (`apps/api/src/security/csrf.ts`) applies to every unsafe cookie-authenticated request, the same as for other mutating routes.

**4. UI**: pass. The Auditor role lacks `bank.reconcile` (`rbac.matrix.test.ts:45`, owner/finance_admin/accountant only), so the server refuses it with 403 whatever the UI shows. `FailedPayoutsRegion.tsx` renders payout ids and entry numbers as React text: there is no `dangerouslySetInnerHTML`, no `href` and no innerHTML. URL segments go through `encodeURIComponent` (`client.ts:261`). Payout ids are constrained by the DB CHECK `^po_[A-Za-z0-9]{8,64}$` and the route's regex. A new Idempotency-Key is generated after every success or error.

**5. E2E fixture**: pass. `tests/e2e/web/bank-rec.spec.ts:197-200` only adds `failed_payout_pairs: []` and `reconciled_pairs: []` to the fake report so that it matches the new response shape. No assertion was changed or removed.

## Checklist (security-reviewer role)

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | no new table; RLS-scoped reads; other-tenant skip in 0112 leaves the refusal to RLS |
| 2 | Roles | pass | guard owned by lf_migrator, SECURITY INVOKER; app runs as lf_app (fixture `tdb.url('lf_app')`) |
| 3 | Money-movement controls | pass | nothing posted; bank.reconcile + step-up 300 s; audited |
| 4 | Secrets | pass | none in the diff; no `.env` read |
| 5 | Input/transport | pass (I1) | CSRF global; uuid and payout-id validation; Idempotency-Key required (presence only, as elsewhere in bank-rec) |
| 6 | Ledger | pass | no ledger writes; offsets/matches only; posted rows untouched |
| 7 | Dependencies | pass | no package changes; `pnpm audit --prod`: "No known vulnerabilities found" |
| 8 | Logs | pass | no new logging; audit rows carry ids only |

## What I ran

```
cd /home/user/Ledgerforce
git fetch origin feat/T-0446-T-0447-failed-payout-pair-ui        # FETCH_HEAD 8e515fb3
git diff 48e33702 8e515fb3 [-- paths]                             # read-only review
git worktree add /tmp/claude-0/s/154804194945/scratchpad/rr446 8e515fb3
cd /tmp/claude-0/s/154804194945/scratchpad/rr446
pnpm install --offline --frozen-lockfile                          # ok
LF_TEST_DB_MODE=local npx vitest run --project db --project api-db \
  packages/modules/bank/src/failed-payout-pair-undo.db.test.ts apps/api/src/bank/failed-payout-pair.db.test.ts
                                                                  # 2 files, 13 tests passed
LF_TEST_DB_MODE=local npx vitest run --project db --project api-db packages/modules/bank apps/api/src/bank
                                                                  # 12 files, 106 tests passed
npx vitest run --project web apps/web/src/bank                    # 8 tests passed
pnpm audit --prod                                                 # No known vulnerabilities found
```

Probes: I wrote a temporary file, `packages/modules/bank/src/zz-secprobe.db.test.ts`, in the worktree only. It reused the T-0446 fixture with its own tenant `...014469` and added payouts S (1.00, arrival 10/11) and T (300.00, arrival 12/11). I ran it with the local initdb harness and deleted it afterwards. Results:
- A catalogue: `prosecdef=false`, `search_path=pg_catalog, pg_temp`, owner `lf_migrator`; trigger order as above; lf_app column UPDATE grants are only `status`/`unmatched_*`; `stripe_payout` UPDATE false.
- B: failure posted after the S GP-027 was matched to the 10/11 line with `failed_on` 10/11. Result: `posted`, match still active (L2).
- C: REPEATABLE READ snapshot taken, then T's failure committed, then the match insert: `INSERTED (bypass under RR)`. READ COMMITTED control: `refused: bank_match_payout_failed` (L4).
- D: direct lf_app offset UPDATE during an open `completeReconciliation`: `settled UPDATED`, final `{"status":"unmatched","recs":1}` (L3).

No dockerd was started. The main checkout was not modified, nothing was committed, and the worktree is removed after this report.
