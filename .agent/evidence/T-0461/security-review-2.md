# Security re-review: T-0461 fixes

- Reviewer: claude, independent security-reviewer role; did not build T-0461
- Head `3491905c`, previous review `221575b4`

## Verdict: PASS

No Critical, High or Medium findings. One Low, four Info. The earlier Lows 2 and 4 are closed. Low 1
no longer loses the Sync issue, but its 1 h cap does not work on real dead letters. Low 3 is described
correctly and carded.

## Findings

### L-1 (Low): the 1 h retry cap is not applied to real dead letters, so a Sync issue can arrive days late
- Where: `packages/outbox/src/queue.ts:44` (`retryDelayMax`), DL-1659, SS-PLAT-466, the ADR correction.
- Cause: when pg-boss 12.37.1 moves a failed job to its dead-letter queue, the `dlq_jobs` INSERT in
  its `plans.js` (line 3009) copies retry_limit, retry_backoff and retry_delay but not
  retry_delay_max. The job gets NULL, and the backoff keeps doubling.
- Reproduced through the real path (handler fails permanently, `startOutboxWorker` dead-letters it):
  `retry_limit 20, retry_delay 30, retry_backoff true, retry_delay_max null`. With the pool full I set
  the retry count forward: the wait after the attempt at count 9 was 5.1 h, and at count 13 it was
  126 h.
- Scenario: a long database or pool outage. After it ends, the next attempt can be about as far away
  again as the outage lasted. A half-day outage can hide a failed Stripe refund send for another half
  day or more. Short outages recover within minutes.
- Why the tests miss it: `dead-letter-policy.db.test.ts` uses `owner.send`, which does copy the cap.
- Fix: use a policy pg-boss does copy, for example `retryBackoff: false`, `retryDelay: 300`,
  `retryLimit: 288` (24 h). Test it by dead-lettering a real delivery. Correct "capped at 1 h" and
  "about 14 h" in DL-1659, the register and the ADR.

### I-1 (Info): a dead letter that finally fails is kept 7 days, not the queue's retention
`queue.ts:38` says it is kept "for the queue's retention" (400 days). Finished jobs follow
`deletion_seconds`, which is 604800 (7 days) on the queue and the job. Set `deleteAfterSeconds` or
correct the comment.

### I-2 (Info): the stated gap in `ctx.read` is slightly wider than the comment
`packages/outbox/src/deliver.ts:23` says SQL that "commits twice or more on its own" is not guarded.
One explicit COMMIT is enough: `COMMIT`, then a tenant setting and an INSERT sent as one statement
batch, which PostgreSQL commits by itself. Reproduced: `ctx.read` failed with
`PrepareTransactionEndedError`, but the row stayed. Suggested wording: "any write committed after a raw
COMMIT stays, although `ctx.read` then fails". It still needs deliberate code.

### I-3 (Info): a harmless setting change in `prepare` fails permanently
The mark uses `now()::text` (`deliver.ts:174`), which depends on session formatting. A `prepare` that
runs `SET LOCAL TimeZone` is refused as if it had ended the transaction. No current handler does this.
Using `extract(epoch from now())` avoids it.

### I-4 (Info): two points to add to T-0470
- Renditions stored before the new column exists will have no account id. AC-3 sends the email when "no
  account printed", so NULL must not mean both "none printed" and "unknown".
- The API PDF download (`apps/api/src/ar/invoices.controller.ts:261`), which the Salesforce link
  points to, serves the same stored PDF. The card covers only the email; it should say whether the
  download is in scope.

## Answers

**1. Dead-letter queue.** An existing queue gets the policy when `install-queue` runs, through
`updateQueue`. Dead letters already waiting do not: one created under the old policy still had 2
retries and no delay after the upgrade. DL-1659 says so. Survival time: the intended policy is 14 to
15 h. In reality the uncapped backoff spans about 68 to 137 days (calculated from pg-boss's formula),
so loss is very unlikely but late recovery is the cost (L-1). My original scenario, a full pool, now
ends with the dead letter completed and 1 Sync issue recorded.

**2. Loaded sources.** Refused with UNCHECKED_SOURCE before the renderer ran: the hand-built HTML,
spread copy, structuredClone, proxy, `Object.create` child, and a source passed to a second module
copy. The source is frozen, so its HTML cannot be edited. A source loaded and rendered under tenant X
cannot be stored under Y (NOT_FOUND), and Y cannot load X's invoice. The hash comparison now has a
test. The renderer itself is still supplied by the caller, which is the design.

**3. Ending the transaction.**

| Attempt in `prepare` | `ctx.read` | Row committed |
|---|---|---|
| `commitAndContinue` | refused, permanent | no |
| `commitAndContinue`, error swallowed | fails, 25P02 | no |
| COMMIT, BEGIN, write | refused | no |
| COMMIT; BEGIN READ ONLY, no write | refused | nothing written |
| COMMIT AND CHAIN, set read-write, write | refused | no |
| ROLLBACK AND CHAIN | refused | nothing written |
| Batch: write, COMMIT, BEGIN READ ONLY | refused | yes |
| COMMIT, then a self-committing batch | refused | yes (I-2) |

`BEGIN READ ONLY` does not get past the check, because the start time differs. An equal timestamp would
need the server clock to step back to the same microsecond; I did not simulate that. The last two rows
are the remaining gap: the delivery fails and `handle` never runs, but the write stays. The comment is
honest about its kind, with the wording point in I-2.

`packages/db/src/tenant.ts`: normal callers are unaffected. The only product caller is the API tenant
interceptor, in read-write transactions. The check runs in the same batch before COMMIT, so the
no-gap property is kept. A normal commit point still kept the earlier write and rolled back the later
one, and the existing commit-point tests pass.

**4. T-0470 and the ADR correction.** Correct. The cause, reproduction, risk and "not a regression"
match what I saw, and the ADR says the gap is open. See I-4 for two additions.

## What I ran

In a detached worktree at `3491905c`, with the local initdb Postgres harness:
- Targeted db and api-db tests: all of packages/outbox, both invoice-rendition files, queue-admin,
  pool-acquire-timeout, invoice-render-outside-tx, invoice-render-queue, invoice-pdf-job,
  tenant-context, commit-point: 13 files, 70 tests passed
- `tsc --noEmit` for packages/db, packages/outbox, packages/modules/documents, apps/worker: exit 0
- `eslint` on packages/outbox/src, tenant.ts, invoice-rendition.ts: exit 0
- My probe, which prints outcomes rather than asserting them, kept at
  `/tmp/claude-0/s/154804194945/scratchpad/secprobe2-t0461.db.test.ts`; to rerun, copy it to
  `apps/worker/src/zz-secprobe2-t0461.db.test.ts`

The worktree was removed. The main checkout was not edited and nothing was committed.

## Not checked

- Full verify.sh and end-to-end tests
- The builder's recorded RED and mutation outputs
- That every deployment runs `install-queue` on upgrade
- pg-boss's 7-day deletion of failed jobs was read from its code and the stored value, not run
