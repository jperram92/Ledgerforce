# Security review: T-0479, T-0480 (head 1a2ab984, base bdf700fc)

**Verdict: PASS.** No Medium or higher. Two Low, five Info.
Reviewer: independent claude reviewer, not the builder. This is not a cross-provider (codex) review.

## Findings

### L1 (Low): retention does not remove jobs "before the next fan-out"
`apps/worker/src/stripe-refund-sweep.ts:256-262`, DL-1689, T-0480 card, SS-PLAT-461 row
- pg-boss 12.37.1 deletes at most once per 24 h per queue (`maintenanceIntervalSeconds` default, `boss.js` `#maintain`; the owner options do not override it).
- Probe: with maintenance run at 19.9 h, the job was still there after a supervise pass at 20.1 h.
- So an unclaimed job goes roughly 20 to 44 h after it was sent, depending on when daily maintenance falls. It is gone before the next fan-out only if maintenance runs between 11:35 and 15:35 UTC.
- The SS-PLAT-461 test passes because maintenance has never run on its new queue.
- Impact: up to two jobs per tenant can wait on a keyless deployment. Bounded, never failed, harmless. A stated guarantee is wrong.
- Fix: correct the comment, DL (by a superseding entry), card and register; or set a shorter maintenance interval. Make the test run maintenance once before the 20 h step.

### L2 (Low): skipped sweeps are now almost silent
`stripe-refund-sweep.ts:271-287`, `:106-114`
- Before, a fully keyless deployment logged a warn line for every tenant job, every night. Now it logs only when a worker starts, and the jobs are later deleted without a log line or record.
- Scenario: the API has the Stripe key but no worker does. Weeks after the last restart, nothing in the logs says late-failed or unrecorded refunds are not being checked.
- Partly offset: the start-up `console.warn` remains, and by the comments in `main.ts` a refund send or Stripe re-check without a key becomes a Sync issue.
- The same silence applies if a keyed worker is down past the retention period, though its heartbeat goes stale.
- Fix: have the nightly fan-out log a count of the previous night's jobs still unclaimed.

### Info
- **I1** The wrapper around the refund and payout sweep workers is untested. With the wrapper removed, 11 of 13 SS-PLAT-491 cases fail; those two pass because their inner code already sanitises the injected error. Add a case whose error escapes that inner code.
- **I2** The count is off. DL-1688 says fifteen consumers are wrapped, but lists fourteen; the code has 13 `.work(` calls, one of which serves both outbox queues. The card's fifteenth row is the keyless no-op that T-0480 removed. No live consumer is missing.
- **I3** In SS-PLAT-461 the "still `created` after 20 s" assertion can pass even when something is consuming the queue. In my mutation run it passed and the later "job is gone" assertion caught the fault.
- **I4** Failed jobs no longer store the original stack, and the wrapper logs nothing, so a bare `Error` leaves only queue and class. Same trade-off as T-0478 covers for the API.
- **I5** The payout sweep's failure message stores Stripe payout ids (`po_...`) in job output, which has no RLS. Existing and deliberate; no amounts or names.

## Answers

**1. Consumers and stored text**
- Complete. I searched every tracked .ts, .tsx, .js and .mjs file for `.work(`, and product code for direct `fail`, `fetch`, `complete` and `pgboss.job` use. All 13 call sites are wrapped and no other path settles jobs.
- `JobFailure` messages: I read every construction. They hold fixed text, a field name, counts, payout ids, or class and code.
- Return values: only the outbox workers return data: `{handler, failureId}`, or `{error: <name>}` with the name pattern-checked. A hostile name was reduced to `Error` in my probe.
- Dead letters: pg-boss copies the job's output to `source_output`, so the copy is as safe as the original.
- pg-boss's own text: timeouts and shutdown are fixed strings. If pg-boss's own completion query fails, it stores that raw database error. The wrapper cannot reach this; it concerns pg-boss's statement, not our queries.
- Class and code: strict patterns, no spaces, dashes or dots, so no UUID, email or decimal amount. Stripe supplies some codes. I found no path that puts user text in either.

**2. Retry and dead letter**
- Unchanged. The wrapper rethrows, and pg-boss does not inspect the thrown error to choose retry or dead letter. No queue option changed except retention on the refund sweep jobs.
- `retryable: false` is decided inside `processDelivery`, before the wrapper, and its per-job `deadletter` result is returned as is.
- Observed: a failing sweep job went through three retries and then `failed`, as configured.

**3. Per-document log line**
- Safe: tenant, company and refund ids, a fixed check name, and pattern-checked class and code, JSON-encoded.
- One bad document gives one line per attempt, so at most four a night. A full Stripe outage gives one line per candidate per attempt, with no cap. That is bounded by the number of refund documents and is acceptable.

**4. 20-hour retention**

| Case | Now | Before |
|---|---|---|
| Keyed worker down one night, back within 20 h | job still runs | ran |
| Down longer | job may be deleted unrun; the next fan-out covers the same documents | waited up to 14 days, then ran repeated sweeps |
| Late fan-out | 20 h counts from sending, so no loss | same |
| Waiting for a retry | retries ended after about 100 minutes; the deadline does not move, but is far away | same |
| Backlog longer than 20 h | the last tenants can be skipped that night, and possibly the same ones each night | queue grew, but each job got its turn |

- No work is lost for good in the ordinary cases: each sweep recomputes its candidates (all requested refunds, cancelled ones for 30 days, paid ones for 120 days).
- The backlog case is theoretical: at the 15-minute job limit it needs about 80 tenants all timing out on one worker.
- An all-keyless deployment is much less noticeable than before: see L2.

**5. The replaced SS-PLAT-461 test**
- The new test is at least as strong on the changed behaviour, and SS-PLAT-493 adds the mixed-worker case.
- Changed on purpose: the job completing, and one log line per batch.
- **One assertion is lost:** that the tenant's `app.outbox_event` count is unchanged. The new test passes an outbox that throws, but would not notice if it were called and the error swallowed. With no consumer started the risk is very small. Restore the count check in the new test; it costs a few lines.
- The log check is slightly looser (`objectContaining`), so `retentionSeconds` is not asserted.
- I do not count this as weakening a test to get green: the change is recorded in DL-1689 and the old behaviour was the defect.

**6. Mutations, run by me**

| Mutation | Result |
|---|---|
| Wrapper rethrows the raw error | 11 of 13 SS-PLAT-491 cases fail, showing the sentinel in stored output (see I1) |
| Keyless worker consumes jobs again | both mixed tests fail; the keyed worker swept 5 of 12 |

## What I ran
Detached worktree at 1a2ab984, local initdb PostgreSQL, since removed:
- Unmodified code, worker db tests for job output, refund sweep, payout sweep, outbox, dead letter and batch: 10 files, 51 tests passed.
- The two mutations above, each reverted.
- One temporary probe: retention timing, retry sequence, hostile error names.

## Not checked
- Full `verify.sh`, lint, typecheck and `pnpm audit`. I did not re-run the builder's recorded results.
- The start-up wiring in `main.ts` by execution; no test covers it, I read it.
- A failure of pg-boss's own completion query, and the backlog case, by execution.
- Whether `r.error` in the inbox poll log can carry raw provider text (carded as T-0486).
