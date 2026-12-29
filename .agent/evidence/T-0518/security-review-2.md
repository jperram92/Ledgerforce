# Security review T-0518, round 2: mutating routes with their own transactions

**Verdict: PASS.** No Critical, High or Medium. 1 Low, 3 Info. L7 is closed.
Head 9c3d27c6 (DL-1855, ADR-0108 addendum). Reviewer: claude, not the builder. Date 2026-12-28.
Scope: only the four `apps/api/src/tenancy` files and their use in connect and check.

## Findings

### L1 (Low, not reachable today): the "audited" flag is set before the commit
`apps/api/src/tenancy/tenant.interceptor.ts`, `runOwnTransactions` (`recordAudit`).
- `audited = true` is set when the row is written, not when the run commits. A future handler that catches a failed run and still answers success would pass the check with no audit row.
- The check runs after the handler. If a run has committed a change without a row, the caller gets 500 but the change stays.
- Connect and check are safe: each has one writing run, the audit row is its last write, and every caught error is thrown again.
- Fix (not tried): set the flag only after the run that recorded the row has committed. State in ADR-0108 that every writing run must record. Do this before a third route joins the list.

### Info
- **I1.** The allow-list compares class and method names. A second controller class with the same name and a `connect` method passes `ownTransactionsMisuse` (shown). It takes a code change; the pinned test would show a duplicate entry, but only for classes in `API_CONTROLLERS`. Comparing the handler function itself would close it.
- **I2.** Two equal connects at once: one 201, the other 409 "This certificate was replaced while it was being checked", although it is now connected. Nothing wrong is saved, and a retry answers 200. Looking for the replay again before answering 409 would be kinder.
- **I3.** The Idempotency-Key of connect and check is required but not stored. Connect replays by key pair and details; two equal checks both sign in and both are audited. That is harmless.

## Answers
1. **Access checks: none can be skipped.** The interceptor checks first, and every run repeats session, permission and step-up in its own tenant transaction. I made each change during the exchange:

   | Change during connect | Answer | Saved |
   |---|---|---|
   | session revoked | 401 `session_expired` | nothing |
   | role removed | 401 `session_expired` | nothing |
   | step-up older than 300 s | 401 `step_up_required`, audited | nothing |
   | user disabled | 401 `unauthenticated` | nothing |

   In each case the key pair stayed pending. A session revoked during check: 401, no audit row for the check. Check from another site: 403. Check without the permission: 403, audited. Unknown company: 404. The tenant is fixed by the verified session for all runs.
2. **Audit: row and change commit together.** With a COMMIT made to fail, both routes answered 500, with no audit row; connect left no connection. With the client gone during the exchange, the connection and one audit row were saved. No committed change without a row in these two routes; the general weakness is L1. A second `record` in one request is refused.
3. **Allow-list: safe enough.** A subclass is refused, because its class name differs. Same name: I1. `@SoD` and ALL routes are refused (code read; `@SoD` also in the builder's test).
4. **Two transactions: sound.** Two equal connects made one connection and one audit row. A crash before the last run leaves only a pending key pair, because the earlier runs only read (code read, not a killed process). After the commit, a retry answers 200 with the same connection.
5. **L7: closed.** With a pool of **one** connection and six checks waiting on a 2.5 s endpoint, a GET answered in 7 ms and 29 ms (two runs), and all six checks then succeeded. The resolver only parses the cookie or token. Access checks and the audit row use the run's own transaction, and nested runs are refused.

## What I ran
- Connection routes and `apps/api/src/tenancy` (api-db): 33 passed in 4 files.
- My probe (api-db): passed. In its first runs the "role removed" step failed on a database rule in my own SQL; I corrected it and ran it again. The results above are from the valid run.
- The unit run for `apps/api/src/tenancy` printed no result, so I do not count it.

Probe: `/tmp/claude-0/s/154804194945/scratchpad/secrev-t0518/probes/r2-probe.ts`; output: `r2.txt` and `r2b.txt` one folder up.

## Not checked
The other fixes (L1 to L6 of round 1), the open gap in L3, a real Salesforce org, the full `verify.sh`.
