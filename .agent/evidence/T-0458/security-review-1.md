# Security review: T-0458, T-0459, T-0463 (head 375281d8, base 42fab6db)

**Verdict: PASS.** No finding of Medium or higher. Five Low, four Info.
**ADR-0049 amendment 1: can be accepted.** Correct the wording in L2 when accepting it.
Reviewer: independent claude reviewer, not the builder. This is not a cross-provider (codex) review.

## Findings

### L1 (Low): a worker without the key swallows sweeps that a worker with the key would run
`apps/worker/src/main.ts:204-213`, `apps/worker/src/stripe-refund-sweep.ts:224-232`
- One process never runs both consumers. Two worker processes share the queue, and the choice is per process.
- Reproduced with one no-op and one real worker: the no-op completed 7 of 12 jobs, then 6 of 12 in a second run. A same-day fan-out afterwards sent 0, because the job id is fixed per tenant and day.
- Scenario: a second or stale worker starts without LF_STRIPE_SECRET_KEY. Some tenants' nightly sweeps complete as successful and cannot be re-run by fan-out that day. A stray or late-failed refund is found later. Before this change such a worker did not touch the queue.
- Why Low: it needs a misconfiguration, moves no money, logs a warn line per batch, and a later sweep still covers paid refunds for 120 days.
- The log line names no tenant, so the skipped tenant cannot be identified from it.
- Fix: document that every worker must share the same Stripe configuration, and consider logging the job id. The payout sweep no-op has the same property (DL-1623).

### L2 (Low): organisation events (`context`, no `account`) are not covered, and the ADR says `connect: true` is the only route
`packages/connectors/stripe/src/webhook-signature.ts:104-133`, `webhook.ts:417`, ADR-0049 amendment 1 rule 6
- Stripe's changelog (search extract) says organisation destinations use `context` to name the originating account, and Connect events carry both `context` and `account`.
- Probe: a signed `payment_intent.succeeded` with `context: acct_2` and no `account` passes the check and reaches the database.
- Scenario: an operator configures an organisation destination's signing secret. A sibling account's payment with copied `lf_*` metadata, for example from a cloned staging install, could post a receipt. A sibling payout should fail closed (404, then 5xx retries).
- This predates the branch and needs both the operator's configuration and a sibling account in the same organisation.
- Fix: correct the ADR sentence, state that organisation destinations are unsupported, and card a `context` rule. Do not refuse every `context` before confirming what ordinary account events carry.

### L3 (Low): T-0472, DL-1654 and RQ-0255 S7/Q4 rest on a wrong premise
- They say `next(err)` from plain middleware never reaches Nest's filters, and that Express then logs `err.stack`.
- Nest 12.1.2 registers an Express error handler after the routes (`routes-resolver.js` `registerExceptionHandler`), which runs the global filters.
- Probe with NODE_ENV=production before app creation:

| Request | Answer | Log |
|---|---|---|
| Malformed JSON | 400 | nothing |
| Undecodable URL parameter | 400 | nothing |
| 300 kB body | 413 | redacted line, route `-` |
| Bad charset, bad encoding | 415 | redacted line, route `-` |

- No stack and no sentinel was logged in any of them. The leak T-0472 describes does not occur on the paths tested.
- T-0472 is therefore over-rated as a leak. Keep it as a regression-test card and correct the records by superseding entries.

### L4 (Low): a bare `Error` or `TypeError` is hard to diagnose
`apps/api/src/security/redacting-exception.filter.ts:58-66`
- A `TypeError` logs only `unexpected error TypeError on GET /zz/type (request <id>)`: no file, line or failing function. A pg error gives its SQLSTATE but not the constraint or table.
- Fix: card adding the top few stack frames as `file:line` only, through a strict pattern and without the message line, plus pg `constraint` and `table` through an identifier pattern.

### L5 (Low, existing): other worker queues still store raw errors in `pgboss.job.output`
`apps/worker/src/daily-jobs.ts:151`, `batch-jobs.ts:82`, `security-notices.ts:85`
- These consumers do not catch, so an error escaping the job function is stored with message and stack in a table without RLS. This is the class of leak T-0459 fixed for the refund sweep.
- Found by reading the consumers. I did not trace what the inner functions catch. Card it.

