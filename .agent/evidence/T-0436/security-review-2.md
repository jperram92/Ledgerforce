# Security / integrity review — T-0436 (bank reconciliation of a failed Stripe payout)

- Reviewer: claude (security-reviewer role), independent of the builder
- Scope: `git diff 3e7083a2 54c9d392` on `claude/loving-lovelace-nozqpk` (merge 54c9d392; builder head adb7d468; migration renumbered to `packages/db/migrations/0110_bank_book_offset.sql`)
- Date: 2026-12-20

## Verdict: **FAIL** (one Medium finding: a database-guard bypass; no app code path reaches it today)

The core design holds. RLS is ENABLE + FORCE. The grants are column-limited. The insert guard is tight, it locks correctly under READ COMMITTED, it refuses cross-company pairs and it never pairs the same entry twice. Nothing is posted. The 0107 guard widening is clean.

The Medium finding is that `lf_app`'s UPDATE grant on `status` lets it reactivate an undone offset. That skips both the insert guard and the `bank_match_offset` invariant. I reproduced it: the result is an entry that is both statement-matched and paired, and a wrong reconciliation report.

## Findings (ranked)

### M1 — Medium: reactivating an offset by UPDATE (`unmatched` → `matched`) skips every guard
- Where: `packages/db/migrations/0110_bank_book_offset.sql:67`, the grant `UPDATE (status, unmatched_by, unmatched_at) ... TO lf_app`. The guards are BEFORE INSERT only (`:127`, `:149`), and the table has no BEFORE UPDATE trigger. Compare `app.bank_match`, where 0057 `bank_match_unmatch_guard` makes `unmatched` final (`0057_bank_reconciliation.sql:73-76`).
- Exploit, as `lf_app` in its own tenant (reproduced, R3 below):
  1. Undo a pair by setting `status='unmatched'` and `unmatched_at`.
  2. Match the GP-027 entry to a statement line. This is allowed while the pair is inactive.
  3. Run `UPDATE app.bank_book_offset SET status='matched', unmatched_at=NULL, unmatched_by=NULL`. It **succeeds**.
- State afterwards: 1 active `bank_match` and 1 active offset on the same entry. This breaks the invariant that 0110's header (`:18-19`) and the `bank_match_offset` trigger promise. `reconciliationReport` then drops the GP-061 entry from the outstanding book items even though it is a real outstanding item. The report goes `balanced: false`, and the screen shows the wrong item list.
- Reactivating also skips the `+x/−x`, posted-status and source checks. For example, it can bring back an offset that would now be refused.
- Reach: needs SQL as `lf_app`. No module function issues this UPDATE today; the undo is T-0446. But the project's rule is that DB guards re-check "whatever the caller", and the grant exists now.
- T-0446 is not enough on its own. It plans a trigger that refuses an undo under a completed reconciliation or a locked period. It does **not** say that `unmatched` is final.
- Fix (forward-only migration): add a BEFORE UPDATE OF status trigger on `app.bank_book_offset` that refuses `OLD.status = 'unmatched'` (same as 0057), plus a DB test as `lf_app`. Either fold it into T-0446 explicitly, or revoke the `status` UPDATE grant until T-0446 lands.

### L1 — Low: an offset covered by a completed reconciliation can be undone today
- Where: `0110:67`. No update trigger refuses it.
- Reproduced (R4): `completeReconciliation(novB)`, then the undo UPDATE succeeds.
- The report stays balanced because the pair nets to zero, so the effect on the money figures is limited. Still, a completed reconciliation's item set can change after the fact.
- Already planned in T-0446 (`.agent/backlog/T-0446.md`). It is listed here because the grant shipped before its guard.

