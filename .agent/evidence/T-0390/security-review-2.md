# Security review: T-0390 (card T-0439), independent reviewer claude

- Branch `feat/T-0390-invoice-email-stored-pdf`, head `f780d10e`, merge base `b68afd9b` (origin/main)
- Review date 2026-12-20. Read-only review of `git diff b68afd9b f780d10e`. Tests ran in a scratch worktree, which has since been removed.

## Verdict: FAIL (1 Medium; the rest are Low or Info)

No confidentiality or integrity defect. The SMTP secret handling, tenant scoping of the rendition lookup, the size cap and the retry and dead-letter paths all pass.

It fails on one availability control. The per-tenant render fairness (DL-1572, ADR-0136 amendment 3: "at most one per tenant across all workers") is not enforced when the two local render workers fetch at the same time. I reproduced this empirically. Either fix it or amend the documents to say it is best-effort, then re-review.

## Findings by severity

### M-1 (Medium): `groupConcurrency: 1` does not hold under concurrent fetches, so one tenant can take both render slots
- `packages/outbox/src/queue.ts:42` sets `OUTBOX_RENDER_WORK = { localConcurrency: 2, groupConcurrency: 1 }`. The claim is at `queue.ts:38` and in `Docs/adr/0136-…md:203`.
- `apps/worker/src/main.ts:145-151` starts 2 pg-boss workers on `outbox.render`, each with `batchSize 1`.
- pg-boss 12.37.1 enforces `groupConcurrency: 1` with a `NOT EXISTS (active job of same group)` probe inside the fetch statement (`dist/plans.js` around lines 2244-2255). There is no lock on the group. Under READ COMMITTED with `FOR UPDATE SKIP LOCKED`, two fetch statements running together both see no active job for tenant A. Each then claims a different job from A. Only a single fetch statement ranks within its own batch (`group_rn`).
- **Probe.** This was a temporary db test, not committed and since deleted. Each trial queued 2 render jobs for tenant A, then 1 for tenant B, then ran two `fetch(OUTBOX_RENDER_QUEUE, {batchSize:1, groupConcurrency:1})` calls at once from two PgBoss instances. Both slots went to tenant A in **17/40, 14/40 and 22/40** trials.
- **Why the branch's tests miss it.** `apps/worker/src/invoice-render-queue.db.test.ts:292` uses a single fetch with `batchSize: 4`, which takes the ranked path and passes.
- **Impact.** The 2 local workers start together and poll on the same 2 s interval, so concurrent fetches are realistic. With similar render times they can stay in phase. A tenant with a large backlog can then hold both render slots, and other tenants' invoice PDFs and emails wait. That is the M-2 cross-tenant delay this card set out to remove, now on `outbox.render`. Starvation per job is bounded by the render timeout, but across the backlog it is not. No data crosses tenants.
- **Fix options:**
  - (a) Use `localGroupConcurrency: 1` instead. It is tracked in memory in the one compose worker, and the excess is restored before the handler starts. Keep the global form as the target for T-0393 multi-process and record the trade-off.
  - (b) Use one fetcher with `batchSize: 2` and run the batch in parallel.
  - (c) Keep the current setup but amend DL-1572 and the ADR to say "best effort", and add a concurrent-fetch test that documents the bound (at most `localConcurrency` per tenant).
  - In every case, add a test that makes two fetches at once.

### L-1 (Low): the renderer path that skips the cap is still exported
- `packages/modules/email/src/invoice-email.ts:180-185`: `invoiceEmailHandler` still calls `deps.renderer.render(c.html)` directly, with no `checkRenderSize` and no `renderCheckedPdf` (no 10 MB / `%PDF-` check).
- Today nothing calls it in production. `git grep` finds only tests, and the worker uses `storedInvoiceEmailHandler`.
- If it is wired up again, the TOO_LARGE cap is bypassed and the render goes back onto `outbox.deliver`. Recommend marking it deprecated or test-only, or routing it through `checkRenderSize` and `renderCheckedPdf`. A contract test could also forbid it in `apps/`.

### L-2 (Low): no explicit cross-tenant test for the stored-PDF lookup
- `invoice-email.ts:195` `findDocumentRendition(trx, companyId, CUSTOMER_INVOICE, invoiceId)` filters on `company_id` (`invoice-rendition.ts:133`). It runs inside the delivery's `withTenant` transaction, and `app.document_rendition` has RLS ENABLE + FORCE (migration 0103:39-40). So the code is safe.
- What is missing is a regression test where a `documents.invoice_pdf.stored` event in tenant A (or company A2) names tenant B's invoice id and the handler raises `RenditionMissingError` instead of attaching B's PDF. Recommend adding it to `invoice-render-queue.db.test.ts`.

