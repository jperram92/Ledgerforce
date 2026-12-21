# Security review: T-0448 (Stripe payout failure hardening, follow-up to the T-0402 review)

- Reviewer: claude, in the security-reviewer role. Independent of the builder session.
- Branch: `feat/T-0448-stripe-payout-hardening` @ `7ce6ff06`. Reviewed as `git diff 48e33702 7ce6ff06`.
- Date: 2026-12-21
- **Verdict: FAIL** (fix, then recheck). No exploitable vulnerability was found. The ledger and
  tenant isolation hold. The verdict is FAIL because two of the findings this task was meant to
  close are only partly closed, and both were reproduced:
  - **L4:** raw error text still reaches the pg-boss job output, through `cause`. The code comment
    says the opposite.
  - **L3:** "one report per payout, ever" stays silent in the scenario T-0402 exists for: a payout
    that showed paid and then failed.

  Both fixes are a few lines each.

## Checks (role checklist)

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | No new table. The report goes to `app.outbox_event` (RLS ENABLE + FORCE, composite FK `(tenant_id, company_id)`, migration 0024) inside `withTenant(owner.tenantId)`. The pg-boss delivery job holds `{tenantId, eventId}` only (outbox.ts:46). The handler reads under the delivering tenant's RLS. Probe P7: the handler run in another tenant sees no payout (it answers PAYOUT_NOT_POSTED) and no report events. rls.db.test.ts: 1113/1113 pass, including the reseeded `stripe_payout_failure` PREREQUISITE. |
| 2 | Roles | pass | The guard function is owned by `lf_migrator`. `prosecdef = false`. `proconfig = {search_path=pg_catalog, pg_temp}`. Every reference is schema-qualified (probe P5). The worker and handler run as lf_app. lf_app has only SELECT and INSERT on stripe_payout, journal_line and stripe_payout_failure. |
| 3 | Money movement | pass (n/a) | No outbound money movement. Stripe is called with GET only. |
| 4 | Secrets | pass | Diff grep for `sk_live`, long `sk_test_`, `rk_live`, `whsec_` and PEM: none. No `.env*` touched. |
| 5 | Input / transport | pass | L1 is closed (see Q1). The webhook signature path is unchanged. |
| 6 | Ledger | pass | No new ledger write path. GP-061 still goes through `post()`. The new trigger only reads. The concurrent post test is committed and kills the "no lock" mutation (mutations.txt M1). |
| 7 | Dependencies | pass | No package or lockfile change. `pnpm audit --prod`: "No known vulnerabilities found". |
| 8 | Logs | **fail (partial)** | Sweep log lines now carry class and code only. The job-failure output still carries the raw text via `cause` (F2). The API webhook path still logs raw text; this predates T-0448 (I-b). |

## Answers to the questions

### Q1. Is L1 closed? Yes.

- `payout-webhook.ts:426` now reads `t.source !== p.id` (strict equality).
- `p.id` is a string matching `^po_[A-Za-z0-9]{8,64}$` (payoutFactsOf).
- `source` comes from `retrieveBalanceTransaction` (client.ts:628-634). An absent source becomes
  `null`. Anything that is not a string or null is refused before it gets here. No `expand` is
  requested.

So each bypass route fails closed:
- **Type confusion:** a number or boolean source is refused.
- **Expanded object:** refused by the client. Even if it got through, `object !== string` is refused.
- **Case:** a case variant is refused, because the comparison is exact and Stripe ids are case-sensitive.
- **Null:** refused.

The transaction id is also bound (`t.id !== id`). SS-PLAT-440 covers the null case.

### Q2. L2 migration guard (0112, to become 0113). Holds.

**Bypass attempts.** All run as lf_app through the engine, against a real GP-027 (Dr 1010 bank /
Cr 1210 clearing, 200.00):