### L2 — Low: `reconcileFailedPayoutPair` checks no permission inside the module
- Where: `packages/modules/bank/src/matching.ts` (`reconcileFailedPayoutPair`, end of file).
- `by` is only FK-checked against the tenant's `app_user` (`0110:46`).
- No API route exists yet (`git grep` in `apps/` finds none), so nothing is exposed.
- T-0447 must add the permission and step-up on `POST /bank/accounts/:id/failed-payouts/:payoutId/reconcile`. Its card already says so.

### L3 — Low / info: `PAYOUT_FAILED` is enforced in the module only (TOCTOU)
- Where: `matching.ts`, in `acceptSuggestion`'s `stripe_payout` failure check.
- The failure lookup does not lock against a failure being posted at the same time, and no DB guard enforces "line date < failed_on". A GP-027 entry could therefore be matched to a later deposit if the failure posts mid-transaction.
- The outcome is recoverable: the pair is later refused with `ALREADY_MATCHED`, and the user unmatches. Fine as defence-in-depth; noted for completeness.

### I1 — Info: as-of filtering in `reconciliation.ts`
- `reconciliation.ts:250-257` removes a paired entry only when both entries are dated on or before as-of, and only for this bank account's active offsets.
- While the guard invariant holds, the pair nets to exactly 0 on the GL account. Removing both can therefore never hide a non-zero outstanding amount. A GP-027 whose GP-061 falls after as-of stays an item; the test covers this.
- It uses the offset's *current* status, not its status at as-of. That matches the existing `bank_match` treatment, so it is a design choice, not a defect.
- It can only hide a real item through M1, which the R3 report shows.

## Focus checklist

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | `app.bank_book_offset` RLS ENABLE + FORCE, `tenant_isolation` USING + WITH CHECK | pass | `0110:61-65`; catalogue: `relrowsecurity=t, relforcerowsecurity=t`, owner `lf_migrator` |
| 2 | `lf_app` grants: SELECT/INSERT; UPDATE only on `status`, `unmatched_by`, `unmatched_at`; no DELETE | pass | `0110:66-67`; relacl `lf_app=ar`; column ACLs only on those 3 columns |
| 3 | UPDATE cannot rewrite the pair or tenant | pass | test `SS-PLAT-424` (debit_entry_id → 42501); R2 (`tenant_id` → 42501) |
| 4 | UPDATE cannot reactivate a pair without re-checking | **fail** | M1 / R3 |
| 5 | Insert guard: own failure's posted GP-027/GP-061 pair, same tenant and company, unmatched, +x/−x on the bank GL account | pass | `0110:85-123`: failure and payout both filtered on `company_id`; composite FKs `(tenant_id, company_id, *)` `:43-45`; `debit_net > 0 AND debit_net + credit_net = 0` on the bank account's `gl_account_id`; `e.status='posted'`; active `bank_match` refused |
| 6 | Cross-tenant pairing | pass | guard returns early for a foreign `tenant_id`, then RLS WITH CHECK refuses; `rls.db.test.ts` runs 8 cross-tenant cases for `app.bank_book_offset`, all green |
| 7 | Cross-company pairing | pass | `x.company_id`, `p.company_id` = `NEW.company_id`; FKs on bank account and both entries carry `company_id` |
| 8 | Same entry paired twice | pass | partial unique indexes per debit, credit and source (`:53-58`); the sign check stops one entry being debit in one pair and credit in another |
| 9 | Races | pass (READ COMMITTED) | both entries take advisory xact locks in least/greatest order (`:89-90`); `bank_match_offset_guard` takes the same key (`:138`) and fires after `bank_match_guard`; each plpgsql statement takes a fresh snapshot after the wait. App transactions are READ COMMITTED (the only REPEATABLE READ is `packages/db/src/ops/backup.ts`, read-only). `bank_entry_lock_key` hashes, so a collision only over-serialises. |
| 10 | `bank_match_offset` trigger: can a paired entry still be matched? | **fail via M1 only** | INSERT path refused (test `SS-PLAT-422`); reactivating a `bank_match` is blocked by 0057; reactivating an offset is not (M1) |
| 11 | 0107 guard widened by CREATE OR REPLACE | pass | identical to 0107 apart from the extra `WHEN 'stripe_payout_failure'` (tenant- and company-scoped, `entry_id` bound); `SET search_path = pg_catalog, pg_temp` kept; `prosecdef=false`; owner `lf_migrator`; no new grants. The new functions are likewise SECURITY INVOKER with the search_path pinned. |
| 12 | `reconcileFailedPayoutPair`: tenant scoping | pass | relies on RLS (`lf_app`, no BYPASSRLS, confirmed in catalogue); bank account read via `bankAccount()` under RLS; failure filtered on `company_id`; DB guard re-checks |
| 13 | `reconcileFailedPayoutPair`: idempotency | pass | locks the bank account FOR UPDATE; replay returns `replayed: true` with no second row or audit; a concurrent second insert is serialised by the row lock, with the unique index as backstop |
| 14 | `reconcileFailedPayoutPair`: audit row | pass | `audit.audit_log` `bank.failed_payout_pair_reconciled` with actor, entity and entry ids, no PII; test asserts exactly 1 row per tenant |
| 15 | `reconcileFailedPayoutPair` posts nothing | pass | writes only `bank_book_offset`, `bank_match_entry_suggestion` (dismissal) and `audit_log`; test asserts `countEntries` unchanged |
| 16 | `acceptSuggestion` `PAYOUT_FAILED` | pass (L3 note) | refuses when `failed_on <= line.posted_on`; covered by `SS-PLAT-423` |
| 17 | Stale-suggestion dismissal across tenants | pass | `dismissStaleEntrySuggestions` UPDATE is filtered by `bank_account_id`, and the RLS USING clause on `bank_match_entry_suggestion` limits it to the current tenant; subqueries also run under RLS |
| 18 | No ledger writes outside the posting engine | pass | no `journal_*` / `account_balance` writes in product code; the only direct writes are in the superuser test seed in `cross-tenant.ts`, lint-annotated per DL-0189 |
| 19 | `reconciliation.ts` as-of filter | pass (I1) | see I1 |
| 20 | Secrets / logs | pass | no secrets, `.env` or new logging in the diff |
| 21 | Dependencies | pass | no `package.json` changes; `pnpm audit --prod`: "No known vulnerabilities found" |

