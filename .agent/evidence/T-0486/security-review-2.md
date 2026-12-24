# Security review: T-0486, T-0472, T-0478

Reviewer: independent security-reviewer (claude), not the builder. This is not the cross-provider (codex) review.
Diff: 7c45723a..5fa76519. Date: 2026-12-23.

**Verdict: PASS.** No Critical, High or Medium. Four Low, four Info.

## Findings

**L1 - `errorLocation` can throw, and the error then leaves no log line.**
`apps/api/src/security/redacting-exception.filter.ts` calls `decodeURIComponent` on a `file://` frame. A malformed `%` throws URIError
(so does a throwing `stack` getter) after the reply is sent. Probe: a route error with such a frame answered 500, the server stayed up, and
nothing was logged; the same route with a normal error logged its line. I found no way for a request to cause it: Node encodes real frames.
Fix: return `[]` on any exception inside `errorLocation`.

**L2 - A forged frame is accepted if the message is cut back to its first line after the stack was built.**
Same function. For message `x\n    at f (<root>/apps/api/src/SECRET_0190.ts:1:1)`, stack read, then `message = 'x'`, the output was
`apps/api/src/SECRET_0190.ts:1`. The unit test covers only a changed message whose header no longer matches. A search of the product code found
no assignment to `.message` or `.stack`; libraries were not searched. It needs an attacker-shaped multi-line message as well.
Also accepted: `apps/./secret/x.ts` (`.` segments). Fix: require the file to exist under the root, or reject the case and document it.

**L3 - RQ-0255 addendum 2 and DL-1722 misstate two answers.**
- Malformed JSON: they say the parser's message names "a position, not the text". For `zz_raw{` the 400 body was
  `Unexpected token 'z', "zz_raw{" is not valid JSON`, a piece of the body. It goes only to the requester; nothing was logged.
- Undecodable parameter: they say 404. On routes that exist (`/users/%E0%A4%A..`, `/periods/%E0%A4%A../reopen-requests`) it is
  400 `Failed to decode param '...'`, nothing logged. The test's path gets a 404, so the decode error itself is untested.
Fix: correct the text by an addendum, and point the test at a real parameter route.

**L4 - A skipped payout night is now visible only at worker start.**
Before, a deployment with no configured worker logged a warning every night. Now it logs at start only, and the job is removed unfailed.
T-0493 covers it; it should be done soon. Mitigation: the sweep is a catch-up for the webhook and looks back 30 days, so a skipped night is
recovered by any later configured run within that window.

**I1 - Start-up conditions changed slightly (question 3).** An invalid mailbox OAuth or private-host setting no longer stops a worker that has no KMS.
No mailbox is polled there, so nothing is exposed. DL-1720 does not mention it.
**I2 - SS-PLAT-518 pins 2 of 9 consumers** (reminders, outbox delivery). The others return nothing today by reading; a later one that returns data would not fail it.
**I3 - `constraint` depends on DDL discipline.** Any name matching the pattern on schema app/audit is printed. A search of the migrations found no constraint
name built at run time.
**I4 - Two other middleware errors are not in the addendum's list or the tests:** a corrupt gzip body (400, message `incorrect header check`) and an aborted upload.
Both logged only the redacted line in my probe.

## Answers

1. **T-0486 AC-1: yes.** `updateQueue` changed only `retention_seconds` (1209600 to 72000) when I compared the whole queue row, leaving out its
   timestamps; retry, expiry and dead letter were unchanged. A job already queued at upgrade keeps its 336 h; new ones get 20 h. A configured worker
   takes any old ones; the sweep is idempotent. Noticeable: see L4.
2. **AC-2: yes**, id and kind only, both pattern-checked. **AC-3: the risk is stated correctly.** By reading, all nine worker consumers complete with
   no data. The outbox worker's completed result has no output; its failure results hold a handler name and UUID, or an error name.
3. **AC-4: same consumers, same order, same conditions**, compared one by one, except I1 and the intended payout change. A bad payout-owner setting now stops
   the worker before any consumer starts, not after most have; that is safer. Handler registration and the shutdown block are the same.
4. **T-0472:** the four cases cover most of it; gaps are in L3 and I4. Reflection is not exploitable: every probed 400, 404, 413 and 415 answer
   was `application/json; charset=utf-8` with `nosniff` and CSP `default-src 'none'`.
5. **T-0478:** newlines, fake frames in a message, CRLF, `..`, eval frames and paths outside the root give no leak; only L2 did. The path is relative, so no
   home directory. Crafted input of 1 to 5 MB took at most 19.4 ms; no runaway backtracking. Source maps: heap 74 MB against 70 MB; about 0.033 to 0.037 ms per
   error against 0.022 to 0.031; first error up to 16 ms. For an uncaught start-up error the output differed only in mapped paths.
6. **SS-PLAT-442:** nothing lost except the nightly log line (L4). The new test is stricter: job waits, never fails, is removed later.

## Role checks

| Check | Result |
|---|---|
| Tenant isolation, roles | pass: no schema, policy or role change in the diff |
| Money movement | pass: sweep logic unchanged; only who consumes the job changed |
| Secrets, logs | pass, with L1 to L3 |
| Input and transport | pass (answer 4) |
| Ledger | pass: no new write path |
| Dependencies | pass: no lockfile change; `pnpm audit --prod`: no known vulnerabilities |