### I-1 (Info): the SMTP URL stays in a module-scope variable for the life of the process
- `apps/worker/src/main.ts:90-95` keeps `smtp` (URL with password) at module scope after building `SmtpSender`. Nodemailer keeps the credentials anyway, so this is no meaningful extra exposure. Node diagnostic reports would show only `LF_SMTP_URL_FILE` (a path) in the environment.
- Optional: build the sender inside a block so the config object goes out of scope.

### I-2 (Info): the pool grows from 4 to 6 while renders hold transactions
- `main.ts:51`. The 2 render deliveries can each hold a connection for up to the render timeout, alongside the deliver, batch, reminder, notice, sync-issue and inbox-poll consumers. This is accepted and documented (amendment 3; T-0438 moves rendering outside the transaction).
- No role connection limit is configured, so the change is safe as an availability matter.

### I-3 (Info): TLS is enforced in code and documented
- `sender.ts:44-48`: `smtps:` gives `secure: true`; plain `smtp:` to a non-loopback host gives `requireTLS: true`. Nodemailer's default `rejectUnauthorized` (true) is never overridden. URL query parameters are ignored, so no TLS options can be injected through the URL.
- Plain text is allowed only to `LOOPBACK` (`sender.ts:34`, including the name `localhost`), which is what ADR-0046 says.
- Documented in `Docs/ops/install.md` ("TLS is required except to a relay on the loopback address") and in `ledgerforce.env.example`.

## Answers to the questions

**Can the SMTP secret leak through logs, errors, process env, compose config output or crash dumps?** No path found.
- **Errors:** `parseSmtpUrl` swallows the WHATWG `TypeError`, which carries its input (`catch {}` with no `cause`) at `sender.ts:97`, and `smtpConfigFromEnv` does the same for the file read at `:125`. `ConfigError` (`packages/db/src/env.ts:12`) carries the message only. Tests check message, `String`, stack, JSON and own properties (`smtp-config.test.ts`). `main.ts` prints only `error.message` and exits.
- **Nodemailer auth errors:** these name the command (`'AUTH ' + method`) and not the base64 credentials (`dist/cjs/smtp-connection/index.js:588,1796`). Delivery failures are recorded per tenant (`outbox-worker.ts`, `withTenant(data.tenantId)`).
- **Process env:** compose gives only `LF_SMTP_URL_FILE=/run/secrets/smtp_url`. The worker has no `env_file`. No other service gets any `LF_SMTP_*` (contract test SS-PLAT-410).
- **Compose config:** I ran `docker compose config` with a secret file holding a sentinel password. Exit 0, the sentinel appeared 0 times, and only the host path of the file was shown.
- **Crash dumps:** environment holds the path only; the URL exists only in heap memory (I-1).
- The secrets directory is mode 700 (`init-secrets.sh:22`), and `.gitignore` ignores everything except `none` and `README.md`.

**Does an empty or partial config fail closed?** Yes.
- Both empty (or the `none` placeholder): `null`, so no email handler and no sender.
- Only one of URL or From set, both URL forms set, an unreadable file, a malformed URL or a non-`smtp(s)` scheme: `ConfigError`, and the worker exits 1 at start.
- A URL that is only whitespace counts as "set" for the both-forms check, so it is refused. Embedded newlines are stripped by WHATWG and end up as an invalid URL, which is refused.

**Can one tenant starve others, or cause another tenant's PDF to be attached?**
- Starvation: partly. Renders no longer block `outbox.deliver` (pass), but the per-tenant slot limit is not atomic (M-1).
- Wrong PDF: no. The rendition lookup is scoped by company and by RLS tenant. The handler ignores `renditionId` in the payload and looks up by the event's own company and invoice. `enqueue` takes the group id from the RLS-checked `outbox_event.tenant_id` (`outbox.ts:53`).

**Can the size cap be bypassed?** Not in the worker path.
- `storeInvoiceRendition` is the only production caller of `renderCheckedPdf`, and it runs `checkRenderSize` first (`invoice-rendition.ts:182`). The result is permanent `TOO_LARGE` (`RenditionError.retryable = false`), so the job is dead-lettered at once.
- The logo is embedded as a data URI and counted in the HTML bytes. It is also capped at upload (512 KiB, 4000 px, `ar/src/logo-clean.ts`), and the renderer is offline with JavaScript disabled and all routes aborted (`documents/src/pdf.ts:157-163`). So the cap cannot be bypassed through external resources.
- The 1,000-line cap equals the database limit, so in practice the HTML byte cap is the one that bites.
- The exported legacy path that skips the cap is L-1.

