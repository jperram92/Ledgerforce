# Security review — PDF rendition job after T-0119 (d348170) and T-0392 (f19598f3)

- Provider: claude (independent security-reviewer, read-only; no commits, no dockerd)
- Branch / commit: claude/loving-lovelace-nozqpk @ f19598f3 (fetched 2026-12-13, tree clean)
- Scope: migration 0103, documents/invoice-rendition.ts, documents/pdf.ts, documents/invoice-html.ts
  (template the renderer receives), worker invoice-pdf-job.ts, main.ts, cli/pdf-smoke.ts,
  infra/docker/Dockerfile (worker/node-runtime), infra/compose, ADR-0136 + amendment 1.

## Verdict: PASS (no blocking finding; 2 Medium latent availability findings to fix before a renderer is configured, i.e. in T-0393/T-0390)

## Checks

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Tenant isolation of app.document_rendition | pass | 0103:17 tenant_id default from app.tenant_id, NOT NULL; :39-43 ENABLE+FORCE, tenant_isolation USING+WITH CHECK; :30 composite FK (tenant_id, company_id) → company; :29 UNIQUE includes tenant_id; generated cross-tenant suite covers the table (cross-tenant.ts overrides; rls.db.test.ts -t document_rendition: 8 cases green) |
| 2 | Roles / grants | pass | 0103:44 SELECT, INSERT only to lf_app; no UPDATE/DELETE/TRUNCATE/TRIGGER; worker connects as lf_app (main.ts:34) and runs the handler in withTenant (outbox deliver) |
| 3 | Append-only | pass | 0103:36 BEFORE UPDATE OR DELETE → app.sod_never_changed() (binds owner too) |
| 4 | search_path pinning | pass | 0103 creates no function; the trigger function is pinned by 0102:147 (`pg_catalog, pg_temp`); search-path.db.test.ts green |
| 5 | 10 MB cap, sha256, content type | pass | 0103:23-26 CHECKs (content_type, size 1..10485760, sha256 hex, octet_length = size_bytes); app check invoice-rendition.ts:57-66 (magic `%PDF-`, size) before insert. Note: DB does not verify sha256 = sha256(content) (info I-3) |
| 6 | Idempotency / error classes | pass | invoice-rendition.ts:117-123 returns stored row without rendering; :147-160 ON CONFLICT DO NOTHING + re-read; DocumentError → RenditionError(retryable false) :130; renderer errors pass through (retryable). db tests green |
| 7 | Template injection (HTML/CSS/SVG/url()/@import/fonts) | pass | invoice-html.ts:114 escapes & < > " ' on every text value (lines, parties, invoice no, tax code, currency, remittance); colours re-validated `^#[0-9a-f]{6}$` before reaching `<style>` (:173-199); logo only PNG/JPEG by own-property lookup + magic bytes, emitted as base64 data: URI (:202-213) — no SVG path; payment URL `^https://\S+$` and escaped; CSP meta `default-src 'none'; img-src data:; style-src 'unsafe-inline'` (:172); no @font-face / @import / url() emitted |
| 8 | Renderer isolation (JS off, requests aborted) | pass (claim partly inaccurate, I-1) | pdf.ts:103 javaScriptEnabled false, offline true; :109 route('**/*') abort. Live probe (below): http link/@import/@font-face/background url()/img/iframe/svg image/meta refresh/script fetch → 0 hits on a local listener; file: img/iframe/object/embed of a planted secret → content not in PDF. data: content is NOT aborted (data: iframe text rendered) |
| 9 | LF_CHROMIUM_EXECUTABLE_PATH | pass with Low note (L-1) | pdf.ts:21-31 absolute, `[A-Za-z0-9._+-]` segments, no `.`/`..`; malformed → throws at start (invoice-pdf-job.ts:199 via main.ts:79/88). Operator-only input; not tenant-reachable; no args can be smuggled (no spaces/`=`) |
| 10 | Handler registered only with a renderer | pass | invoice-pdf-job.ts:195-201; main.ts:88-90; unit test green |
| 11 | Worker image back to pre-T-0119 posture | pass | `git diff d348170^1 f19598f3 -- infra/docker/Dockerfile` = 2 comment lines only; infra/compose: no diff; node-runtime DL-1240 assertions (Dockerfile:67-71) unchanged; apk-static only COPY'd into backup (:102); no LF_CHROMIUM_EXECUTABLE_PATH in image or compose |
| 12 | Secrets | pass | diff scan: no keys/passwords/.env; rendition metadata excludes remittance account (file_name = invoice no) |
| 13 | Dependencies | pass | no lockfile/package.json dependency change; `pnpm audit --prod` → No known vulnerabilities found |
| 14 | Ledger | n/a / pass | no ledger table written; rendition is not a ledger table |
| 15 | Resource exhaustion | fail-latent (M-1, M-2, L-2) | see findings |