| Probe | Entry | Result |
|---|---|---|
| P1 | Split credit: Dr clearing 200 / Cr bank 150 / Cr bank 50 (passes 0108's total check) | refused, `stripe_payout_failure_lines` |
| P2 | Split debit: Dr clearing 100 / Dr clearing 100 / Cr bank 200 | refused |
| P3 | Four lines, with a self-cancelling 6120 pair | refused |
| Committed tests | Swapped accounts; wrong credit account; failed_on before arrival | all refused |
| P4 | Legitimate GP-061 with the lines in reverse order (Cr bank on line 1) | **accepted**, correctly. The guard does not depend on line order. |

With `amount > 0` (0108 CHECK), no line can satisfy both FILTERs. So `n_lines = 2` with
`n_clearing = 1` and `n_bank = 1` means exactly the GP-061 shape.

**Currency.** The guard compares base `debit` and `credit` only, not `txn_currency`, `txn_amount`
or `fx_rate` (0112:53-58). Only the engine creates entries of this source type, and GP-027/GP-061
are base-currency (the app compares the bank debit with cents/100). So this is not a bypass of the
accounting rule, just an unchecked dimension. It is informational (I-c).

**Concurrency.** Reading the accounts from the payout's own GP-027 entry is sound:
- `app.stripe_payout` is insert-only for lf_app.
- GP-027's lines are frozen once it is posted. `journal_line_immutable` blocks changes, and
  `journal_line_not_chained` blocks new lines on a chained entry.
- The guard runs in the inserting transaction. GP-027 is either already committed or posted
  earlier in the same transaction (the "GP-027 first" path). Both are visible under READ COMMITTED.
- Posting is serialised by the advisory lock, and duplicates are stopped by the UNIQUE constraints.
- SS-PLAT-443 runs that same-transaction path concurrently and passes with the guard active.

**Account derivation.** The guard's "first debit line / last credit line" matches the app's
`lines[0]` / `lines.at(-1)`. The app already refuses any GP-027 whose first line is not the bank
debit, so legitimate input gives the same result.

**search_path, SECURITY INVOKER, grants.** Pinned, invoker, owner lf_migrator (P5). `proacl` is
NULL, the default PUBLIC EXECUTE, which does no harm: a trigger function cannot be called directly.
Trigger order is alphabetical: 0108 `stripe_payout_failure_guard` runs first, then
`stripe_payout_failure_lines_guard`. The tenant early-return matches 0056/0107/0108; RLS WITH CHECK
refuses rows from another tenant.

**Legitimate GP-061.** Not broken. The existing GP-061 contract and sweep suites, including the
payouts with fees, pass with the guard (27/27). So does P4 in reverse order.

### Q3. L3 not-posted Sync issue. Partly closed (F1).

- **Payload.** `{version, stripePayoutId, status, errorClass, errorCode}`.
  - The payout id is regex-checked before publishing.
  - Class and code are re-filtered (`NAME` / `CODE` regexes) in `reportPayoutNotPosted`, so a
    caller cannot slip text in through `errorClass`.
  - No message or stack. The pg-boss job data is ids only.
  - The Sync issue message is rebuilt from the sanitised fields.
  - Pass. Minor residue: `CODE` would accept an identifier-shaped secret if some error ever put
    one in `.code` (I-d).
- **"Once per payout, ever": F1, Low.** See below. An outside party cannot abuse it: reports come
  only from the sweep, for payouts listed from Stripe with the deployment key. But the dedup key
  ignores `status`, so it suppresses a real later problem by design.
- **Read-only handler.**
  - It checks `stripe_payout` exists, and for `failed` also `stripe_payout_failure`, scoped by
    company and RLS.
  - A missing or unknown status is treated as the stricter `failed`.
  - A bad payload gives `INVALID_REPORT` (permanent). `retryable = false` means it dead-letters at
    once.
  - SS-PLAT-442 and the stuck-payout db test cover dead-letter, then Sync issue, then resolve.
  - Mutation M3 is killed.
  - Pass, except for the partial-resolve case in F1.
- **Tenant isolation.** Pass (check 1, P7).

### Q4. L4: raw error text. Not fully closed (F2).

Sweep logs and `PayoutSweepResult.failed` are clean. The job's error message is clean. The
listing-failure error, however, is thrown with `{ cause: error }`
(apps/worker/src/stripe-payout-sweep.ts:98). pg-boss 12.37.1 stores a failed job's error through
`serialize-error` (manager.js `mapCompletionDataArg`), and that keeps `cause`, including its
message and stack.

Probe P8 ran a real job through `startStripePayoutSweepWorker` against a stub answering 400. The
stored `pgboss.job.output` was:

```
{"name":"Error","message":"stripe payout sweep: listing the payouts failed (StripeApiError); the job is retried",
 "cause":{"name":"StripeApiError","message":"stripe request failed (400): RAW-STRIPE-TEXT company 0190-secret amount 123.45",
          "stack":"…/client.ts:727…","status":400,"stripeCode":"parameter_invalid","retryable":true}}
```

The comment on line 95 ("Class and code only: the job error is stored in pg-boss tables, which
have no RLS") is therefore false. The committed test only asserts `.message`. The per-payout path
throws without `cause`, so it is clean.

### Q5. I2 no-op worker and I4 concurrency test. Sound.

- **I2.** It is registered only when the key or the owner is missing (main.ts:213). It completes
  the job and logs a warn line; it touches neither DB nor Stripe. A bad owner value still throws
  at startup (fails closed). Caveat I-e: if replicas run with inconsistent environments, an
  unconfigured replica can take and complete the nightly job, and the sweep silently skips that
  night. That is operational only.
- **I4.** SS-PLAT-443 runs 3 webhook and 3 sweep calls through `Promise.all` on a multi-connection
  pool. It asserts one `payout_failure_posted`, five duplicates, one GP-027, one GP-061, one
  failure row, and one shared GP-027 id. Mutation M1 (no advisory lock) fails it, so it really
  exercises the lock.

### Q6. I1 Connect `account`: deferring to T-0458 is acceptable.

Risk in the meantime:
- Events from a connected account only arrive if the endpoint was created with `connect: true`.
- If one does arrive, the GETs made with the platform key and no `Stripe-Account` header get a
  404. The webhook answers 5xx and Stripe retries until it gives up. Nothing posts.
- The sweep lists platform payouts only, so connected payouts are never reported or posted.
- Payout ids are globally unique, so a connected payout cannot match a platform payout's records.

The remaining exposure is noise and retry load, plus Nest error logs from the 5xx (see I-b).
T-0458's ACs (refuse before any Stripe call; same for refunds; ADR/DL) are the right scope.

## Findings (ranked)

### Low (fix before merge: each closes an AC this task claims)

- **F1. The not-posted dedup ignores status, so a payout that was paid and then failed is never
  reported, and the earlier issue can resolve while GP-061 is still missing.**
  payout-not-posted.ts:76-81 (lookup by company, topic and payout id only); :165.
  1. Night N: paid payout P cannot post (closed period, a transient Stripe 429/5xx on the final
     attempt, an odd GP-027). The `status: paid` report is written.
  2. The cause is fixed. GP-027 posts. The issue is retried and resolves.
  3. Later, Stripe marks P failed and GP-061 is refused every night (for example a failure fee).
  4. On the final attempt, `reportPayoutNotPosted` finds the old event and returns false. No new
     outbox event, no dead letter, so the 0030 re-open never fires.
  5. The only trace is the nightly job failure and the log line, which is exactly the silence L3
     described.

  If the `paid` issue is still open when the failure arrives, retrying it resolves as soon as
  GP-027 exists, even though GP-061 is missing.

  Reproduced: probe P6 got `reportPayoutNotPosted(paid)` returning true, then
  `reportPayoutNotPosted(failed)` returning false, and the `paid` handler succeeds with GP-027 only.
  Transient errors count as "not posted" on the final attempt, which makes this more likely.

  Fix: dedupe on `(payout id, status)`, or "no event of this payout with this status". Add a test.
  Impact is visibility only, with no wrong posting, but the ledger stays short one GP-061 with no
  Sync issue.

- **F2. Raw error text is stored in pg-boss job output through `cause`** (pg-boss tables have no
  RLS). apps/worker/src/stripe-payout-sweep.ts:95-98. Reproduced (P8, above).

  Today's content is a Stripe API message capped at 300 characters plus a stack trace. It does not
  hold tenant data, which is why this is Low. But the stated invariant is false, and the comment
  claims it.

  Fix: drop `cause`, or replace it with a sanitised summary. Assert on the stored job output, for
  example through `serializeError(err)` or `getJobById(...).output`, not only on `.message`.

### Informational

- **I-a.** `errorSummary` reads `errorCode` or `code`, but `StripeApiError` keeps its code in
  `stripeCode` (client.ts:56). Stripe failures therefore show up as `StripeApiError` with no code,
  in the job message, log lines and the Sync issue. Consider mapping `stripeCode` after the same
  `CODE` regex.
- **I-b (predates T-0448).** The payout webhook rethrows unexpected errors
  (stripe-webhook.controller.ts:96). The API has no global exception filter or redacting logger,
  so Nest's default filter logs `message` and `stack`. Guard and Stripe text (company UUIDs,
  amounts) reach the API log. AC-4 only covered the sweep, but if L4's intent is "no raw error
  text in logs", this path still has it. Candidate for a small card.
- **I-c.** The 0112 guard does not check `txn_currency`, `txn_amount` or `fx_rate` of the two
  lines. Defence in depth only (engine-only source type, base-currency GP-027/GP-061).
- **I-d.** `CODE` (`^[A-Za-z0-9_]{1,64}$`) would let through a secret shaped like an identifier if
  some error ever put one in `.code`. No current error does.
- **I-e.** If replicas run with inconsistent environments, the I2 no-op worker can take the
  nightly sweep from a configured replica. Worth a line in the deployment docs, or a check that
  every worker has the same Stripe configuration.
- **I-f.** The migration header already says `-- 0113` while the file is `0112_…`. The renumber at
  merge must keep the `COMMENT ON FUNCTION` text ("(0113)") in step (as I3 in T-0402).
- **I-g.** The dedup lookup (`payload->>'stripePayoutId'`) has no index and no lock. Two reporters
  running at once could write two events. Harmless (one job, batchSize 1); noted only.

## Commands run

```
git fetch origin feat/T-0448-stripe-payout-hardening          # FETCH_HEAD = 7ce6ff06
git diff --stat 48e33702 7ce6ff06; git diff 48e33702 7ce6ff06 -- <paths>   # read-only review
git worktree add /tmp/claude-0/s/154804194945/scratchpad/rr448 7ce6ff06
pnpm install --offline --frozen-lockfile
pnpm exec vitest run --project db \
  packages/connectors/stripe/src/stripe-payout-hardening.contract.db.test.ts \
  apps/worker/src/stripe-payout-stuck.db.test.ts \
  packages/connectors/stripe/src/stripe-payout-failure.contract.db.test.ts \
  packages/connectors/stripe/src/stripe-payout-sweep.contract.db.test.ts \
  apps/worker/src/stripe-payout-sweep.db.test.ts                 # 5 files, 27/27 pass (local initdb PG)
pnpm exec vitest run --project unit packages/connectors/stripe   # 5 files, 29/29 pass
pnpm exec vitest run --project db packages/db/src/rls.db.test.ts # 1113/1113 pass
pnpm exec vitest run --project db packages/connectors/stripe/src/zz-secprobe-448.db.test.ts
    # reviewer scratch probes P1-P7 (not committed): 7/7 pass, results above
pnpm exec vitest run --project db apps/worker/src/zz-secprobe-448-worker.db.test.ts
    # probe P8: real pg-boss job, stored output contains cause with the raw Stripe text
node se-probe.mjs        # serialize-error 13.0.2 keeps `cause` (message + stack)
pnpm audit --prod        # No known vulnerabilities found
git diff 48e33702 7ce6ff06 | grep -E 'sk_live|sk_test_…|rk_live|whsec_…|BEGIN …'   # none
git worktree remove --force …/rr448 && git worktree prune      # cleaned up
```

Probe sources are kept in `/tmp/claude-0/s/154804194945/scratchpad/probes/`. No dockerd was
started. Nothing was committed or pushed. The main checkout was not edited.

---

## Re-review (2026-12-21): `feat/T-0448-review-fixes` @ `bf01acd7`, base `c9ad5abe`

**Verdict: PASS.** F1 and F2 are fixed and I verified both with my own probes. No new findings at
Low or above.

### F1: report deduplicated per status. Fixed.

- **Change.** `payout-not-posted.ts` adds `AND payload->>'status' = ${r.status}` to the lookup
  that decides whether a payout was already reported. `r.status` is typed `'paid' | 'failed'` and
  comes from the sweep's listing status, so a payout that was reported `paid` and later fails gets
  its own `failed` report.
- **Re-run of P6, with the expectation flipped to the correct behaviour.**
  - The `paid` report is written: returns true.
  - The `failed` report for the same payout is then also written: returns true (it was false
    before the fix).
  - New committed test SS-PLAT-442 "(payout, status)": paid → true, failed → true, then failed →
    false and paid → false. The published statuses are `['paid','failed']`.
- **Handler posting check.** Each report now checks the posting its own status needs:
  - A `paid` report resolves once GP-027 is posted. That is correct now, because a later failure
    gets its own `failed` event.
  - A `failed` report needs both GP-027 and the failure record. SS-PLAT-440 still asserts that the
    `failed` handler refuses (PAYOUT_NOT_POSTED) while GP-061 is missing.
  - So the partial-resolve case from F1 is gone.
- **Residue (Info).** The lookup is still not atomic and has no index. Two reporters running at
  the same moment could write a duplicate event. That is harmless: there is one nightly job with
  batchSize 1.

### F2: no `cause` in job output. Fixed.

- **Change.** `stripe-payout-sweep.ts:96-102` now throws the class-and-code message without
  `{ cause }`.
- **Re-run of P8.** A real pg-boss job through `startStripePayoutSweepWorker`, against a stub
  answering 400 with `RAW-STRIPE-TEXT company … amount 123.45`. The stored `pgboss.job.output` is
  `{"name":"Error","message":"stripe payout sweep: listing the payouts failed (StripeApiError
  parameter_invalid); the job is retried","stack":"Error: <same message>\n at runStripePayoutSweep
  (…/stripe-payout-sweep.ts:100:11) …"}`.
  - It has no `cause` key.
  - It contains no `RAW-STRIPE-TEXT`, UUID or amount.
- **About the stack.** pg-boss serializes every thrown Error with its own `stack`, so a stack is
  still there. It is only the wrapper's sanitized message plus code locations (file paths and line
  numbers), with no raw error text and no tenant data. Removing it would mean changing pg-boss
  serialization or throwing an object that is not an Error. I don't consider that necessary; noted
  as Info.