**Do the retry and dead-letter paths keep tenant isolation?** Yes.
- `outbox.render` uses the same dead-letter queue and options (`routing.test.ts`).
- One-click retry (`sync-issues.ts:353-366`) reads the topic in the caller's tenant transaction. RLS hides other tenants' events, and a missing event raises an error. `retrySyncIssue` takes `tenantId` from the RLS-visible `outbox_event`.
- The group id is that tenant id. The db test checks the retried job lands on `outbox.render` with `group_id = tenant`.
- Delivery failures are written under `withTenant(job.tenantId)`. The event lookup inside `deliver` is RLS-scoped.

**Is SMTP TLS enforced, or at least documented?** Both (I-3).

## Checklist (role file)

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass (test gap L-2) | No new tables. `document_rendition` and `outbox_event` have RLS ENABLE+FORCE (0103:39-40, 0024:61-62). The lookup is company-scoped. |
| 2 | Roles | pass | Worker as lf_app (`createDb`). Queue install via `installOutboxQueues` as owner. Render consumer uses lf_app runtime boss. |
| 3 | Money-movement SoD | n/a | No bank-detail, bill or payment change. |
| 4 | Secrets | pass | File secret, errors without values, sentinel absent from compose config. No `.env*` read. |
| 5 | Input/transport | pass | SMTP TLS required (I-3). No new inbound endpoints. |
| 6 | Ledger | pass | No ledger table writes. `document_rendition` insert-only via `storeInvoiceRendition`. Outbox append-only. |
| 7 | Dependencies | pass | No package.json or lockfile change. `pnpm audit --prod` reported no known vulnerabilities. |
| 8 | Logs | pass | Config errors name variables only. Failure messages name invoice/event ids within the tenant. |
| - | Availability (render fairness) | **fail** | M-1 |

## Commands run
```
git fetch origin feat/T-0390-invoice-email-stored-pdf     # FETCH_HEAD f780d10e
git merge-base FETCH_HEAD origin/main                     # b68afd9b
git diff b68afd9b f780d10e [-- paths]
git worktree add <scratch>/rr390 f780d10e && pnpm install --offline --frozen-lockfile
npx vitest run --project unit packages/modules/email/src/smtp-config.test.ts packages/outbox/src/routing.test.ts \
  packages/modules/documents/src/invoice-rendition.test.ts apps/worker/src/invoice-pdf-job.test.ts infra/test/install-contract.test.ts
  # 5 files, 77 tests passed
npx vitest run --project db apps/worker/src/invoice-render-queue.db.test.ts apps/worker/src/invoice-pdf-job.db.test.ts \
  packages/modules/documents/src/invoice-rendition.db.test.ts apps/worker/src/queue-admin.db.test.ts
  # local initdb PostgreSQL; 4 files, 18 tests passed
npx vitest run --project db apps/worker/src/zz-race-probe.db.test.ts   # temp probe, 3 runs: 17/40, 14/40, 22/40 double slot
pnpm audit --prod                                          # No known vulnerabilities found
docker compose -f infra/compose/compose.yaml --env-file <example + LF_SMTP_URL_SECRET=<sentinel file>> config  # exit 0, sentinel count 0
git worktree remove --force <scratch>/rr390                # probe file deleted first
```
dockerd was not started; compose was checked with `config` only. The main checkout was not edited.

---

## Re-review: head `24c2a137` (diff `f780d10e..24c2a137`), 2026-12-20

### Verdict: PASS

M-1, L-1 and L-2 are resolved. There are no new findings above Info. One limit remains, and the branch documents it: render fairness holds within one worker process only (ADR-0136 amendment 4, DL-1582, T-0393 note). Today's compose stack runs a single worker container, so that limit does not apply yet.

### M-1: resolved, with one correction to how the fix is described

**What changed.** `packages/outbox/src/queue.ts:50` is now `OUTBOX_RENDER_WORK = { localConcurrency: 2, localGroupConcurrency: 1 }`, and `apps/worker/src/outbox-worker.ts:104-106` passes `localGroupConcurrency` to pg-boss.

**Correction: the limit is enforced after the fetch, not before it.** I read pg-boss 12.37.1 (`dist/manager.js` lines 268-289, 514-545 and 1067-1114). It works in two stages:
- Before each fetch, a tenant that already has a job running in this process is left out of the fetch query (`ignoreGroups`, from the in-memory count).
- When both local workers fetch at the same moment, neither has registered a job yet, so both can claim a job from the same tenant. The second claim is then caught by the synchronous in-memory count in `#trackLocalGroupStart` and handed back with `restore()` before any handler runs.