## Findings (ranked)

### M-1 (Medium, latent until a renderer is configured) — a crashed Chromium is never relaunched
- pdf.ts:81-94: `#browser` is reset only when `launch()` rejects. If the browser later dies
  (OOM kill, crash, renderer hang killed by the kernel), the cached `Browser` stays and every
  `newContext` fails with "Target page, context or browser has been closed".
- Reproduced: render once, close the browser out of band, then three renders → all three FAIL with
  that message (scratchpad probe crash.ts).
- Scenario: one malformed/huge invoice makes Chromium OOM; from then on every tenant's
  `documents.invoice_pdf` and `email.invoice_posted` deliveries fail, retry for 6 h and dead-letter
  into Sync issues across all tenants. The worker healthcheck (main.ts:153-160, compose :192-197)
  only checks the DB, so the container is not restarted.
- Fix: `browser.on('disconnected', () => { if (this.#browser === pending) this.#browser = null })`
  and/or treat `isConnected() === false` as relaunch; test with a killed browser.

### M-2 (Medium, latent) — renders serialise the whole outbox; no bound on invoice size
- outbox-worker.ts:82-99: one consumer, batchSize 1; each render holds the delivery transaction
  and the single consumer for up to 30 s (pdf.ts:97), and an `ar.invoice.posted` event renders
  twice (PDF job + email handler renders its own PDF, invoice-email.ts:116-117) → up to ~60 s per event.
- No cap on invoice line count before render (loadInvoiceDocument loads all lines; no line limit found
  in ar). A render timeout is retryable, so an invoice that always times out is retried for the full
  1 min → 6 h schedule.
- Scenario: one tenant posts a batch of very large invoices; each delivery times out at 30 s (×2)
  and retries; head-of-line blocking delays every other tenant's outbox (emails, Stripe refund checks,
  batch runs) — cross-tenant availability impact.
- Fix (T-0393): render outside the delivery transaction/consumer (own queue with concurrency and
  per-tenant fairness), a line-count/HTML-size cap that fails permanently (RenditionError TOO_LARGE),
  and make the email attach the stored rendition (T-0390) instead of rendering again.

### L-1 (Low) — browser binary may resolve to a writable, executable location
- Dockerfile:77 `HOME=/tmp`; compose x-app `tmpfs: [/tmp]` (default exec). With
  LF_CHROMIUM_EXECUTABLE_PATH unset, the email handler's renderer (main.ts:79, :95 — registered
  whenever SMTP is set) lets playwright-core resolve its browser under `$HOME/.cache/ms-playwright`
  = `/tmp/.cache/ms-playwright`, writable by the runtime user. The env validator likewise accepts
  `/tmp/...` paths.
- Scenario: an attacker with any file-write primitive into /tmp in the worker gets code execution
  on the next invoice email. Requires a prior write bug; hence Low.
- Fix: mount /tmp `noexec`, set `PLAYWRIGHT_BROWSERS_PATH` to a read-only path (or `0`), and/or
  reject executable paths under writable mounts; do not construct a renderer when none is configured.

### L-2 (Low, availability/ops) — email handler is not gated like the PDF job
- main.ts:93-96 registers `invoiceEmailHandler({ sender, renderer, kms })` whenever SMTP is set,
  independent of LF_CHROMIUM_EXECUTABLE_PATH. In the shipped (Chromium-free) image every posted
  invoice email fails at browser launch, retries 6 h and becomes a Sync issue. Pre-existing (same
  as pre-T-0119), but inconsistent with ADR-0136 amendment 1's "nothing dead-letters" intent.
- Fix: gate the email handler (or its PDF attachment) on the same renderer condition (T-0390).

