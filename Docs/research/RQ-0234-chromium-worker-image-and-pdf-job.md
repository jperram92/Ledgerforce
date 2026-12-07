---
id: RQ-0234
title: How to ship headless Chromium in the worker image and run invoice PDF rendering as a worker job
status: answered
opened: 2026-12-07
resolved: 2026-12-07
opened_by: claude
linked_tasks: [T-0119]
linked_adrs: [ADR-0045, ADR-0043, ADR-0079, ADR-0136]
superseded_by:
---

# RQ-0234 — Chromium in the worker image; invoice PDF rendering as a worker job

Supersedes the open checks of RQ-0135 (which stays as history, marked superseded).

## Questions

Q1. Which way of shipping Chromium keeps the worker image inside DL-1240 (no package manager, no OS
OpenSSL in the api/worker/setup images) and the ADR-0043 image gate (grype `--fail-on high`, no
`--only-fixed`, no ignore list) green: Alpine's distribution `chromium` with `executablePath`; the
Chromium build pinned by playwright-core 1.63.0 in a Debian-slim worker stage; or a separate
pdf-worker image based on a vendor Chromium image?

Q2. Sandboxing: does Chromium run with its sandbox in the hardened compose service (non-root,
`cap_drop: [ALL]`, `no-new-privileges`, read-only root, Docker's default seccomp)? What does
`--no-sandbox` expose and what compensates?

Q3. Where is the PDF stored, and how is the job idempotent, tenant-scoped, retried and dead-lettered?

Q4. Does the stored PDF break ADR-0079 (the remittance account number is decrypted only in the
document render path)?

## Sources consulted

| # | Source | Retrieved | Fact used |
|---|---|---|---|
| S1 | playwright-core 1.63.0 `types/types.d.ts` (installed, `node_modules/.pnpm/playwright-core@1.63.0`) line 23899 | 2026-12-07 | `chromiumSandbox`: "Enable Chromium sandboxing. Defaults to `false`." |
| S2 | playwright-core 1.63.0 `lib/coreBundle.js` lines 43346-43347, 34867 | 2026-12-07 | Unless `chromiumSandbox === true` the launcher appends `--no-sandbox`; the default switch list includes `--disable-dev-shm-usage`; `--headless` is passed when `headless` is set; `executablePath` launches the given binary with the same switches. |
| S3 | playwright-core 1.63.0 `browsers.json` | 2026-12-07 | The pinned build is chromium revision 1243, "Chrome for Testing" 153.0.8010.12 — a glibc (Debian/Ubuntu) build. |
| S4 | RQ-0135 (Playwright Docker documentation, opened 2026-11-11) | 2026-11-11 | Browser and Playwright versions should match; custom images need the browser binaries and OS dependencies; the docs list Ubuntu images and warn about musl distributions. |
| S5 | `scripts/security/scan.mjs` lines 199-228; `.github/workflows/security.yml` images job | 2026-12-07 | The gate builds every shipped target (api, worker, setup, web), inventories it with syft and fails on any High/Critical grype match, fixed or not. The workflow is human-owned (infra/AGENTS.md). |
| S6 | `infra/docker/Dockerfile` (node-runtime, apk-static, backup stages); DL-1240; DL-0248 | 2026-12-07 | node-runtime removes apk-tools, libssl3, libcrypto3; the backup stage installs OS packages through a statically linked apk copied from `apk-static` — an established pattern. |
| S7 | Puppeteer troubleshooting guide, "Running on Alpine" (https://developer.chrome.com/docs/puppeteer/troubleshooting) | 2026-12-07 (search result summary; the host was not reachable for a full read) | Alpine's `chromium` package is driven through `executablePath`; the binary name (`chromium-browser` or `chromium`) differs by Alpine branch, so verify it in the built image. |
| S8 | Community reports (fly.io, dev.to, n8n forums; search 2026-12-07) | 2026-12-07 | Playwright's downloaded browsers do not run on musl; working Alpine setups point Playwright at the distribution binary. |
| S9 | `packages/outbox/src/deliver.ts`, `apps/worker/src/outbox-worker.ts`, `sync-issue-worker.ts` | 2026-12-07 | Outbox deliveries are pg-boss jobs: per-handler inbox row (exactly-once effect), backoff 1 min → 6 h, ten retries, dead letter at once for `retryable === false`, every dead letter becomes a Sync issue with one-click retry. |
| S10 | Migration 0045 (`app.document_attachment`); `.claude/skills/migration` | 2026-12-07 | The existing document store allows owner_type `bill_inbox_item`/`supplier_bill` only; widening the CHECK needs `DROP CONSTRAINT`, which the migration rules forbid. |
| S11 | ADR-0079 acceptance control 4 | 2026-12-07 | "Only in the document render path. The clear value is never written to the outbox, logs or stored documents' metadata." |
| S12 | Comparable systems: Odoo (`ir.attachment` stores the rendered invoice PDF on first print, `report_name`/`attachment_use` re-serves it), ERPNext (prints on demand, optional "Attach Document Print"), Gotenberg (a separate Chromium container behind HTTP) | recalled from the projects' public source/docs; not re-fetched (network blocked) | Storing the rendered posted-invoice PDF once and re-serving it is the common ERP behaviour; a separate rendering container is the common SaaS pattern when rendering untrusted HTML. |

Network note: playwright.dev, pkgs.alpinelinux.org and dl-cdn.alpinelinux.org were not reachable from
this session, so the Alpine package's exact dependency set could not be listed. The Dockerfile
therefore asserts the properties itself at build time (fail closed), and CI must confirm them.

## Findings

**Q1 — image.**

1. *Pinned Playwright build on Alpine:* impossible — the pinned build is a glibc binary (S3, S4, S8).
2. *Debian-slim worker stage with the pinned build:* runs, but the stage needs ~80 Debian packages
   (libnss3, libgbm1, libx11 family, glib, fonts). The gate has no `--only-fixed`; Debian bookworm
   carries many open High CVEs that Debian marks "no-DSA"/"will not fix" in exactly those libraries,
   so the worker scan would go red with nothing to upgrade — remediation impossible, weakening the
   gate forbidden (ADR-0043). The pinned Chromium also ages between Playwright upgrades and is
   invisible to syft (not a package), so its own CVEs would not be inventoried at all.
3. *Separate pdf-worker image from a vendor Chromium image (e.g. a Chromium/Gotenberg base):* a new
   shipped target means a new matrix entry in the human-owned security workflow, a second
   consumer of the outbox queue (or a dedicated queue and dead-letter path), and another base whose
   CVE stream is the vendor's. Isolation gain is real but small here (see Q2: the renderer sees no
   untrusted active content). Kept as the fallback if the build-time assertions fail.
4. *Alpine `chromium` in the worker target, installed with the static apk (backup pattern, S6):*
   musl-native, upgraded by Alpine within days of each Chrome stable release, inventoried by syft as
   an apk package so grype matches its CVEs (the gate sees what we ship), and the apk binary is
   removed again so the image keeps "no package manager". Playwright drives it through
   `executablePath` with the same switches (S2). Version skew: Alpine ships the current stable
   Chromium while playwright-core 1.63.0 was built against 153; CDP is backwards-compatible for the
   calls we use (newContext, route, setContent, pdf), and the build runs a real render so any break
   fails the image build, not production.

**Q2 — sandbox.** Playwright passes `--no-sandbox` unless `chromiumSandbox: true` (S1, S2). The
Chromium sandbox needs unprivileged user namespaces or a setuid helper; in the compose service
(`cap_drop: [ALL]`, `no-new-privileges`, Docker's default seccomp which denies `unshare`/`clone`
with namespace flags to processes without CAP_SYS_ADMIN) neither is available, and enabling it would
need a custom seccomp profile or added capabilities — a larger attack surface for the whole worker.
`--no-sandbox` means a renderer exploit runs with the worker's privileges (lf_app DB credentials,
SMTP/Stripe/KMS settings). The exploit needs attacker-controlled active content. Compensating
controls already enforced (ADR-0045 rules 1-3, `pdf.ts`, tested): templates are code, every
interpolated value is HTML-escaped; JavaScript is disabled per context; every network request is
aborted (offline context + route abort); images are inline data URIs validated at upload (T-0165).
Plus container controls: non-root, no capabilities, no-new-privileges, read-only root, default
seccomp. Residual risk: a parser bug (HTML/CSS/font/image decoder) reachable through tenant-supplied
text or the tenant logo PNG. Accepted with the gate keeping Chromium current; revisit (separate
pdf-worker container with no secrets) if templates ever accept tenant HTML.

