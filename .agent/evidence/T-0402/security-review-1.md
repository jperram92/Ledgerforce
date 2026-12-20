# Security review — T-0402 (Stripe payout sweep, payout.failed, GP-061, migration 0108, ADR-0142)

- Reviewer: claude (security-reviewer role, independent of the builder session)
- Branch: `feat/T-0402-payout-sweep-reversal` @ `c1bc9161`; merge-base with origin/main `b68afd9b`
- Date: 2026-12-20
- **Verdict: PASS** (no critical/high/medium findings; 4 low, 4 informational). The
  golden-postings gate (verify gate 4) still FAILs on this branch. That is the correct outcome:
  the GP-061 approval record has to be merged to `main` by the owner (ADR-0047). It is not a
  security defect.

## Checks

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Tenant isolation of `app.stripe_payout_failure` | pass | 0108:70-75 `tenant_id`, ENABLE + FORCE, `tenant_isolation` USING + WITH CHECK; composite FKs `(tenant_id, company_id)` → company, `(tenant_id, stripe_payout_id)` → stripe_payout, `(tenant_id, company_id, entry_id)` → journal_entry. rls.db.test.ts covers the table (1097/1097 pass, with the new PREREQUISITES seed). Probe P5: lf_app insert with another tenant's id → "row-level security" error. |
| 2 | Roles / grants | pass | 0108:75 `GRANT SELECT, INSERT … TO lf_app` only. Probe P5: UPDATE, DELETE, TRUNCATE and `ALTER TABLE … DISABLE TRIGGER` as lf_app all refused. UPDATE/DELETE are also blocked by the `sod_never_changed` trigger. The sweep runs as lf_app through `withTenant` (READ COMMITTED, `set_config(...,true)`), and the schedule is installed as the owner in the scheduler. |
| 3 | Money-movement controls | pass (n/a) | No outbound money movement: the client adds GETs only (`listPayouts`, `retrieveBalanceTransaction`) and never calls a Stripe create. |
| 4 | Secrets | pass | No keys in the diff or fixtures (grep for `sk_live`, `sk_test_…`, `whsec_…`, `rk_live`: none). Errors from `#send` carry status, Stripe code and a Stripe message capped at 300 chars, but never the URL or the bearer header (client.ts ~720-727). The sweep logs payout ids and capped error messages only. |
| 5 | Webhook input / transport | pass | `payout.failed` reaches `processPayoutEvent` only after `verifyStripeSignature` (HMAC, timingSafeEqual, 300 s tolerance). Probe P4: a forged signature and a timestamp 301 s old are both refused before any DB access. A replay inside the tolerance is harmless: idempotency is per payout (see check 6). Livemode is checked against both the event and the deployment mode. |
| 6 | Ledger: posting engine only, no UPDATE/DELETE, single post | pass | GP-061 goes through `post()` with idempotency key `stripe-payout-failure:<po>`, under `pg_advisory_xact_lock(hashtextextended('stripe_payout:<po>'))`. The state is re-read inside the lock (payout-webhook.ts ~336), and `UNIQUE (tenant_id, stripe_payout_id)`, `UNIQUE (tenant_id, failure_balance_transaction)` and `UNIQUE (tenant_id, entry_id)` back it up. Probe P2: 6 concurrent `processPayoutObject` calls (3 webhook, 3 sweep) on an unposted failed payout gave 1 `payout_failure_posted` and 5 `payout_failure_duplicate`; exactly 2 entries (GP-027 + GP-061), 1 failure row, 1 stripe_payout row, and 1 audit row of each kind. No new UPDATE/DELETE path. The audit log is insert-only. |
| 7 | Dependencies | pass | No package.json or lockfile change. `pnpm audit --prod` in the worktree: "No known vulnerabilities found". |
| 8 | Logs | pass | Structured JSON lines (`stripe.payout_sweep_failed`, `stripe.payout_sweep_done`, `stripe.payout_owner_not_configured`). Payout data carries no PII. |

## Focus questions