### L-3 (Low, forward-looking) — file_name carries unsanitised invoice number
- invoice-rendition.ts:140 `file_name = invoiceNo + '.pdf'`; invoice_no allows `"`, `/`, `\`, `;`
  (0035:23 length only; number-series prefix 0010:22 excludes only control chars). The existing
  payment-batches download interpolates a file name raw into Content-Disposition
  (apps/api/src/ap/payment-batches.controller.ts:373). If T-0391 does the same with this column, a
  tenant prefix such as `x"; filename*=...` alters the header. Fix in T-0391: RFC 6266/5987 encoding
  (Express `res.attachment`) or a sanitised name.

### I-1 (Info) — "every request aborted including data:/blob:" is not literally true
- Playwright routing does not intercept data:/blob:; a data: iframe rendered its text in the probe.
  Effective controls are JS off (no blob: creation), escaped template + CSP (frame-src none via
  default-src 'none'), offline context, and Chromium's file:-from-about:blank block. Update ADR-0045/
  ADR-0136 wording, and add a renderer-level test that file: and http(s) subresources do not load
  (pdf.test.ts covers deadlines only; invoice-pdf.db.test.ts SS-PLAT-104 covers network/scripts).

### I-2 (Info) — documentation drift
- pdf.ts:9-11 still says the worker image ships Alpine's Chromium (false after T-0392).
- ADR-0136 verification table cites `pdf-options.test.ts`, which does not exist; the executable-path
  tests live in invoice-rendition.test.ts / install-contract.test.ts.

### I-3 (Info) — stored sha256 not verified by the DB
- 0103:25 checks format only; a `CHECK (sha256 = encode(sha256(content), 'hex'))` (PG ≥ 11) would
  make the hash self-verifying. Additive-only means it needs a new constraint (NOT VALID + VALIDATE).

### I-4 (Info, for T-0393) — re-decide on the new image
- No `init: true` in compose: Node as PID 1 does not reap orphaned Chromium helpers (zombies).
- Unsandboxed Chromium in the worker would share a process tree with DB credentials, KMS and SMTP/
  Stripe secrets; tenant-uploaded PNG/JPEG logos reach Chromium's image decoders. Prefer the
  separate renderer container without secrets (RQ-0234 option 3), with mem/pid limits.
- ADR-0136 amendment says rendering "turns on without a code change" once a separate image sets
  LF_CHROMIUM_EXECUTABLE_PATH; the renderer launches a local binary, so a separate container needs a
  remote renderer (connect over CDP/WS) — i.e. a code change. Setting the variable in this worker
  image would make every invoice dead-letter.

## Commands run
```
git fetch origin claude/loving-lovelace-nozqpk          # HEAD f19598f3, clean
git diff d348170^1 f19598f3 --stat
git diff d348170^1 f19598f3 -- infra/docker/Dockerfile infra/compose packages/modules/documents/package.json packages/db/src/testing/cross-tenant.ts packages/modules/documents/src/pdf.ts
npx vitest run --project unit packages/modules/documents/src/invoice-rendition.test.ts apps/worker/src/invoice-pdf-job.test.ts apps/worker/src/pdf-smoke.test.ts infra/test/install-contract.test.ts
  → 4 files, 48 tests passed
npx vitest run --project db packages/modules/documents/src/invoice-rendition.db.test.ts apps/worker/src/invoice-pdf-job.db.test.ts
  → 2 files, 8 tests passed
npx vitest run --project db packages/db/src/rls.db.test.ts packages/db/src/search-path.db.test.ts -t "document_rendition|search_path|pin"
  → 23 passed (8 document_rendition cross-tenant cases)
pnpm audit --prod → No known vulnerabilities found
node scratchpad/probe/probe.ts [/usr/bin/google-chrome]   # renderer probe: 0 HTTP hits, file: secret absent, data: iframe rendered
node scratchpad/probe/crash.ts                             # renderer after browser close: 3/3 renders fail
```

## Draft decision-log entries (report only; not written to the repo)
- DL-1505 — Security review T-0119/T-0392: PASS; worker image confirmed at pre-T-0119 posture
  (Dockerfile diff comment-only, compose unchanged, audit clean).
- DL-1506 — PdfRenderer must relaunch after browser disconnect (M-1); card for T-0393 or a fix task.
- DL-1507 — Rendering moves off the single outbox consumer with a size cap and permanent TOO_LARGE;
  email attaches the stored rendition (M-2, L-2; T-0390/T-0393).
- DL-1508 — Renderer hardening for T-0393: noexec /tmp, fixed PLAYWRIGHT_BROWSERS_PATH, init/pid/mem
  limits, Content-Disposition encoding for rendition downloads (L-1, L-3, I-4).
