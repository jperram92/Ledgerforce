---
adr: 0136
title: "Ship Alpine's Chromium in the worker image (no sandbox, compensating controls) and store each posted invoice's PDF once from an outbox handler"
status: Proposed
date: 2026-12-07
author: claude
category: security
human_gate: yes (delegated, DL-0691) — accepted after the independent security review of T-0119 and a green worker image scan in CI
supersedes: none
superseded_by: none
---

# ADR-0136: Chromium in the worker image; the invoice PDF as a stored rendition

## Status

Proposed 2026-12-07 by the building agent under the product owner's standing delegation (DL-0691,
AGENTS.md §6): research RQ-0234, decisions DL-1465..DL-1469, tests below. It changes what a shipped
image contains and runs a browser without its sandbox, so it is a security record. It moves to
Accepted when (1) the independent security review of T-0119 passes with no blocker or major and
(2) CI shows the worker image builds (its build-time assertions) and its ADR-0043 scan is green.
Completes ADR-0045 rule 5. No new npm runtime dependency (playwright-core is already one, ADR-0045).

## Context and problem statement

ADR-0045 renders PDFs with playwright-core but left "Chromium in the worker image" to T-0119. The
worker image is Alpine with no package manager and no OS OpenSSL (DL-1240), and the image gate
fails on any High/Critical finding (ADR-0043). Posted invoices also need their PDF kept for email
(T-0042) and the Salesforce PDF link (design §5), produced by a retried, idempotent, tenant-scoped
job.

## Decision drivers

- Image gate stays as strict as it is; findings are remediated, never excused.
- No package manager or OS OpenSSL left in the worker image.
- Chromium itself must be visible to the SBOM/scan and kept current.
- No new shipped image unless needed (the security workflow is human-owned).
- One PDF per posted invoice, whatever the number of deliveries or retries.

## Considered options

1. Alpine `chromium` package in the `worker` target, installed with the static apk and apk removed.
2. Debian-slim worker stage with Playwright's pinned Chrome for Testing build.
3. A separate pdf-worker image from a vendor Chromium image.
4. Keep rendering where a Playwright browser happens to exist (status quo; not shippable).

## Decision outcome

Option 1 (RQ-0234 findings 1-4).

Rules:
1. The `worker` stage (FROM node-runtime) copies `apk.static` from the `apk-static` stage, runs
   `apk add --no-cache chromium font-liberation`, then deletes the apk binary. The installed-package
   database stays so syft inventories Chromium and grype matches its CVEs.
2. The build fails unless: no `apk` binary and no `libssl.so*`/`libcrypto.so*` remain (DL-1240
   holds for the worker too), a Chromium binary exists and is linked as
   `/usr/local/bin/lf-chromium`, and `node apps/worker/src/cli/pdf-smoke.ts` (as the `node` user)
   renders a real PDF through playwright-core.
3. `LF_CHROMIUM_EXECUTABLE_PATH=/usr/local/bin/lf-chromium` is set in the image; the worker's
   PdfRenderer launches it. It must be an absolute path; unset means Playwright's own browser
   (development, CI db tests).
4. Sandbox: Playwright's default `--no-sandbox` is kept. Enabling the sandbox would need user
   namespaces (a custom seccomp profile or CAP_SYS_ADMIN) for the whole worker. Compensating
   controls (all already enforced and tested): ADR-0045 rules 1-3 (escaped templates, JavaScript
   off, every request aborted, inline images only), non-root user, `cap_drop: [ALL]`,
   `no-new-privileges`, read-only root, Docker's default seccomp. If a template ever accepts tenant
   HTML/CSS, rendering must move to a separate container without secrets first (option 3).
5. Rendering job: outbox handler `documents.invoice_pdf` on `ar.invoice.posted`, registered before
   `email.invoice_posted`. Its pg-boss job is the outbox delivery job: exactly-once per (event,
   handler) by the inbox row; retries 1 min → 6 h; dead letter → Sync issue with one-click retry.
   Chromium errors and timeouts retry; a missing invoice, non-PDF output or a file over 10 MB is
   permanent (`retryable: false`).
6. Storage: append-only `app.document_rendition` (bytea ≤ 10 MB, sha256, `application/pdf`,
   immutable, RLS ENABLE + FORCE, SELECT/INSERT for lf_app), `UNIQUE (tenant_id, company_id,
   document_type, document_id)` — one PDF per posted invoice. `app.document_attachment` is not
   reused because its owner_type CHECK cannot be widened without `DROP CONSTRAINT`.
7. ADR-0079 control 4: the stored PDF is the customer-facing document and may print the designated
   remittance account; the row's metadata never contains it.

## Consequences

### Good
- One worker image; Chromium tracked by the SBOM and kept current by Alpine; no gate change.
- A broken Chromium/Playwright pairing fails the image build, not production.
- Posted invoices get one durable PDF; failures surface as Sync issues.

### Bad / accepted trade-offs
- No Chromium sandbox (rule 4 controls). Image grows by Chromium (~200-300 MB); the scheduler,
  which reuses the worker image, carries it too.
- playwright-core is only guaranteed against its pinned build; Alpine's Chromium is newer. The
  build-time render and the install smoke catch a break.
- A Chromium CVE published before Alpine's update turns the worker scan red until the next build —
  intended: the gate reports real exposure.
- Rendering holds the delivery transaction open for up to the render timeout (30 s), as the email
  handler already does.

### Follow-ups
- T-0390 email attaches the stored rendition; T-0391 authorised download and Salesforce PDF link.