- **Forged, replayed or mismatched events (DL-1569).** A forged event is refused at the
  signature check. A replay or a sibling event answers `*_duplicate`. The failure balance
  transaction is fetched with the deployment key and checked by `checkedFailure`: type
  `payout_failure`, same currency, amount = net = payout amount, fee 0, no fee_details, source
  null or equal to the payout id. Probe P3: a txn whose source is another payout →
  `INVALID_PAYOUT`, nothing posted. One txn cannot serve two payouts because of the UNIQUE on
  `failure_balance_transaction`. GP-061 also checks that the GP-027 bank debit equals the
  amount (payout-webhook.ts:458-470). See L1 for the remaining gap.
- **Migration 0108.** Both functions pin `search_path = pg_catalog, pg_temp`, and neither is
  SECURITY DEFINER (checked in pg_proc, probe P5). The guard runs as the inserter under RLS. Its
  early `RETURN NEW` when the tenant differs (0108:85) leaves the row to RLS WITH CHECK, which
  refuses it (P5). With no tenant set, `tenant_id` defaults to NULL → NOT NULL violation. The
  guard checks: the payout is the company's own GP-027 record; the entry is a posted
  `payments_stripe_payout_failure` entry of the same company dated `failed_on`; the amount
  equals both the payout amount and the entry total (contract test SS-PLAT-409). The new
  source type is not in any control-account allow-list, so it is refused on all control
  accounts. control-accounts.db.test.ts asserts `2*(3*26-17)` refusals and passes.
- **Sweep tenant isolation.** The owner comes from `stripePayoutOwnerFromEnv`. It requires both
  values or neither, as UUIDs, and lower-cases them; a bad value throws at worker start, so it
  fails closed. The tenant is applied by `withTenant`, and the company by query filters plus
  the composite FKs. Probe P1: owner tenant A with a company of tenant B → throws, nothing
  posted in either tenant. Config can only ever direct postings into the one configured
  (tenant, company). That is the documented single-owner model (DL-1486) and the same trust
  boundary as the existing webhook.
- **Stripe client.** `listPayouts` validates status and window before any request. It stops
  at 10 pages × 100 and refuses anything longer (`too_many_payouts`), so a sweep never runs on
  a partial list. It refuses a non-list body, a non-boolean `has_more`, an item that is not a
  `payout` or lacks a `po_` id, and an empty page with `has_more`. `retrieveBalanceTransaction`
  checks the id regex before building the path (no path injection), requires the shape, and
  requires `id` to match, `created` > 0, and `source` to be a string or null. Requests have a
  30 s deadline, and redirects raise an error.
- **Scheduler and worker failures.** A listing error makes the job throw. A per-payout error is
  recorded, the other payouts still run, then the job throws; pg-boss retries 3 times with
  backoff and the retry is idempotent. The job payload is `{}` and the stored error holds only
  payout ids. See L3 and I2.
- **scripts/agent maxBuffer 256 MiB (lib/git.ts, golden-approvals.ts).** This does not weaken
  ADR-0047. Only the buffer size changes; every check is the same: base-registry trust,
  ancestor commit, a new cited decision, a byte-exact snapshot comparison. Before the change,
  output over 1 MiB caused ENOBUFS → error, so the guard failed closed. Now it reads in full,
  and output over 256 MiB still fails closed (`status` null → code 1 / execFileSync throws).
  The branch edits `golden-approvals.json`, but a record counts only once it is on the base, so
  verify gate 4 correctly FAILs (verify-2.txt). `golden-approvals.test.ts` passes 15/15,
  including the new >1 MiB test.

## Findings (ranked)

### Low

- **L1: `checkedFailure` accepts `source: null`.** payout-webhook.ts:424
  `(t.source !== null && t.source !== p.id)`. Stripe documents `source` for `payout_failure`
  as the payout. Probe P3 confirms that a failure txn with a null source and a matching
  amount, currency and type is accepted. It is hard to exploit: the txn id comes from a
  Stripe-signed or Stripe-listed payout and is fetched with the deployment key, and the UNIQUE
  on the txn id stops reuse across payouts. Still, the DL-1569 binding check is weaker than
  its comment ("about this payout") claims. Recommendation: require `t.source === p.id`, or
  record in RQ-0248 why null must be accepted, and add a test for it.