### Info
- **I1** `account: null` is refused as `malformed_event` (400), and 400s are not logged by the API. The stripe-node type is `account?: string`, so null is not expected. If Stripe ever sent it, all events would be refused and only Stripe's dashboard would show it.
- **I2** `type` is unbounded in the ignored-event log line (`webhook.ts:421-427`). A signed event with a 50,000-character type produced a 50 kB line. Newlines are JSON-escaped, so no line can be forged, and it needs a valid signature. Capping `type` would be tidy.
- **I3** Per-document refund sweep errors are collected but never logged (`stripe-refund-sweep.ts:174-205`). The job says only "N document(s) could not be checked with Stripe", even for a database error. Safe, but hard to diagnose; existing behaviour.
- **I4** `pg-boss: ${error.message}` and the health-check lines print raw messages in the API and worker (`apps/api/src/main.ts:24`, `apps/worker/src/main.ts:66,250`). Existing behaviour, infrastructure text.

## Answers

**1. T-0458**
- The signature check still comes first. A bad signature with `account` gives `no_matching_signature`, no log line and no database use.
- Ignoring every type is sound: no handler has a use for a connected account's event on a single-account deployment.
- An attacker cannot use it to suppress a platform event. `account` is inside the signed body, so adding it breaks the signature.
- By configuration, a genuine platform event is dropped only if Stripe puts `account` on it. The type describes the field as the connected account that originated the event. I could not confirm this against Stripe's Connect documentation.
- The `payment_intent.succeeded` claim is right. Routing uses only metadata, and the invoice check needs a Payment Link row for the invoice, not a matching PaymentIntent (`webhook.ts` `processPaymentSucceeded`).
- Organisation events: see L2. Log safety: see I2.

**2. T-0459**
- It cannot run beside the real consumer in one process, but can in a second worker (L1).
- The planning wrapper stores class and code only, with no `cause`. The class and SQLSTATE identify the kind of failure, not the query. See I3 for the per-document path.

**3. T-0463**
- Answers are unchanged. `handleUnknownError` matches Nest 12.1.2's code for body, status and headers-sent handling; only the log call differs. CSP and `x-request-id` were present on every probed answer.
- `HttpException`s were not logged before either, so no security logging is lost.
- Class, code, method and route pass strict patterns. A class name and code containing newlines were dropped; a route parameter and query string never appeared. The request id is chosen by the client within `[A-Za-z0-9._-]{1,64}`: it can be reused or misleading, but cannot break the line.
- Residual: an identifier-shaped code of up to 64 characters is logged as is. I found no code path that puts a secret there.

| Path | Result |
|---|---|
| Guards | redacted (probed) |
| Interceptors | same Nest filter path (read, not probed) |
| Error after headers sent | redacted, response ended (probed) |
| StreamableFile stream error | nothing logged; Nest sends the message as a 400 (probed). Product routes stream in-memory buffers only |
| Express middleware | redacted or unlogged (L3) |
| Unhandled rejection | no handler installed; Node's default prints the raw error and exits (not probed) |
| pg-boss, health checks, worker | raw in places (L5, I4) |

**4. Diagnosing a production 500**
Yes for typed errors: class, code, route, time and request id. Weak for a bare `Error` or `TypeError` (L4). Acceptable for merge.

## Role checklist
| Check | Result |
|---|---|
| Tenant isolation, roles | pass: no schema, grant or role change |
| Money movement controls | pass: no approval or release path changed |
| Secrets | pass: none seen in the code and docs diff; tests generate signing secrets or use dummies. Evidence JSON files not read |
| Input and transport | pass: signature first; CSRF, CSP and rate-limit code unchanged |
| Ledger | pass: no new write path; the change removes one way to post |
| Dependencies | pass: no manifest or lockfile in the diff; `pnpm audit --prod` not run |
| Logs | pass, with L4, L5, I2 and I4 |

## What I ran
In a detached worktree at 375281d8, local initdb PostgreSQL, since removed:
- `vitest --project unit`: connected-account contract and webhook-signature tests plus my probe: 3 files, 19 tests passed.
- `vitest --project api-db --project api-unit --project db`: error-log, redacting filter, refund-sweep, refund-sweep-noop and stripe-webhook tests plus my probe: 6 files, 17 tests passed.
- Three temporary probes: webhook events, 15 API error cases, mixed workers (two valid runs). Earlier mixed-worker runs were invalid because my probe did not advance the harness clock; I discarded them.

## Not checked
- Full `verify.sh`, the full suites, lint, typecheck and `pnpm audit`. I did not re-run the builder's recorded verify results.
- Live Stripe behaviour. docs.stripe.com was unreachable; I used stripe-node's published types and a search extract of the changelog.
- A connected account's payment posting a receipt end to end on the base commit (established by reading).
- Interceptor errors and unhandled rejections by execution.