So a job can be fetched and then held back, briefly. That is harmless:
- No handler runs for the job that is handed back.
- `restore` sets it back to `created`, clears `started_on`, and leaves `retry_count` alone. The next claim does not increment it, because the increment needs `started_on` to be set.
- `worker.jobs = allowed` means a shutdown does not fail the job that was handed back.
- The cost is that the worker that drew the extra job sits idle until its next poll (2 s). The other tenant waits at most one poll interval longer.

ADR amendment 4 says "counted in memory before any handler runs (a job over the limit is put back with the same retry count)". That is accurate. It does not claim the check happens before the fetch.

**Race probe, re-run through the real work loop.** This was a temporary db test, now deleted. It used `startOutboxWorker` with `OUTBOX_RENDER_WORK` on the harness clock and a gating handler. Each trial queued 2 jobs for tenant A, then 1 for tenant B, with both workers idle and polling in phase. Over 40 trials:
- **0** trials had two jobs from one tenant running at once (old setting: 14-22 of 40).
- **40/40** trials ended with both slots held by different tenants.
- **14** claims were handed back, counted by an `active→created` trigger on `pgboss.job`.
- Every job was delivered exactly once, and every job ended with `retry_count = 0`.

**Stuck tenant.** In a second probe, tenant A's handler never returns. With 4 jobs queued for A and 3 for B, exactly 1 A job ever started, and all 3 B jobs finished on the second slot. Tenant A's queued jobs stay out of every fetch while its one job is running.

**Mutation check.** With `OUTBOX_RENDER_WORK` set back to `groupConcurrency: 1`, the builder's new test (`invoice-render-queue.db.test.ts:327`) fails: 8 trials ran two jobs from one tenant at once. The test does detect the defect.

**Remaining Info items:**
- **I-4.** If `restore()` itself fails (database error), the extra job stays `active` with no handler. It is lost until `expireInSeconds` (5 min), after which it is retried with `retry_count + 1`. This is pg-boss behaviour, rare and self-healing.
- **I-5.** Two different tenants that are both stuck can hold both slots. Each stuck job is bounded by the render timeout and then the 5 min expiry. This is outside M-1.
- **I-6.** There is no bound across processes. It is documented for T-0393, which needs a global per-tenant mechanism and a db test with two pg-boss instances before a second container consumes `outbox.render`.

### L-1: resolved
`packages/modules/email/src/invoice-email.ts:196-197`: the legacy `invoiceEmailHandler` now runs `checkRenderSize(c.lines, c.html, limits ?? INVOICE_RENDER_LIMITS)` before the renderer and `renderCheckedPdf` after it (`%PDF-` check, 10 MB limit). `lines` is `doc.lines.length`. A db test (`:597`) shows `TOO_LARGE` with `renderer.calls === 0`, then `NOT_A_PDF`, and nothing sent.

### L-2: resolved
The db test (`:475`) covers two forged `documents.invoice_pdf.stored` events:
- one in tenant A naming tenant B's invoice;
- one in company A2 (tenant A) naming company A's invoice.

Both are refused at `NO_RECIPIENT`, before the PDF lookup, because the party is not visible in that tenant or company, and nothing is sent. The test also calls `findDocumentRendition` directly: it returns null across tenants (RLS) and across companies (`company_id` filter), and returns the right row for the invoice's own company. That gives a second, independent barrier.

The builder's mutation evidence (`mutation-l2-no-company-filter.txt`) shows the test fails without the company filter. I did not re-run that mutation.

### Commands (re-review)
```
git fetch origin feat/T-0390-invoice-email-stored-pdf          # FETCH_HEAD 24c2a137
git diff f780d10e 24c2a137
git worktree add <scratch>/rr390b 24c2a137 && pnpm install --offline --frozen-lockfile
npx vitest run --project unit <routing, smtp-config, invoice-rendition, invoice-pdf-job, install-contract>   # 5 files, 77 passed
npx vitest run --project db <invoice-render-queue, invoice-pdf-job, invoice-rendition, queue-admin>         # local initdb; 4 files, 21 passed
npx tsc -p apps/worker --noEmit                                                                               # exit 0
npx vitest run --project db apps/worker/src/zz-race-probe2.db.test.ts   # temp probe: 0/40 same-tenant, 40/40 both tenants, 14 handed back, retry_count 0; stuck-A: 1 A started, 3/3 B done
(mutation) OUTBOX_RENDER_WORK -> groupConcurrency: 1; vitest -t "never take two jobs"   # fails as expected; reverted with git checkout
git worktree remove --force <scratch>/rr390b                    # probe file deleted first
```
dockerd was not started. The main checkout was not edited and nothing was committed.