- **L2: the insert guard does not tie the failure entry to the payout's own GP-027 accounts or
  dates.** 0108:88-110. It checks source type, status, date = `failed_on` and total = amount.
  It does not check that the lines are the GP-027 clearing and bank accounts, or that
  `failed_on >= stripe_payout.arrival_date`. The application enforces both
  (payout-webhook.ts:380 and 458-470), and only the posting engine creates entries of this
  source type, so this is defence in depth only. Consider adding both checks to the guard.
- **L3: one stuck payout fails the nightly job every night, and the webhook answers 5xx for
  it.** payout-sweep.ts:92 and the worker's `runStripePayoutSweep`. A failure txn with a fee
  (Stripe can charge failure fees), a closed period, or an unexpected GP-027 shape throws
  `INVALID_PAYOUT` every time. The webhook keeps answering 5xx for that event until Stripe
  gives up. The sweep fails every night after its retries, and no Sync issue or notice is
  raised. This is integrity and visibility, not confidentiality: no wrong posting results.
  Suggest raising a Sync issue (outbox) after the final retry, or folding it into T-0437.
- **L4: the sweep logs up to 500 chars of raw error text** (payout-sweep.ts:92,97). For
  Postgres errors this can include company UUIDs and amounts from guard messages. That is
  acceptable under the logging policy (no PII), but if a log redactor exists, route this
  through it.

### Informational

- **I1:** Payout events are not checked for `event.account` (Connect). This predates T-0130.
  If the endpoint ever receives connected-account events, the GETs with the platform key would
  404 → 5xx retries; nothing would post wrongly. Worth an explicit `account` refusal later.
- **I2:** The scheduler always installs the `stripe.payouts.sweep` schedule (scheduler.ts:63),
  but the worker only consumes it when the key and owner are set (main.ts:158). On deployments
  without Stripe, unconsumed jobs pile up until pg-boss expiry or retention. Harmless; the
  refund sweep behaves the same way.
- **I3:** The migration header says `-- 0109` while the file is `0108_…` (0108:1). The number
  is reserved for the merge renumber (DL-1570). Cosmetic; make sure the renumber also updates
  the `COMMENT ON FUNCTION`.
- **I4:** No committed test covers concurrent webhook + sweep on the same payout (probe P2
  showed it is correct). Consider adding P2 as a contract test so the lock and the in-lock
  re-read stay covered.

## Commands run

```
git fetch origin feat/T-0402-payout-sweep-reversal          # FETCH_HEAD = c1bc9161
git merge-base FETCH_HEAD origin/main                       # b68afd9b
git diff b68afd9b c1bc9161 [-- paths…]                      # read-only review
git worktree add /tmp/claude-0/s/154804194945/scratchpad/rr402 c1bc9161
pnpm install --offline --frozen-lockfile
pnpm exec vitest run --project db \
  packages/connectors/stripe/src/stripe-payout-failure.contract.db.test.ts \
  packages/connectors/stripe/src/stripe-payout-sweep.contract.db.test.ts \
  apps/worker/src/stripe-payout-sweep.db.test.ts \
  packages/ledger/src/control-accounts.db.test.ts           # 4 files, 19/19 pass (local initdb PG)
pnpm exec vitest run --project db packages/db/src/rls.db.test.ts      # 1097/1097 pass
pnpm exec vitest run --project unit packages/connectors/stripe        # 4 files, 27/27 pass
node --test scripts/agent/test/golden-approvals.test.ts               # 15/15 pass
pnpm exec vitest run --project db packages/connectors/stripe/src/zz-secprobe.db.test.ts
    # reviewer's scratch probes P1-P5 (not committed): 5/5 pass, results above
pnpm audit --prod                                           # No known vulnerabilities found
git worktree remove --force …/rr402 && git worktree prune   # cleaned up
```

No dockerd was started. Nothing was committed or pushed, and the main checkout was not edited.