## What I ran

All tests ran in a throw-away worktree of 54c9d392 using the local initdb harness (`LF_TEST_DB_MODE=local`, no docker). The worktree was removed afterwards and the main checkout was not touched.

```
git fetch origin claude/loving-lovelace-nozqpk
git diff 3e7083a2 54c9d392            # + git show of 0056, 0057, 0060, 0107, 0108, 0110
git worktree add <scratch>/rr436 54c9d392 && pnpm install --offline
LF_TEST_DB_MODE=local npx vitest run --project db packages/db/src/rls.db.test.ts \
    packages/modules/bank/src/stripe-payout-failure-recon.db.test.ts      # 2 files, 1123 tests passed
npx vitest run --project unit packages/modules/bank                       # 5 files, 73 tests passed
pnpm audit --prod                                                         # No known vulnerabilities found
# Adversarial scratch test (scratch worktree only, not committed): copy of the T-0436 db test + probes
LF_TEST_DB_MODE=local npx vitest run --project db --silent=false zz-secreview.db.test.ts   # 14 passed
git worktree remove --force <scratch>/rr436 && git worktree prune
```

Probe output:
- **R1 catalogue**: the guard functions and `bank_entry_lock_key` have `prosecdef=false`, `proconfig=[search_path=pg_catalog, pg_temp]` and owner `lf_migrator`. Table `relrowsecurity=t`, `relforcerowsecurity=t`, acl `{lf_migrator=arwdDxt, lf_app=ar}`; column ACLs `lf_app=w` on `status`, `unmatched_by`, `unmatched_at`. Neither `lf_app` nor `lf_migrator` has BYPASSRLS or superuser.
- **R2**: `UPDATE ... SET tenant_id = gen_random_uuid()` as `lf_app` was refused with 42501.
- **R4**: after `completeReconciliation(novB)`, the undo UPDATE gave "NONE (undo succeeded)". The report afterwards is still balanced.
- **R3**: matching GP-027(B) to the +700 line and then reactivating the offset gave "NONE (bypass succeeded)". State: `{"matches":"1","offsets":"1"}`. The report lists GP-061(B) as outstanding: **false**; `balanced: false`.

