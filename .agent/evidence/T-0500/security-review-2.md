# Security review T-0500, round 2

- Reviewer: claude (security-reviewer, independent of the builder)
- Reviewed: origin/feat/T-0500-bank-timezone at a62af06e, against 927b8b0b
- **Verdict: PASS** (no Medium or higher; 4 Low, 4 Info)
- Round 1: F1, F2, F3, I1 and I4 are closed. I2 is covered by the recheck except as in L1. I3 is closed except as in N1.

## Findings

### L1 (Low): the nightly recheck stays silent when an older issue exists for the payout, even about another line
Where: packages/connectors/stripe/src/payout-late-match.ts, `recheckPayoutLateMatches` (issue in any status, keyed on the payout only).
- Through the app the new case IS raised: first issue ignored, zone changed away and back, `became_late` event, handler raises (probe B).
- If that event is lost (older worker) or the zone was changed by direct SQL, the recheck finds nothing (probe B).
- The same holds when the old issue was about a line since unmatched, and the payout was then matched to a different line under another zone (probe B2).
The release query lists the case both times.
Suggested fix: ignore only issues created after the current match and the last zone confirmation
(`s.created_at > greatest(m.matched_at, a.statement_timezone_confirmed_at)`). A confirmation then raises an
ignored case once more; if that is unwanted, compare with `matched_at` only and state the limit in the ADR.

### L2 (Low): the recheck does not run while any payout fails to post
Where: apps/worker/src/stripe-payout-sweep.ts, `runStripePayoutSweep`: both failure branches throw before the recheck.
Tested with a failing payout list: the job error was thrown and no recheck was logged, also on the final attempt. The
branch for one payout that cannot be posted throws at the same point (by reading). One such payout therefore
stops the recheck every night until it is fixed or leaves the 30-day window, so "raises any missed case the next
night" is not always true. Suggested fix: run the recheck before throwing, at least on the final attempt.

### L3 (Low): a match that waits behind the failure's posting is recorded as made before it
Where: app.bank_match.matched_at (default evaluated before the guard waits for the payout lock), `app.payout_match_late`.
Reproduced (probe C): under Sydney the failure holds or queues first for the payout lock and a match to the 06/11 line
waits behind it. The guard sees the failure and allows the match (Sydney date 07/11), but `matched_at` is
43 ms earlier than `received_at`. The change to Perth does not list it; the handler, recheck and release query use the same rule.
Low: it needs a wrong zone and a match inside the failure's transaction, normally milliseconds. The person
did act before the failure was recorded.
Suggested fix: in the guard, after the locks, set `NEW.matched_at := clock_timestamp()` for a payout entry.
This also closes N2.

### L4 (Low): the "no issue in any status" rule of the recheck is not tested
Where: packages/modules/bank/src/statement-timezone.db.test.ts, the recheck test. Its nights are in November 2026 but
the event's `created_at` is the real clock, so the 20-hour window alone blocks every later run.
Mutation: I removed the whole issue clause and all 21 tests still passed. The code itself is right: with real
times, none at +19 h, one at +21 h without an issue, none at +60 h with an ignored issue (probe B).
Suggested fix: use times relative to the real clock and add those three cases.

### Info
- N1: `previewed_statement_timezone` compares the zone only. A replay of "Perth to Darwin" is refused while the zone is
  Darwin, but applied after someone sets it back to Perth (probe E). It needs a session and a fresh step-up, is
  audited, and raises its effects. "Never applied as a new change" (ADR decision 2, DL-1804) is too strong; a compare
  with `statement_timezone_confirmed_at` would make it true.
- N2: direct SQL as lf_app can insert a match with a backdated `matched_at`, which is then never called late on the
  failure date (probe D). The app never sends it.
- N3: the same-day issue text with the zone note exceeds 1000 characters and is cut in the last sentence
  ("...record the correction in an open "), losing "or ask your accountant, then ignore this issue with a note".
- N4: ADR-0148 says every change is attributable and "a change hides nothing"; add the limits of L1 to L3 if they are not fixed.

## Answers
1. **F1: closed.** Round trip: refused under Perth, allowed under Sydney, listed and raised on the way back. The
   preview, change, handler, recheck and release query all call `app.payout_match_late`; the guard shares the date
   formula. Archived accounts: the zone can be corrected and the impact is computed the same way (branch test; by reading for matches).
   Second payout: each has one failure and is judged separately (two were listed together in B2). Direct SQL: L1, N2. Match during the failure: L3.
2. **F2: closed.** The change locks row, then zone. `runMatching` locks row, then the guard's zone lock. Accepting a
   suggestion takes the zone lock SHARE and then only a foreign-key KEY SHARE, which the change's row lock allows.
   Completion, unmatch, pair and archive take the row and never the zone lock. The handler takes only zone locks,
   SHARE, in id order. The branch's two-session test passed. No remaining cycle found.
3. **F3: closed, with L1, L2 and L4.** Once per 20 hours holds. Ignored first issue, then a zone change: raised through the
   app; not by the recheck. Scope: one tenant transaction under RLS, filtered by company. A replayed
   event is stopped by the inbox; a second job run by the 20-hour window.
4. **I1 to I4 and grants: good.** Only an active user of the tenant is accepted. The previewed zone is required
   (400), stale is 409; see N1. The three new callable functions are revoked from PUBLIC and granted to lf_app, search_path pinned,
   not SECURITY DEFINER. The only new table grant is still UPDATE (statement_timezone). schema.ts is corrected.
5. **/bank-rec/accounts:** needs `bank.read`: Owner, Finance Admin, Accountant, Auditor, the same roles that hold
   `settings.read`. The new fields are the zone, whether it is confirmed, and the suggestion; not who confirmed it.
6. **Acceptance:** yes, from the security side, ADR-0148 and DL-1781, 1782 and 1803 to 1806 can be accepted. Fix L1 to L4, or
   record them as limits with a card, and correct the wording in N1 and DL-1806. A second approver is not needed.

## What I ran (detached worktree, local PostgreSQL)
- `vitest --project db`: all of packages/modules/bank/src, payout-bank-date-upgrade, search-path, stripe-payout-sweep: 175 passed.
- `vitest --project api-db`: bank-accounts-timezone, bank-accounts-settings, bank-rec: 38 passed.
- Probes A to F and one mutation (survived, L4). Copy of A to E: /tmp/claude-0/s/154804194945/scratchpad/secrev-t0500r2/probe.test.ts.txt;
  output of all: /tmp/claude-0/s/154804194945/scratchpad/secrev-t0500r2/probe.txt.

## Not checked
Full verify.sh, web and e2e, web code, screenshots, load, a real older worker, `pnpm audit` (no package change), the suggested
fixes (not tried), the builder's own mutations (not repeated), and the banking facts.