## Compliance and verification

| Check | Where | Gate |
|---|---|---|
| Worker stage installs chromium through the static apk, removes apk, asserts no OS OpenSSL, renders at build | `infra/test/install-contract.test.ts` (T-0119 tests) | infra contract tests; CI image build |
| Worker image scan green | `.github/workflows/security.yml` images job (unchanged) | ADR-0043 gate |
| A PDF renders inside the running worker container | `infra/compose/smoke.sh` | install smoke (CI) |
| Stored once per invoice; replay and second event render nothing; tenant-scoped; permanent errors dead-letter into a Sync issue | `apps/worker/src/invoice-pdf-job.db.test.ts`, `packages/modules/documents/src/invoice-rendition.db.test.ts` | db tests |
| Orchestration (PDF check, size, error classes, executable path) | `packages/modules/documents/src/invoice-rendition.test.ts`, `pdf-options.test.ts` | unit |
| Cross-tenant isolation of `app.document_rendition` | `packages/db/src/rls.db.test.ts` (generated suite) | db tests |

## Links

- Research: RQ-0234 (supersedes RQ-0135's open checks)
- Decision log: DL-1465..DL-1469
- Related ADRs: ADR-0045, ADR-0043, ADR-0079, ADR-0008
- Task: T-0119

## Amendment 1 — 2026-12-13: Chromium leaves the worker image (T-0392, DL-1474, DL-1500)

The text above is kept as written; this section changes how it applies.

**Why.** CI's ADR-0043 image scan of the worker built from d348170 (T-0119 merged) failed: Alpine's
`chromium` package pulls in ffmpeg, sqlite-libs and cups-libs with many High CVEs that have no
fixed version. The gate allows no exceptions, and "a Chromium CVE turns the worker scan red" was an
accepted trade-off only for findings Alpine fixes in the next build. The product owner chose to
revert (DL-1474); RQ-0234 had named a separate image (option 3) as the fallback.

**What changes.**
- Rules 1, 2 and 3 are superseded: the `worker` target is `FROM node-runtime` with its CMD only, as
  before T-0119. No static apk, no Chromium, no fonts, no `LF_CHROMIUM_EXECUTABLE_PATH` in the image,
  no build-time render, and no PDF render in the install smoke. DL-1240 holds for the worker by
  inheritance from node-runtime (its build-time `! ls … /sbin/apk` assertion is unchanged), and the
  static apk is copied into the backup image only.
- Rule 4 (sandbox) has no subject in the worker image any more; it is re-decided for the separate
  PDF image under its own ADR (T-0393).
- Rule 5 holds with one condition: the worker registers `documents.invoice_pdf` only when a renderer
  is configured, i.e. `LF_CHROMIUM_EXECUTABLE_PATH` is set (`invoicePdfHandlerFromEnv`; a malformed
  path still stops the worker at start). Without it `ar.invoice.posted` is delivered to no PDF handler
  and nothing dead-letters; the worker logs that posted invoices get no stored PDF.
- Rules 6 and 7 hold unchanged (`app.document_rendition`, `storeInvoiceRendition`).
- Acceptance condition (2) of the Status section now means: the worker image without Chromium
  builds and its scan is green again (T-0392 AC-3, confirmed by CI).

**Next.** T-0393 researches a separate, locked-down PDF-renderer image whose Chromium passes the
scan, under a new ADR; adding that image to the security workflow needs the owner's OK. When it
exists and sets `LF_CHROMIUM_EXECUTABLE_PATH`, rendering turns on without a code change.

**Verification (replaces the first three rows of the table above).**

| Check | Where | Gate |
|---|---|---|
| Worker stage is node-runtime + CMD only; no image carries Chromium; DL-1240 checks in node-runtime; apk-static only in backup; no privilege added; no renderer in compose; no smoke render (SS-PLAT-376) | `infra/test/install-contract.test.ts` | infra contract tests |
| `documents.invoice_pdf` registered only with a configured renderer, before email (SS-PLAT-377) | `apps/worker/src/invoice-pdf-job.test.ts`, `infra/test/install-contract.test.ts` | unit |
| Worker image scan green | `.github/workflows/security.yml` images job (unchanged) | ADR-0043 gate (CI) |


## Amendment 2 — 2026-12-14: renderer hardening before any renderer is enabled (T-0408, DL-1513..DL-1517)

The text above is kept as written; this section changes how it applies (security review of
T-0119/T-0392, `.agent/evidence/T-0392/security-review-1.md`).

- **Rule 3 (executable path).** `LF_CHROMIUM_EXECUTABLE_PATH` must also lie outside every writable
  directory: a path under `/tmp`, `/var/tmp`, `/dev/shm`, `$HOME` or `$TMPDIR` stops the worker at
  start (L-1). "Unset means Playwright's own browser" no longer applies to the worker: unset, the
  worker creates no renderer at all (`pdfRendererFromEnv` returns null). `new PdfRenderer()` with
  Playwright's browser remains for tests and the smoke CLI.
- **Install.** The app containers mount `/tmp` `noexec,nosuid,nodev` (HOME=/tmp), and node-runtime
  pins `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`, a root-owned path that does not exist, so no
  browser can resolve under a writable directory (L-1).
- **Rule 4 (compensating controls), corrected wording.** "Every request aborted" means every routed
  request (http, https, file); `data:` is not routed and is limited by the templates' CSP (ADR-0045
  amendment 1, I-1).