**Q3 — job and storage.** The PDF handler is an outbox handler on `ar.invoice.posted`, so its job is
the outbox delivery job (S9): idempotent per (event, handler) by the inbox row; per invoice by a
UNIQUE key on the stored file (a second event for the same invoice — e.g. a Sync-issue retry — finds
the row and renders nothing); tenant-scoped by `withTenant` + RLS; retried with the outbox backoff;
dead-lettered into a Sync issue. Chromium failures and timeouts are retryable; a missing invoice, a
non-PDF output or a file over 10 MB is permanent (`retryable = false`) so it reaches the Sync issues
inbox at once. Storage: `app.document_attachment` cannot take invoices without dropping its CHECK
(S10), so a new append-only table `app.document_rendition` mirrors its shape (bytea, ≤ 10 MB,
sha256, `application/pdf`, immutable trigger, RLS ENABLE + FORCE, SELECT/INSERT for lf_app) with
`UNIQUE (tenant_id, company_id, document_type, document_id)`. `document_type` is checked by format
(not an enumerated list) so statements and adjustment notes can be added later without dropping a
constraint; the code accepts only `customer_invoice` for now. Bytea storage follows the existing
self-hosted pattern (no object store in the compose stack).

**Q4 — ADR-0079.** The handler renders in the document render path (loadInvoiceDocument + KMS) and
stores the PDF bytes; the row's metadata (file name, size, sha256, ids) carries no account number.
The PDF is the customer-facing document that already carries it in every email. Compliant with
control 4; recorded in ADR-0136.