## Required to clear
- M1: a forward migration with a BEFORE UPDATE OF status trigger on `app.bank_book_offset` that refuses `OLD.status='unmatched'` (as 0057), plus a db test as `lf_app`. Do it now, or put it explicitly into T-0446 and revoke the `status` UPDATE grant until then.
- L1 is covered by T-0446 as planned. L2 is covered by T-0447 (permission and step-up on the route).

---

## Re-review — fix branch `feat/T-0436-offset-update-guard` at a967952f (based on 54c9d392)

### Verdict: **PASS**

M1 and L1 are fixed by `packages/db/migrations/0111_bank_book_offset_update_guard.sql`. All the bypass attempts below were refused. L2 and L3 are recorded on T-0447, and the remaining undo work (module function, error mapping, audit row) is on T-0446.

### What 0111 does (read-only review of `git diff 54c9d392 a967952f`)

| Check | Result | Evidence |
|---|---|---|
| `unmatched` is final | pass | `0111` raises `bank_book_offset_unmatched_final` whenever `OLD.status='unmatched'`, on any UPDATE, including a no-op or a change to the undo columns only |
| The only allowed change is matched → unmatched with by and at set | pass | after the no-op return, it refuses anything with `NEW.status <> 'unmatched'` or a NULL `unmatched_by` / `unmatched_at` (`bank_book_offset_transition`) |
| Every other column is immutable | pass | a row comparison covers all 10 non-undo columns: id, tenant_id, company_id, bank_account_id, source_kind, source_id, debit_entry_id, credit_entry_id, matched_by, matched_at. With the 3 undo columns that is all 13 columns of the table. The trigger is `BEFORE UPDATE` on every column (tgtype 19, tgattr empty), not `OF status`, so it applies to the owner and superuser as well as lf_app. |
| Undo refused under a completed reconciliation of the later entry date | pass | `max(as_of)` of the bank account's completed reconciliations `>= greatest(entry dates)`. This uses the same date the report uses to leave the pair out (both entries dated ≤ as-of) |
| Undo refused in a hard-locked period of the later entry date | pass | same pattern as 0018: `pg_advisory_xact_lock_shared(app.period_lock_key(per.id))`, then the status is re-read after taking the lock |
| SECURITY INVOKER, search_path pinned | pass | catalogue: `prosecdef=false`, `proconfig=[search_path=pg_catalog, pg_temp]`, owner `lf_migrator`, no ACL changes; no grants changed in 0111 |
| Ledger / tenancy | pass | nothing is written; lf_app cannot see other tenants' rows under RLS. `rls.db.test.ts`: 1113 passed |

### Probes run (scratch worktree of a967952f, `LF_TEST_DB_MODE=local`, adversarial test not committed)