## Runs (detached worktree at 5fa76519)

- `vitest --project api-db --project api-unit apps/api/src/security/`: 16 files, 125 tests passed, including 1 file and 1 test of mine.
- `vitest --project db --project unit` for consumers, job-output, stripe-payout*, inbox-poll-log, stripe-refund*: 11 files, 51 tests passed.
- Upgrade probe (queue row and `keep_until`): passed as in answer 1.
- Mutation, unconfigured worker consumes the job again: 3 of 6 tests failed (SS-PLAT-516, 442, 519), as they should. Reverted.
- API built with swc; probes of `errorLocation`, timing, memory and the filter run against `dist` with and without the flag.

## Not checked

verify.sh, the full suites, the container image build (I ran the built `dist` locally instead), real Stripe, third-party code that may rewrite
error messages, and main.ts as a running process.

## Re-review 1 (5fa76519..ee39fb7a, adds T-0493)

Reviewer: claude, not the builder; the cross-provider (codex) review is still needed. Date: 2026-12-24.

**Verdict: PASS.** No Critical, High or Medium. One new Low, four Info. L1 to L4, I1, I2 and I4 of the first review are closed.

### Findings

**R1 (Low) - the payout check gives a wrong answer when it runs 5 minutes or more late.**
`apps/worker/src/stripe-payout-sweep.ts`, `checkStripePayoutSweepClaimed`: the window is the 24 h before the time the check *runs*, not before
its scheduled 16:00. It runs late if the scheduler stops after the 16:00 job is queued, or if the job is retried (10 minutes). Probed on real rows:
- Run at 16:07, last night unclaimed, tonight's job done: **no line** (missed night).
- Run at 16:07, last night done, tonight's job not sent or still waiting: **false line**, dated last night.
Rare, one night at a time, and the 30-day sweep window still recovers the payouts.
Fix: take the window from the check job's own creation time (or the last 16:00 UTC), and test a late run.

**R2 (Info) - the reason given for L2 is partly wrong.** DL-1731 and the code comment say V8 fixes the stack header at construction. On Node 22.23.5,
with and without source maps, it is fixed at the first read of `.stack`. The conclusion (text alone cannot tell the forged frame) is right.
**R3 (Info) - remaining L2 risk.** A cut-back message can still forge a frame that names a real source file and a line inside it. That can mislead a reader but
carries no request data, since the path must exist in the install.
**R4 (Info) - frames naming missing files are each checked on disk, without a limit.** 20,000 forged frames took 283 ms of blocking time. It needs a cut-back
message, so I know no way to reach it. A limit of about 50 frames would end it.
**R5 (Info) - two limits of the check.** A deployment that does not use Stripe payouts logs the line every night, as the old no-op did. A sweep job sent by hand and
claimed hides a scheduled one that retention has already removed.

### Answers

1. **L1: closed.** The whole of `errorLocation` is inside a try/catch that returns `[]`; bad `%` and a throwing `stack` getter are tested through the full line.
2. **L2: closed**, with R2 to R4. Cost: about 0.014 ms per error; the first error reads the file (0.5 ms), later ones use a cache of at most 5,000 counts.
   `..`, `.` and node_modules are refused. A symlink under the root is followed (probed), but only a line count is taken, the printed path stays the one under the root,
   the repository tracks no symlink under `apps` or `packages`, and the image files are root-owned.
3. **L3, I4: closed.** Addendum 3 matches what I measured. The new cases cover the quoted JSON, the real parameter route, corrupt gzip and the aborted upload, and all pass.
4. **T-0493: correct when it runs on time**; not exact in the cases of R1 and R5.

| Case | Result |
|---|---|
| Job still waiting, or removed by retention | line |
| Running, waiting for retry, completed, failed | no line |
| First night after a new install | one line, documented |
| Worker down over 16:05, back later the same night | no line, as the job is then claimed |
| Worker down for the whole day | line |
| Several workers | no effect: the check reads job state only |
| Several schedulers | one check job per occurrence (by reading pg-boss) |
| Scheduler back before 16:05 | correct |
| Scheduler down 16:00 to 16:05 or longer | wrong if the check was already queued (R1); otherwise no check that day |
| Configured, but no payouts | no line, as the job completes |
| Payouts not configured | line every night (R5) |

   The line holds level, event, UTC day and a count. No tenant, payout or amount.
5. **I1: closed.** Mailbox settings are read on every worker before any consumer starts; an invalid one stops it. **I2: closed.** The test runs one job on each of the
   nine queues, compares the set with the queues actually started, and expects no output.

### Runs (detached worktree at ee39fb7a, removed afterwards)

- `vitest --project db --project unit` for consumers*, stripe-payout*, job-output, inbox-poll-log: 9 files, 38 tests passed, including 1 file and 1 test of mine (the check scenarios).
- `vitest --project api-db --project api-unit apps/api/src/security/`: 15 files, 130 tests passed.
- API built with swc; probes of cost, symlink, forged frames and header timing against `dist`.

Not checked: verify.sh, the full suites, the container image, a live scheduler over a real 16:00, and no mutations of my own this time (I read the builder's).