## Conclusion (confidence: medium-high)

- Ship Alpine's `chromium` (plus `font-liberation`, metric-compatible with Helvetica/Arial used by
  the templates) in the `worker` target through the static apk, then remove apk; assert at build time
  that no apk binary and no OS OpenSSL remain, that the Chromium binary exists, and that a real
  render produces a PDF. Expose the path as `LF_CHROMIUM_EXECUTABLE_PATH`. No new shipped target, no
  change to the security workflow.
- Keep Playwright's default `--no-sandbox` with the compensating controls above (ADR-0136).
- Render on `ar.invoice.posted` in an outbox handler registered before the email handler; store once
  in `app.document_rendition` (migration, local number 0103).
- CI must confirm: (a) the worker image builds — in particular the "no OS OpenSSL" assertion with
  chromium installed and the build-time render; (b) the worker image scan is green; (c) the install
  smoke renders a PDF inside the running worker container. If (a) fails on OpenSSL or (b) cannot be
  remediated, fall back to finding 3 (separate pdf-worker target) under a new ADR.

## Follow-ups

- T-0390: the email handler attaches the stored rendition instead of rendering again (when the
  document carries no payment link), so email and stored PDF are byte-identical.
- T-0391: authorised download of the stored PDF through the API and the Salesforce PDF link
  (RQ-0135 check 4), plus statements/adjustment notes as further `document_type`s.