- **New committed test.** It runs the same scenario through a real job and asserts on the stored
  output: no raw text, no UUID fragment, no amount, no `"cause"`.

### Other places where `cause` or raw text could reach job output

- **Payout sweep:** clean.
  - The whole `sweepStripePayouts` call sits inside the try/catch in `runStripePayoutSweep`.
  - Per-payout errors are caught and reduced to class and code.
  - Errors while writing a report are caught and logged as class and code.
  - The `failed.length > 0` throw carries only payout ids.
  - The worker loop adds nothing else.
- **Refund sweep** (`apps/worker/src/stripe-refund-sweep.ts`):
  - Per-document errors are collected, and the job throws a count-only message without `cause`
    (line 182).
  - The planning step (`parseTenantJob` and the `withTenant` candidate queries, lines 128-142) runs
    outside any try, so a database error there would reach pgboss.job.output raw. These are plain
    SELECTs, so the message would be a connection or SQL error, not tenant figures.
  - This predates T-0448 and is out of its scope. It fits naturally in T-0459, which already
    covers the refund sweep's I2 twin. **Info.**
  - Also pre-existing: the per-document errors are dropped without being logged. That is about
    visibility, not security.
- **Connector `refund-sweep.ts:139`** rethrows `e` inside `findUnrecordedStripeRefund`. Its caller
  is the worker loop above, which catches it and keeps only a count, so it does not reach job
  output.

