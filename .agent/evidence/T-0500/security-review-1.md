# Security review T-0500: bank account statement time zone

- Reviewer: claude (security-reviewer, independent of the builder)
- Reviewed: origin/feat/T-0500-bank-timezone at 927b8b0b against eaa81e1d; ADR-0148, DL-1781, DL-1782
- **Verdict: FAIL** (1 Medium, 2 Low, 4 Info). ADR-0148 should stay Proposed until F1 and F2 are fixed.

## Findings

### F1 (Medium): a match the guard refuses can be made under another zone, and correcting the zone reports nothing
Where: packages/modules/bank/src/statement-timezone.ts, `impact()` (`late_after: posted_on > d.after`);
packages/connectors/stripe/src/payout-late-match.ts (`l.posted_on > bank_date`);
Docs/process/release-conditions.md, release query (`l.posted_on > b.bank_date`) and the T-0500 row.

The guard refuses `bank_date <= posted_on`. The change, the handler and the release query look only for
`posted_on > bank_date`. A match made AFTER the failure, on the failure's own bank date, falls between them.

Reproduced (probe A), one user, payout failed 06/11 14:30 UTC, line dated 06/11:
1. Perth: the match is refused (`bank_match_payout_failed`).
2. Change to Sydney: the same match is ALLOWED.
3. Preview of the change back to Perth: `becomeLate: []`, `noLongerLate: []`.
4. Change back: no events. The failure's own handler, run afterwards, also raises nothing.

Who: Owner and Finance Admin hold both `settings.setup.manage` and `bank.reconcile`.
It also happens without intent. An existing Bankwest account has Sydney; a failed payout is matched to the
06/11 line (reviewer case 2); the person then confirms Perth and is told nothing is affected.
What still shows: two zone audit rows, the match row (who and when), and the GP-061 entry, which stays
an outstanding item. Nothing links them or says the match is one the guard refuses.
Before this branch lf_app could not update the zone, so this route is new.

It contradicts ADR-0148 decision 4 ("A change hides nothing"; "Nothing that happened under the old zone
is lost") and the release-conditions text ("earlier cases now appear"). The P7 test pins the gap, citing
DL-1640. That reason (as corrected by DL-1658) covers a match made BEFORE the failure was recorded, when
the money may have arrived and returned. P7's match is made after it.

Suggested fix: also treat a match as affected when `posted_on = bank date after`, it was not so before,
and the match was made after the failure was recorded (`bank_match.matched_at > stripe_payout_failure.received_at`).
Use the same condition in the preview, the change, the handler for `became_late`, and the release query.
Change P7 to expect it, keep a case with the match before the failure (not raised), and add the round trip.

### F2 (Low): the zone change and a matching run deadlock; the ADR says there is no cycle
Where: packages/modules/bank/src/matching.ts:301 (`runMatching` locks the account row, then the guard
takes the zone lock SHARE on insert); statement-timezone.ts `setStatementTimezone` (zone lock EXCLUSIVE,
then the row FOR NO KEY UPDATE); header of 0121 and ADR-0148 decision 5.

Reproduced with the real functions (probe D): the run ended with `40P01 deadlock detected`, the change
committed, and no match was stored. The control without a change matched the line. The probe held the payout lock
to fix the timing; in normal use the window runs from the row lock to the run's first payout match.
Impact: the whole matching run rolls back and has to be repeated. No wrong data. Low for that reason,
but the "no cycle" statement is false. I found no 40P01 handling in apps/api; the HTTP answer was not tested.

Suggested fix: lock the account row first, then the zone lock, then read. I tried this in my worktree (one
line, reverted): probe D then matched and committed both, and statement-timezone.db.test.ts still passed.
Add a test, and correct the ADR and the migration comment.

### F3 (Low): an older worker loses the change's event
Where: packages/outbox/src/deliver.ts (`forTopic`, `deliver`). By reading, not by test: a worker without the
new topic finds no handler and completes the delivery, so the issue is never raised. Release step: deploy
the worker before the API, or change no zone until every worker is new. The release query finds the
`posted_on > bank date` cases afterwards (and F1's once it is fixed).

### Info
- I1: `app.actor_user_id` proves only "some user of the tenant". Direct SQL as lf_app can name any
  user; one with status `disabled` was accepted (probe B). Over HTTP it is always the signed-in user.
  "Attributable whatever path" should be read with that limit.
- I2: a direct SQL update is audited but writes no events, takes no zone lock, and may change an archived
  account. The app has no such path.
- I3: a PUT replayed later with its old zone is applied as a new change; the key is not bound to a body.
  The PUT returns the real lists, so a difference from the preview shows.
- I4: the packages/db/src/schema.ts comment and type still say lf_app updates `statement_timezone_set_by`; it cannot.

## Answers
1. Who may change it: yes, one person can use it to get past the guard, and nothing raises it (F1). With F1
   fixed, a second approver is not needed: it moves no money, and step-up, the audit row and the raised issue
   are enough. With F1 open, the "no second approver" reasoning does not hold.
2. Grant and triggers: sound. A missing or foreign actor is 23514; writing set_by, confirmed_at or bsb is
   42501; another tenant's account is 0 rows. search_path is pinned; the lock-key function is revoked from PUBLIC. See I1, I2.
3. Preview and PUT: tenant and company are checked first; unknown and foreign both give 404; 409 only
   for an archived account of the caller's own company. Every role with settings.read also has bank.read,
   so the preview shows nothing wider. The impact is recomputed under the lock.
4. Lock: the key contains the caller's tenant, so one tenant cannot block another. By reading, payout lock then
   zone lock is consistent, and no open-item lock or T-0482 fence is taken by the change. One real cycle: F2.
5. Outbox: one small event per affected payout, in the change's transaction. The handler works under RLS and
   takes only its own tenant's lock keys. Volume follows the failed, matched payouts whose date moves; not load-tested. Old worker: F3.
6. Changed tests: 42501 to 23514 follows from the intended grant; other columns are still 42501. The
   POST body only gained fields. Those two are not weaker. The new P7 test, however, pins F1.
7. ADR-0148: not yet. Fix F1 and F2, correct decisions 4 and 5, then it can be accepted from the security side.

## Role checklist
| Check | Result |
|---|---|
| Tenant isolation | pass (no new table; the existing policy applies) |
| Roles | pass |
| Money-movement controls | fail (F1: guard bypass) |
| Secrets | pass for the code diff; screenshots not opened |
| Input and transport | pass for the new routes (permission, step-up, key) |
| Ledger writes | pass (none) |
| Dependencies | no package change in the diff; `pnpm audit` not run |
| Logs | pass (no new logging in the code diff) |

## What I ran (detached worktree, local PostgreSQL)
- `vitest --project db`: statement-timezone, payout-bank-date, bank-accounts, payout-bank-date-upgrade, search-path: 50 passed.
- `vitest --project api-db`: bank-accounts-timezone, bank-accounts-settings: 20 passed.
- Probes A to D; the first run of C and D failed because my line did not carry the payout id, fixed and rerun.
  Copy: /tmp/claude-0/s/154804194945/scratchpad/secrev-t0500/probe.test.ts.txt; output: probe.txt, probe2.txt, probe3.txt.

## Not checked
Full verify.sh, web and e2e tests, web code, screenshots, load, a real old worker, the HTTP answer to a deadlock,
the builder's mutation results (not repeated), and whether Bankwest really dates lines in Perth time.