- **Rule 5, extended.** The invoice email renders the same PDF, so it is gated like the PDF job
  (L-2, DL-1514): `invoiceHandlersFromEnv` registers `documents.invoice_pdf` and then, with SMTP,
  `email.invoice_posted` only when a renderer is configured. Without one, posted invoices get neither
  a stored PDF nor an invoice email, and nothing fails into Sync issues; the worker logs it. Reminder
  emails and security notices are unaffected.
- **Rule 6 (storage).** Migration 0106 (locally numbered; 0105 is T-0130's) adds a validated CHECK
  that `sha256 = encode(sha256(content), 'hex')` (I-3).
- **Renderer lifetime.** A Chromium that disconnects is relaunched on the next render (M-1).
- **Verification table, corrected (I-2).** The first table's "`pdf-options.test.ts`" never existed:
  the executable-path tests are in `packages/modules/documents/src/invoice-rendition.test.ts`
  (SS-PLAT-351) and `pdf.test.ts` (SS-PLAT-380).

| Check | Where | Gate |
|---|---|---|
| Relaunch after a disconnect (SS-PLAT-378) | `packages/modules/documents/src/pdf.test.ts`, `pdf-renderer.db.test.ts` | unit, db tests |
| Invoice email and PDF job only with a configured renderer, PDF first; no renderer otherwise (SS-PLAT-379) | `apps/worker/src/invoice-pdf-job.test.ts`, `infra/test/install-contract.test.ts` | unit |
| Writable renderer paths refused; `/tmp` noexec; `PLAYWRIGHT_BROWSERS_PATH` pinned (SS-PLAT-380) | `pdf.test.ts`, `infra/test/install-contract.test.ts` | unit, infra contract tests |
| Stored sha256 matches content, constraint validated (SS-PLAT-381) | `packages/modules/documents/src/invoice-rendition.db.test.ts` | db tests |
| file:/http(s) subresources load nothing; data: blocked by the CSP (SS-PLAT-104) | `pdf-renderer.db.test.ts` | db tests |

## Amendment 3 — 2026-12-15: rendering on its own queue; size cap; the email attaches the stored PDF (T-0390, DL-1572..DL-1575)

The text above is kept as written; this section changes how it applies (security review M-2 and
L-2 of T-0119/T-0392, DL-1507; research RQ-0249).

- **Rule 5 (rendering job), replaced by a chain of outbox handlers.** `documents.invoice_pdf_request`
  on `ar.invoice.posted` (outbox.deliver, no render) publishes `documents.invoice_pdf.requested`;
  the outbox delivers that topic through its own queue `outbox.render` (same job shape, retry policy
  and dead-letter queue, so inbox exactly-once, Sync issues and one-click retry hold), each job
  grouped by tenant; the worker consumes it with a separate consumer, two at once and at most one per
  tenant across all workers (pg-boss `groupConcurrency: 1`). `documents.invoice_pdf` now listens to
  the request, stores the PDF and publishes `documents.invoice_pdf.stored` in the same transaction.
  Both are registered only with a configured renderer (amendment 1 holds).
- **Size cap.** Before Chromium, more than 1,000 lines (the database's own limit) or more than 4 MiB
  of HTML is a permanent `TOO_LARGE` (dead letter at once, no render). The 10 MB PDF limit stays.
- **Email.** The invoice email (`email.invoice_posted`) follows `documents.invoice_pdf.stored` and
  attaches the stored rendition byte for byte; it never renders. A payment link is in the email body
  only. Without a stored rendition it fails retryably and sends nothing. It is registered whenever
  SMTP is configured; without a renderer no PDF is stored, so no invoice email is sent (amendment 2's
  "gated like the PDF job" now holds through the stored PDF; DL-1575).
- **Accepted trade-off, unchanged:** a render still holds its delivery transaction for up to the
  render timeout; the worker pool grows from 4 to 6 connections (render outside the transaction is
  T-0438).
- **Follow-up for T-0393:** a separate renderer container consumes `outbox.render`; the request
  handler must stay registered where `ar.invoice.posted` is delivered.

| Check | Where | Gate |
|---|---|---|
| Render request on `outbox.render`, grouped by tenant; no render on `outbox.deliver`; one render slot per tenant; retried render returns to `outbox.render` (SS-PLAT-411) | `packages/outbox/src/routing.test.ts`, `apps/worker/src/invoice-render-queue.db.test.ts`, `apps/worker/src/invoice-pdf-job.test.ts` | unit, db tests |
| Email attaches the stored PDF (sha256 equal, renderer fails if called); link in body only; retryable without a rendition (SS-PLAT-412) | `apps/worker/src/invoice-render-queue.db.test.ts` | db tests |
| Size cap: TOO_LARGE before Chromium, no email, one Sync issue (SS-PLAT-413) | `packages/modules/documents/src/invoice-rendition.test.ts`, `invoice-rendition.db.test.ts`, `apps/worker/src/invoice-render-queue.db.test.ts` | unit, db tests |
| `outbox.render` installed with the outbox queues (SS-PLAT-69) | `apps/worker/src/queue-admin.db.test.ts` | db tests |

## Amendment 4 — 2026-12-20: render fairness is per worker process (T-0390 security review M-1, L-1, L-2; DL-1582..DL-1584)

The text above, amendment 3 included, is kept as written; this section corrects how it applies.

- **Amendment 3, "at most one per tenant across all workers (pg-boss `groupConcurrency: 1`)", is
  corrected.** pg-boss 12.37.1 checks `groupConcurrency` with a probe inside each fetch statement and
  no lock on the group, so two workers fetching at the same moment can both take a job of one tenant.
  The render consumer now uses `localGroupConcurrency: 1` with `localConcurrency: 2`: at most one
  render per tenant **per worker process**, counted in memory before any handler runs (a job over the
  limit is put back with the same retry count). pg-boss refuses both options together. Today the
  stack runs one worker container, so this is the real bound (DL-1582).
- **Follow-up for T-0393 (added):** a deployment with more than one container consuming
  `outbox.render` has no per-tenant bound across containers; T-0393 must add a global mechanism
  (for example a per-tenant advisory lock in the render handler, or one render consumer per
  deployment) before running more than one.
- **Size cap, all render paths.** The legacy rendering `invoiceEmailHandler` (no production caller)
  also goes through the size cap and the PDF check, so no caller can bypass the cap (DL-1583).
- **Stored-PDF isolation** is pinned by a cross-tenant and cross-company regression test (DL-1584).

| Check | Where | Gate |
|---|---|---|
| Two render workers fetching at the same moment never run one tenant twice; the other tenant takes the second slot (SS-PLAT-411, M-1) | `apps/worker/src/invoice-render-queue.db.test.ts`, `packages/outbox/src/routing.test.ts` | db, unit tests |
| Legacy rendering email: TOO_LARGE before rendering, NOT_A_PDF, nothing sent (SS-PLAT-413, L-1) | `apps/worker/src/invoice-render-queue.db.test.ts` | db tests |
| Stored-PDF event cannot attach another tenant's or company's PDF (SS-PLAT-412, L-2) | `apps/worker/src/invoice-render-queue.db.test.ts` | db tests |


## Amendment 5 — 2026-12-21: the render runs outside its delivery transaction (T-0438, RQ-0252, DL-1603..DL-1605)

The text above, amendments 3 and 4 included, is kept as written; this section changes how it applies.

- **Amendment 3's "Accepted trade-off, unchanged" no longer applies.** `documents.invoice_pdf` loads
  the invoice and checks the size cap in one tenant transaction, renders with no transaction or
  pooled connection held, and stores the PDF and publishes `documents.invoice_pdf.stored` in the
  inbox transaction. The mechanism is an optional, effect-free `prepare` phase of an outbox handler
  that `deliver` runs before the inbox transaction, after a short check that skips a handler whose
  inbox row already exists (DL-1603).
- **Guarantees kept:** one stored PDF and one stored event per request on redelivery, on two
  concurrent deliveries (both may render; the second's inbox insert conflicts and its PDF is
  discarded) and after a crash between render and store (nothing committed; the retry stores).
  Size cap, PDF check, Sync issues, retry and dead-letter rules are unchanged. Fairness is unchanged:
  the pg-boss job stays active, and counted by `localGroupConcurrency: 1`, for the whole delivery.
- **Worker pool back to 4** (`WORKER_DB_POOL_SIZE`, DL-1604).
- **Residual:** a concurrent delivery of one request may render twice (one PDF discarded). The
  PDF reflects invoice settings as loaded, up to the render timeout before the store (RQ-0252 F6).

| Check | Where | Gate |
|---|---|---|
| No pooled connection checked out and no pool backend in a transaction while Chromium renders; PDF, stored event and inbox row committed after (SS-PLAT-425) | `apps/worker/src/invoice-render-outside-tx.db.test.ts` | db tests |
| Redelivery skips before loading; concurrent deliveries render side by side and store one PDF and one stored event; a crash between render and store commits nothing and the retry stores once (SS-PLAT-426) | `apps/worker/src/invoice-render-outside-tx.db.test.ts` | db tests |
| The pool of `WORKER_DB_POOL_SIZE` (4) serves that many simultaneous transactions while both render slots render (SS-PLAT-427) | `apps/worker/src/invoice-render-outside-tx.db.test.ts` | db tests |

## Amendment 5 note — 2026-12-21: the T-0438 security review's qualifications, closed (T-0461, DL-1647..DL-1650)

Amendment 5 is kept as written. The independent review of T-0438 (`.agent/evidence/T-0438/security-review-1.md`,
DL-1626) asked that its "no security control changed" wording acknowledge two widened surfaces. Both
are now guaranteed rather than conventions:

- **L-2, `prepare` may run twice outside the exactly-once guard.** `deliver` runs every `ctx.read`
  transaction READ ONLY (`SET LOCAL transaction_read_only = on` after the tenant is set): a write in
  `prepare` fails with SQLSTATE 25006 and cannot be switched back (DL-1647).
- **L-1, a public function stores a permanent PDF.** `insertInvoiceRendition` now takes only a
  `RenderedInvoice` that `renderInvoiceRendition` returned in this process (a checked PDF bound to its
  company and invoice; compile-time brand plus a runtime registry), re-checks the bytes (magic, size,
  sha256) on a private copy, and re-checks in the inserting transaction that the invoice is a posted
  invoice of the company (DL-1648).
- **I-1, a stale remittance account.** When the render printed a remittance account, the insert also
  checks that it is still the designated, active account and otherwise fails retryably
  (`RenditionStaleError`, REMITTANCE_CHANGED); the outbox retry renders again (DL-1650). Residual: the
  check takes no row lock, so a maker-checker approval committing between the check and the store's
  commit stores the PDF as if it had been rendered just before the change — the same order as a
  render that finished just before the approval.
- **L-3, pool acquisition.** The worker pool fails a checkout after 30 s (`WORKER_DB_ACQUIRE_TIMEOUT_MS`)
  with a retryable error instead of waiting for ever behind connections held over SMTP (DL-1649).

| Check | Where | Gate |
|---|---|---|
| A write in `prepare` fails 25006; no inbox row, no `handle`; no switch back to read-write (SS-PLAT-456) | `packages/outbox/src/prepare-read-only.db.test.ts` | db tests |
| Unchecked, altered or other-tenant renders refused; stale remittance account refused as retryable, next render current (SS-PLAT-457) | `packages/modules/documents/src/invoice-rendition-guard.db.test.ts` | db tests |
| Full worker pool fails retryably within the bound (SS-PLAT-458) | `apps/worker/src/pool-acquire-timeout.db.test.ts`, `apps/worker/src/pool-size.test.ts` | db + unit tests |

## Amendment 5 note — correction, 2026-12-22 (T-0461 security review, DL-1659..DL-1661)

The note above is kept as written; the independent review of T-0461
(`.agent/evidence/T-0461/security-review-1.md`) found three of its statements stronger than the code.
They are corrected here.

- **L-2 bullet ("cannot be switched back").** SET cannot switch the transaction back, and now
  `commitAndContinue` is refused in a read-only transaction and a `prepare` that returns in another
  transaction (raw `COMMIT; BEGIN`) fails permanently with that transaction rolled back. SQL that
  commits twice or more on its own inside `prepare` is not caught; it is deliberate code (DL-1661).
- **L-1 bullet ("only a `RenderedInvoice`").** It held for the render, not for its input: a hand-built
  source was rendered and stored. `renderInvoiceRendition` now renders only a source that
  `loadInvoiceRenditionSource` returned (DL-1660).
- **I-1 bullet (stale remittance account).** The guard covers the render-to-store window only. The
  invoice email is a later event and attaches the stored PDF without checking the account, so if the
  remittance account is replaced between the store and the email, the customer gets a PDF with the
  old account while the email body shows the new one. A customer could pay into the old account.
  Open; carded as **T-0470** (DL-1661).
- **L-3 bullet (pool acquire timeout), side effect.** With the 30 s acquire timeout, the dead-letter
  queue's pg-boss default policy (2 immediate retries) could lose a Sync issue during about 90 s of a
  full pool; it now retries 20 times from 30 s with backoff, applied on upgrade too (DL-1659).

| Check | Where | Gate |
|---|---|---|
| `commitAndContinue` and `COMMIT; BEGIN` in `prepare` refused, no row (SS-PLAT-456) | `packages/outbox/src/prepare-read-only.db.test.ts` | db tests |
| Dead-letter queue policy on install and on upgrade (SS-PLAT-466) | `packages/outbox/src/dead-letter-policy.db.test.ts` | db tests |
| Hand-built or copied source refused before render; changed byte fails the hash (SS-PLAT-467) | `packages/modules/documents/src/invoice-rendition-guard.db.test.ts` | db tests |

## Amendment 5 note — correction 2, 2026-12-23 (T-0461 security re-review, DL-1669, DL-1670)

The two notes above are kept as written. The re-review (`.agent/evidence/T-0461/security-review-2.md`)
found these statements wrong or too narrow:

- **Dead-letter policy (correction 1, last bullet).** "20 times from 30 s with backoff" with a 1 h cap
  did not hold for real dead letters: pg-boss copies the retry limit, delay and backoff into a dead
  letter but not the cap, so the backoff was uncapped. The queue now retries every 300 s, 288 times
  (about 24 h), with no backoff (DL-1669, SS-PLAT-475 on a real dead letter). A dead letter that
  still fails is deleted by pg-boss after 7 days; the failure rows stay.
- **Ending the transaction (correction 1, first bullet).** The gap is any write committed after a raw
  `COMMIT` inside `prepare`, not only SQL that commits twice: `ctx.read` then fails, but the write
  stays. Still deliberate code (DL-1670). The transaction check no longer depends on session
  formatting (TimeZone).
- **T-0470 (correction 1, I-1 bullet).** Its scope now includes renditions stored before the printed
  account is recorded and the API PDF download behind the Salesforce link (DL-1670).

| Check | Where | Gate |
|---|---|---|
| A real dead letter has 288 retries every 300 s, no backoff (SS-PLAT-475) | `apps/worker/src/dead-letter-real-path.db.test.ts` | db tests |
| Queue policy on install and upgrade from the old defaults and from the DL-1659 policy (SS-PLAT-466) | `packages/outbox/src/dead-letter-policy.db.test.ts` | db tests |
| A `prepare` that sets TimeZone still succeeds (SS-PLAT-456) | `packages/outbox/src/prepare-read-only.db.test.ts` | db tests |

## Amendment 6 — 2026-12-23: a stored PDF whose remittance account is no longer in force is superseded, not handed out (T-0470, RQ-0256, DL-1684..DL-1687)

**Status of this amendment: Accepted** (2026-12-23, under the DL-0691 delegation for category
security, after the independent security review passed in round 3:
`.agent/evidence/T-0470/security-review-3.md`; DL-1703). The accepted text and
amendments 1–5 with their notes are unchanged. Security review 1
(`.agent/evidence/T-0470/security-review-1.md`) failed it (M-1, M-2); items 2–4 and the residual
risks below are corrected as that review listed (DL-1694..DL-1697), and items 6–8 are added.

Context: the T-0461 security review (L-3, `.agent/evidence/T-0461/security-review-1.md`) reproduced
an email whose body printed the new remittance account B while the attached stored PDF printed the
replaced account A. The store-time re-check (DL-1650) cannot help a PDF that was correct when stored.
Research: RQ-0256 (ATO tax-invoice content, Xero/QuickBooks/Odoo/Stripe behaviour, ACSC and bank
payment-redirection guidance).

1. **What a PDF prints is recorded with it** (migration 0118, DL-1684). `app.document_rendition` gets
   `remittance_printed` (`account` / `none`; NULL = unknown, for rows stored before 0118) and
   `remittance_bank_account_id` (the bank-account row id, never its number, BSB or name; a foreign
   key to `app.bank_account` of the same tenant and company). NULL never means "none printed".
   ADR-0079's "never in stored documents' metadata" concerns the clear details and is unchanged.
2. **Renditions stay immutable; later versions are appended** (DL-1684). A new table
   `app.document_rendition_reissue` (RLS ENABLE + FORCE, `tenant_isolation`, SELECT and INSERT for
   lf_app, immutable trigger, the PDF and sha256 CHECKs of 0103/0106) holds versions 2, 3, …, each
   naming the version it supersedes and why (`remittance_changed`, `remittance_unknown`). A reissue
   references its original by the original's unique key, so it exists only for a stored document of
   the same tenant and company. The current PDF is the highest version; the original stays byte for
   byte. Rule 5's "one rendition per invoice" now reads "one original per invoice". A BEFORE INSERT
   trigger (`app.document_rendition_reissue_chain`, search_path pinned) refuses a version that is not
   exactly the current version + 1 or whose `supersedes_id` is not the current version (review I-1).
3. **One rule for every exit** (`checkInvoiceRendition`, DL-1685, DL-1686). The current version may
   be handed out when it printed none, or its account is still the designated, active remittance
   account. Otherwise the exit hands out nothing and publishes `documents.invoice_pdf.requested`.
   The PDF job (`loadInvoiceRenditionSource`) treats a `remittance_changed` version as not stored:
   it renders the next version **from that version's snapshot** (item 6) and `insertInvoiceRendition`
   stores it under the same T-0461 checks (brand, bytes, posted invoice, account still in force at
   store). A concurrent reissue of the same version does not "lose quietly" (the first text said so;
   re-review I-4): when the other render has already committed, the chain trigger refuses this one
   with 23514 before the unique key is reached; the outbox retries the delivery, and the retry finds
   the new version in force and stores nothing. Only a truly simultaneous insert is resolved by the
   unique key without an error. An unknown account (stored before 0118) is decided by item 7, never reissued automatically.
4. **Email** (DL-1685, corrected by DL-1696). `storedInvoiceEmailHandler` locks the company's
   `ar_settings` row `FOR SHARE` before it loads the invoice body. That one lock keeps the
   designation fixed: a new designation updates the row, and archiving the designated account
   updates it too (the 0072 release trigger clears it), so neither can commit until the email
   transaction (and so the send) ends; body and PDF see one designation. (The first text said "locks
   both rows"; locking the bank-account row after `ar_settings`, while an archive locks them in the
   other order, deadlocked with 40P01 — review L-2 — so the bank-account lock was removed.) An
   outdated PDF sends nothing: the handler publishes the request with `purpose: 'invoice_email'` and
   ends; the reissue's stored event sends the email, once (dedupe key `invoice:<id>`). Without an
   outbox it fails retryably (`RenditionOutdatedError`). This replaces the store-to-email window that
   correction 1 described as accepted. **The email itself matches its PDF** (re-review M-3,
   DL-1700): subject, text and HTML body are built from the attached version's snapshot plus the
   remittance block in force and the payment link; a served PDF without a snapshot (item 7's
   provable case) gets a plain body that names no seller, ABN or customer (number, amount due, due
   date only) and says how to check the sender ("The attached invoice shows who it is from. If you
   are not expecting it, phone them on a number you already know."). Only the recipients (current
   Billing contacts), the payment link with its amount due, and the remittance account in force are
   read live. The account in force is the one the PDF prints when the PDF printed an account (the
   check holds the email otherwise); a PDF that printed none says "available on request" while the
   body may print the account designated since — the right account, so this is safe (re-review 3
   I-1). "Amount due" is live only with a payment link; without one it is the invoice total, even if
   part was paid while the email was held (re-review 3 I-3, card T-0489). **Approval delay:** a maker-checker approval of a new
   remittance account, or an archive of the designated one, waits for any invoice email being sent
   in that company. The SMTP transport now has a 10 s connection, 10 s greeting and 30 s socket
   timeout (review L-3; nodemailer's defaults allowed minutes), so a dead or silent mail server holds
   the approval for about 50 s at worst — after DNS resolution, and only for a server that stays
   silent. The 30 s socket timeout counts each silence, not the whole send, so a server that keeps
   answering slowly can hold the approval longer; no statement or transaction timeout is set in the
   worker or the database that would cut it off (the first text claimed "the transaction's own
   limits"; re-review I-2 found none). Releasing the lock before the send was rejected: the email would
   then send a PDF whose account could be replaced between check and send, which is the L-3 defect.
5. **API download and Salesforce link**: ADR-0143 amendment 3.

6. **A reissue changes only the remittance block** (review M-1, RQ-0256 F1 correction and F8,
   DL-1694). Every stored version carries `document_snapshot`: the printed document without bank
   details (seller name and ABN, customer name and ABN, number, dates, lines, totals, currency,
   pricing, branding with the logo bytes, accepted payment methods). It is NOT NULL on reissues and
   required on `document_rendition` whenever the marker is set; a CHECK refuses a `bankTransfer` key.
   A reissue renders the replaced version's snapshot unchanged plus the bank-transfer block of the
   account in force now; no invoice data is read live, so a later change of the company's legal name
   or ABN, the customer's name or the branding never alters an issued tax invoice. The snapshot holds
   data, not the template: fixed wording, layout and formatting come from the template code at the
   time of the reissue, so a later template change alters how a reissue looks but not what it states
   (re-review I-1; the first text said "nothing else is read live"). lf_app could insert a false
   snapshot as a valid next version, as it could a false PDF; that gives no new power (re-review I-3). The template prints no
   address, terms, footer or contact details today; anything added later belongs in the snapshot.
7. **PDFs stored before 0118** (unknown, no snapshot; DL-1694). The records cannot show that the
   printed seller and buyer details are unchanged (company and party have no history), so nothing is
   guessed. Such a PDF is in force as it is only when the company never had a remittance account
   approved and has none designated (0071 set none and 0072 allows one only by approval, so it printed
   none). Otherwise it is never attached, served or reissued automatically: the PDF job and the email
   fail permanently with `REISSUE_NEEDS_REVIEW` (a Sync issue naming the invoice) and the API answers
   `pdf_needs_review`; a person deals with it (T-0487).
8. **Request purpose** (review M-2, DL-1695). `documents.invoice_pdf.requested` and `.stored` carry
   `purpose`: `invoice_email` (posting, or a held email) or `reissue_only` (a download or the
   Salesforce link). A missing purpose — events queued before T-0470, when every request came from a
   posting — is `invoice_email`. The PDF job copies it onto the stored event and, for `reissue_only`,
   publishes the stored event only when it stored a new version; the email ignores `reissue_only`
   stored events. So opening a PDF never emails the customer, whether the invoice was never emailed,
   already emailed or already paid.

**Release condition:** card T-0487 (a person resolves legacy PDFs that need review, sends the held
email, and sees earlier versions) must be done before the first release (Docs/process/
release-conditions.md, DL-1702): until then a legacy PDF of a company that has had a remittance
account cannot be handed out or emailed at all.

Residual risks (for the security review): a customer who already received a PDF naming A keeps it
(notices are T-0485); with no renderer configured a held email waits, as a first render does today.
A GET of an outdated PDF writes at most one pending outbox event per invoice (ADR-0143 amendment 3;
the first text called this "bounded" without a limit — review L-1). Legacy PDFs of a company that has
had a remittance account are not handed out until a person handles them (item 7, T-0487).

| Check | Where | Gate |
|---|---|---|
| Printed account recorded, never the details; legacy = unknown; version 2 supersedes and keeps the original; reissues immutable, per tenant, need an original (SS-PLAT-488) | `packages/modules/documents/src/invoice-rendition-remittance.db.test.ts` | db tests |
| Reviewer L-3: no email with a replaced account; the reissue sends one email printing B; none-printed and unchanged send; legacy held; no outbox → retryable; designation locked during send (SS-PLAT-489) | `apps/worker/src/invoice-email-remittance.db.test.ts` | db tests |
| API download and Salesforce click: 409 `pdf_outdated` and a committed request, then the new PDF (SS-PLAT-490) | `apps/api/src/ar/invoice-pdf-remittance.db.test.ts` | api-db tests |
| The reissue table is in the cross-tenant suite | `packages/db/src/rls.db.test.ts` | db tests |
| Snapshot without bank details; reissue keeps seller, ABN, customer, colour after they change; legacy rules; chain and snapshot constraints (SS-PLAT-495) | `packages/modules/documents/src/invoice-rendition-snapshot.db.test.ts` | db tests |
| Upgrade: rows stored at 0117 survive 0118, read as unknown, constraints validated, a reissue must name them (SS-PLAT-495) | `packages/db/src/document-rendition-upgrade.db.test.ts` | db tests |
| A reissue-only request never emails: never emailed, already emailed, paid; held email still sends once (SS-PLAT-496) | `apps/worker/src/invoice-pdf-reissue-only.db.test.ts` | db tests |
| Lock before the body, archive blocked by `ar_settings` alone, no deadlock, inactive designation, worker wiring, SMTP timeouts (SS-PLAT-497) | `apps/worker/src/invoice-email-remittance.db.test.ts`, `packages/modules/email/src/sender-timeouts.test.ts` | db + unit tests |

## Amendment 7 — 2026-12-23: a legacy PDF that needs review is issued again only after a person's review (T-0487, RQ-0258, DL-1712..DL-1714)

**Status of this amendment: Accepted 2026-12-24** (security; under the DL-0691 delegation, after three
independent security reviews of T-0487, the last a PASS; DL-1776).

1. **Review record.** Migration 0119 (the round reserved 0120; corrected by DL-1738; renumbered at merge) adds `app.document_rendition_review` (tenant-owned, RLS ENABLE
   + FORCE, SELECT/INSERT only, immutable): the version reviewed, outcome `reissue` or `mismatch`,
   the three confirmations, reason, digest of today's snapshot, reviewer, time and the Sync issues
   it closed. Reviews are append-only; the latest for a version decides.
2. **Database rule.** A `remittance_unknown` row in `app.document_rendition_reissue` is refused
   unless the latest review of the version it supersedes is `reissue`. The PDF job (and any other
   path) therefore cannot issue a legacy invoice again without a person's decision.
3. **Render.** `loadInvoiceRenditionSource` keeps failing with `REISSUE_NEEDS_REVIEW` for a legacy
   version without such a review. With one, it renders a fresh first render from today's data
   (the snapshot is stored with it as for every PDF since 0118) after recomputing the digest; a
   digest that differs from the review's fails permanently with `REVIEW_OUTDATED` (the details
   changed after the person confirmed them; a new review is needed). The new version supersedes the
   legacy one with reason `remittance_unknown`.
4. **Held email.** The stored email handler is unchanged: the review queues the request with purpose
   `invoice_email` only when the email is held; the stored event then sends it once (`invoice:<id>`)
   with the new PDF and a body from its snapshot (amendment 6 item 4).
5. **Mismatch.** Nothing is rendered or sent; the legacy PDF stays blocked; the safe way forward is
   a credit note and a new invoice (RQ-0258 F4).
6. **Reminders** (DL-1715): `runOverdueReminders` skips an invoice whose invoice email is held.
7. **After security review 1** (2026-12-24, DL-1736..DL-1738; Proposed then, accepted
   by DL-1776):
   - *Mismatch rule.* A person who recorded `mismatch` for a version can never record `reissue` for
     that version; another person with `ar.invoice.pdf_review` can. "Same details" is the stored
     version (the old PDF never changes), so a change and change back of today's details cannot
     bypass it. Enforced by `recordRenditionReview` (409 `review_needs_another_person`) and the
     0119 guard trigger, which also sets `reviewed_at` itself. `reviewed_by` is trusted from the API
     (the database has no session user).
   - *One decision at a time.* While the latest review is `reissue` with today's digest, a new
     review is refused (409 `review_pending`); a stale digest means the job failed `REVIEW_OUTDATED`
     and a new review is allowed. Decisions are serialised by `lf.invoice_pdf_reissue:<id>`.
   - *Paid case.* The review shows whether the email goes out, to whom (masked) and what is owed
     (the AR open item). Nothing owed: purpose `reissue_only`, no email. At send time the stored
     email reads what is owed under the ledger's open-item advisory lock and sends nothing for a
     reviewed invoice that is paid or credited by then. Every invoice email states the balance
     owing, and the total and what was received when they differ; never the total as due.
   - *Reminders after a mismatch.* A mismatch leaves the Sync issues open and the email held, so
     reminders stay off and the invoice stays listed as needing action, until it is credited or
     another person issues it again.
   - *What "once" relies on.* One email per invoice relies on (a) `sendOnce`'s unique key
     `invoice:<id>` in `email_delivery`, written in the same transaction as the send, and (b) the
     per-invoice advisory lock `lf.invoice_email:<id>` taken before the dedupe check, so a parallel
     delivery waits and then finds the delivery row; the ledger's open-item lock, held while the
     amount owed is read and the email sent, serialises them as well (mutation run 2). A crash after the SMTP hand-off and before
     commit can still send twice (at-least-once SMTP, amendment 6); this is unchanged.
   - *Legacy failures.* A `REISSUE_NEEDS_REVIEW` failure recorded before failures carried an error
     code (T-0470 alone) is recognised by its message, in the held check and the Sync-issue match.

| Check | Where | How |
|---|---|---|
| Review table: RLS, immutability, trigger, permission mirrors (SS-PLAT-511) | `packages/modules/documents/src/invoice-rendition-review-rules.db.test.ts`, `packages/db/src/rls.db.test.ts` | db tests |
| Reviewed reissue, digest checks, refusal paths, held email once (SS-PLAT-511, SS-PLAT-512) | `apps/worker/src/invoice-pdf-review.db.test.ts` | db tests |
| Reminders skip a held invoice email (SS-PLAT-513) | `packages/modules/ar/src/reminders-held-email.db.test.ts` | db tests |
| Version list, marked downloads, review routes, permissions, step-up (SS-PLAT-509, SS-PLAT-510) | `apps/api/src/ar/invoice-pdf-versions.db.test.ts` | api-db tests |
| Invoice page: versions and review at 1440 and 390 with axe (SS-PLAT-509, SS-PLAT-511) | `tests/e2e/web/invoice-pdf-versions.spec.ts` | Playwright |
| Email preview, nothing owed, owed at send time, part paid (SS-PLAT-526); mismatch needs another person (SS-PLAT-527); pending, parallel reviews, parallel deliveries (SS-PLAT-528); Sync-issue scope, legacy failures, mismatch keeps issues open (SS-PLAT-529) | `apps/worker/src/invoice-pdf-review.db.test.ts`, `packages/modules/documents/src/invoice-rendition-review-rules.db.test.ts`, `apps/api/src/ar/invoice-pdf-versions.db.test.ts`, `tests/e2e/web/invoice-pdf-versions.spec.ts` | db, api-db, Playwright |

### Amendment 7, re-review 1 additions — 2026-12-24 (T-0487 re-review 1, DL-1760, DL-1761; accepted, DL-1776)

- A held invoice email is sent once after a `reissue` decision whatever is owed. When nothing is
  owed at send time, the email says so and has no payment section, bank details or link (DL-1756).
  This replaces the rule "nothing owed, no email" of DL-1736, so an invoice no longer stays held
  without an email: if a payment is later reversed, the invoice is reminded as usual (L-5).
- A `reissue` whose PDF request failed with REVIEW_OUTDATED no longer keeps the invoice pending
  once the details are back as reviewed. A new decision replaces it and closes that failure's Sync
  issue (L-8).