### The eslint-disable

`// eslint-disable-next-line preserve-caught-error -- raw cause must not reach pgboss.job.output
(DL-1629)`:
- `preserve-caught-error` is a core ESLint rule; the repo uses ESLint 10.13.
- Removing the comment makes lint fail on that throw ("There is no `cause` attached…"), so the
  directive is needed.
- It covers the next line only and states a reason with a decision reference.
- The config sets `reportUnusedDisableDirectives: 'error'`, so lint will flag the directive if it
  ever becomes stale.
- Dropping the cause is exactly the security fix, so the disable is justified. Lint on both
  changed files is clean.

### `stripeCode` in `errorSummary`

- **Order:** `errorCode` first, then `stripeCode`, then `code`.
- **Filtering:** the result still has to match `^[A-Za-z0-9_]{1,64}$`, so a Stripe-supplied code
  can only ever be a short identifier. Stripe codes (`parameter_invalid`, `resource_missing`) and
  the client's own codes (`unreachable`, `timeout`, `malformed_response`) all fit.
- **Text from `stripeCode`:** none. It is set from `body.error.code` only when that is a string,
  and the message is never read.
- **Precedence:** our own errors keep `errorCode` first, so their codes win.
- **Test:** a unit test covers `StripeApiError` → `parameter_invalid` with sensitive text in the
  message.
- **Effect:** I-a is resolved. Job messages and Sync issues now name the Stripe code.

### Commands (re-review)

```
git fetch origin feat/T-0448-review-fixes                     # FETCH_HEAD = bf01acd7
git diff c9ad5abe bf01acd7 [-- paths]                          # read-only
git worktree add /tmp/claude-0/s/154804194945/scratchpad/rr448b bf01acd7 && pnpm install --offline --frozen-lockfile
pnpm exec vitest run --project db <probes P1-P8 (P6 expectation flipped)> \
  stripe-payout-hardening.contract, stripe-payout-stuck, stripe-payout-failure.contract,
  stripe-payout-sweep.contract, worker stripe-payout-sweep, worker stripe-refund-sweep   # 8 files, 40/40 pass
pnpm exec vitest run --project unit packages/connectors/stripe  # 29/29 pass
pnpm exec eslint apps/worker/src/stripe-payout-sweep.ts packages/connectors/stripe/src/payout-not-posted.ts  # clean
  (with the directive removed temporarily: 1 error preserve-caught-error; file restored with git checkout)
git worktree remove --force …/rr448b && git worktree prune     # cleaned up
```

No dockerd was started. Nothing was committed. The main checkout was not edited.