| Probe | Result |
|---|---|
| lf_app updates several columns at once, including `debit_entry_id` | 42501 (column not granted) |
| superuser: valid undo plus a changed `bank_account_id` in one statement | 23514 `bank_book_offset_immutable` |
| superuser: valid undo plus a changed `source_id` | 23514 `bank_book_offset_immutable` |
| owner `lf_migrator` with the tenant set: `SET debit_entry_id = credit_entry_id` | 23514 `bank_book_offset_immutable` |
| same value: `SET status='matched'` on an active pair | allowed as a no-op (nothing changes; harmless) |
| `status='matched'` plus `unmatched_by`, or plus `unmatched_at` | 23514 `bank_book_offset_transition` |
| undo with `unmatched_at = NULL` in the same statement | 23514 `bank_book_offset_transition` |
| undo with `unmatched_by = NULL` | 23514 `bank_book_offset_transition` |
| lf_app `ALTER TABLE ... DISABLE TRIGGER` / `DROP TRIGGER` | 42501 (must be owner) |
| lf_app `SET LOCAL session_replication_role = replica` | 42501 (`pg_parameter_acl` has no grant) |
| lf_app `CREATE OR REPLACE FUNCTION`, `ALTER FUNCTION ... SECURITY DEFINER`, `CREATE TABLE app.*` | 42501 (no CREATE on schema `app`, not owner) |
| lf_app valid undo (positive control) | OK; row becomes `unmatched` with by and at set |
| **R3 re-run**: undo, match GP-027(B) to the +700 line, reactivate (as lf_app and as superuser) | 23514 `bank_book_offset_unmatched_final`; final state is 1 match and 0 active offsets |
| R3 follow-up: pair B again with a new row while GP-027 is matched | `ALREADY_MATCHED` (module), with the 0110 insert guard as backstop |
| **R4 re-run**: pair C, complete the novB reconciliation, then undo C | 23514 `bank_book_offset_reconciled`; the pair stays `matched` |
| The builder's own T-0436 db test (14 tests, including the hard-locked period case) | 14 passed |

### Paths to drop or disable the trigger

- lf_app has none, as the probes above show.
- The owner `lf_migrator` *can* `DISABLE TRIGGER`; I checked inside a rolled-back transaction. That is the trusted migration role, and it applies to every guard in the schema.
- Two independent checks refuse such DDL in migrations: the migration runner (`packages/db/src/migrate.ts:129`, which refuses `DISABLE TRIGGER/RULE/RLS`, DROP and so on) and the CI gate (`scripts/agent/lib/gates.ts:94`). I did not change or exercise either.
- Superuser bypass is out of scope.

### Backlog

- **T-0447** "Security notes (T-0436 security review 1, DL-1599)" records L2 (route checks the bank-rec write permission and step-up; 403 and step-up tests) and L3 (a database guard on `app.bank_match` insert refusing a payout's GP-027 against a line dated on or after `failed_on`, taken under the payout's lock; tested as lf_app). Confirmed.
- **T-0446** notes that the database half is done in 0111; the module `undoFailedPayoutPair`, the error mapping and the audit row remain.

### Residual info (not blocking)

- **I2:** the undo trigger and `completeReconciliation` take no common lock. `completeReconciliation` locks only the statement row (`reconciliation.ts`, `statement(..., true)`). An undo that commits while a completion is running could leave the stored item list out of step, but the stored figures are unaffected because the pair nets to 0.
  - The same race already exists for `bank_match` unmatching under 0057.
  - Suggestion for T-0446: `undoFailedPayoutPair` locks the bank account FOR UPDATE, or the statement, as the other bank functions do.
- **I3:** if no fiscal period covers the later entry date, there is no period check. This is the same behaviour as 0018.

### Re-review commands

```
git fetch origin feat/T-0436-offset-update-guard
git diff 54c9d392 a967952f
git worktree add <scratch>/rr436b a967952f && pnpm install --offline
LF_TEST_DB_MODE=local npx vitest run --project db packages/modules/bank/src/stripe-payout-failure-recon.db.test.ts   # 14 passed
LF_TEST_DB_MODE=local npx vitest run --project db --silent=false zz-rereview.db.test.ts                               # probes, 13 passed
LF_TEST_DB_MODE=local npx vitest run --project db packages/db/src/rls.db.test.ts                                     # 1113 passed
git worktree remove --force <scratch>/rr436b && git worktree prune
```

Nothing was committed or pushed, and the main checkout was not touched.
