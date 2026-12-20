---
id: RQ-0249
title: Invoice email from the stored PDF; a render queue with per-tenant fairness; an invoice size cap; the SMTP URL as a compose secret
status: answered
opened: 2026-12-15
resolved: 2026-12-15
opened_by: claude
linked_tasks: [T-0390, T-0393, T-0391]
linked_adrs: [ADR-0136, ADR-0046, ADR-0139, ADR-0008]
superseded_by:
---

# RQ-0249 — Invoice email from the stored PDF, render queue, size cap, SMTP compose secret

## Question

T-0390 finishes T-0119 AC-3 and the PDF security review's M-2 (DL-1507,
`.agent/evidence/T-0392/security-review-1.md`). Open points:

- **Q1 Payment link.** With a payment link (T-0073) the email's PDF differs from the stored one.
  Should the email keep rendering in that case, or should the stored rendition carry the link, or
  should the link live in the email only?
- **Q2 Render off the outbox consumer.** How can rendering leave the single outbox consumer
  (batchSize 1) without losing the outbox guarantees (inbox exactly-once, retries 1 min → 6 h,
  dead letter → Sync issue with one-click retry)? Which mechanism gives per-tenant fairness?
- **Q3 Ordering.** How does the email learn that the PDF is stored, and what happens when it is not
  (AC-3)?
- **Q4 Size cap.** Which bound makes an invoice fail permanently (`TOO_LARGE`) before Chromium,
  without refusing an invoice the ledger already accepts?
- **Q5 SMTP secret.** How does `LF_SMTP_URL` (it may carry credentials) reach the worker as a
  compose secret, optional, without breaking `docker compose up` on an install that never set it?
- **Q6 DL-1514.** Now that the stored PDF exists, should an invoice email still need a renderer?

## Why it matters

Design §5.6/§5.7 and ADR-0008: emails and documents come from idempotent outbox handlers with
retries and Sync issues. M-2: one tenant's large invoices hold the only outbox consumer for up to
~60 s per invoice (PDF job + email render), delaying every tenant's outbox. A tax invoice emailed
must carry the invoice (DL-1514). `LF_SMTP_URL` as a plain variable puts a credential in the env file
and `docker inspect` (DL-1469).

## Sources consulted

Network note: vendor web pages were not fetched in this session; facts below come from code and
files in this repository and in `node_modules`, and from measurements in this session. Comparable
product behaviour in S8 is from product knowledge and marked as such.

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | `node_modules/pg-boss` 12.37.1 `dist/types.d.ts` (`JobOptions.group`, `GroupOptions {id, tier}`, `WorkConcurrencyOptions {localConcurrency, localGroupConcurrency, groupConcurrency}`) | 2026-12-15 | library source (pinned version) | A job may carry `group: { id }`; `work()` accepts `localConcurrency` (workers per node) and `groupConcurrency` ("Limit concurrent jobs per group globally across all nodes (database tracking)"). |
| S2 | same, `dist/plans.js` fetch plan (lines ~2196-2390) | 2026-12-15 | library source | With `groupConcurrency`, the fetch excludes jobs whose group already has `limit` jobs `active` (a probe on the job table, index `job_i7 (name, group_id) WHERE state='active'`), and ranks candidates per group (`ROW_NUMBER() OVER (PARTITION BY group_id ORDER BY id)`) so one fetch takes at most `limit - active` jobs of a group. Plain SELECT/UPDATE on `pgboss.job`: works for an lf_app runtime instance with the existing grants. |
| S3 | `packages/outbox/src/{outbox,deliver,queue,install,sync-issues}.ts`, `apps/worker/src/{outbox-worker,sync-issue-worker}.ts` | 2026-12-15 | repository | Delivery is per event (all handlers of the topic, one inbox row per (event, handler)); the job is `{tenantId, eventId}`, id = event id; dead letters go to `outbox.deliver.dead` and become Sync issues whatever queue they came from (the dead-letter worker reads only the job data and our output); one-click retry (`bossRequeue`) always sends to `outbox.deliver`. |
| S4 | `packages/db/migrations/0035_*.sql` lines 59, 62 | 2026-12-15 | repository | `invoice_line.line_no BETWEEN 1 AND 1000`, `description` 1-1000 characters: a posted invoice has at most 1,000 lines of at most 1,000 characters. |
| S5 | `packages/modules/ar/src/invoice-settings.ts` (`MAX_LOGO_BYTES = 512 KiB`) | 2026-12-15 | repository | The logo is at most 512 KiB, inlined as base64 (≈ 683 KiB of HTML). |
| S6 | Experiment X1 below | 2026-12-15 | measurement | Render time and HTML size by line count with the real renderer. |
| S7 | `packages/db/src/env.ts` (`readSecret`), `apps/api/src/config.ts` optional provider secrets (T-0356), `infra/compose/compose.yaml` and `secrets/none`, RQ-0242 F8 / S12 | 2026-12-15 | repository + prior research | `readSecret` refuses an empty `_FILE`; T-0356 made provider keys optional file secrets defaulting to the tracked empty `secrets/none` because a missing secret file stops `docker compose up`; the api treats an empty secret file as "not configured". |
| S8 | Comparable systems (product knowledge, pages not fetched): Xero and QuickBooks Online email a PDF of the invoice with a "view/pay online" button in the email body; Stripe's hosted invoice email links the hosted payment page from the body, and its PDF is regenerated on demand | 2026-12-15 | secondary (product knowledge) | Putting the payment action in the email body (not only in the attached document) is common; the document of record is the invoice, the payment page is separate and can change (amount due after part-payment, link expiry). |
| S9 | `node:url` WHATWG `URL` in Node 22: `new URL(bad)` throws `TypeError: Invalid URL` with the input on `error.input` | 2026-12-15 | runtime behaviour (checked with `node -e`) | A logged URL parse error can carry the input — for `LF_SMTP_URL`, the password — so the parse error must be replaced by one that names only the variable. |
| S10 | `.agent/evidence/T-0392/security-review-1.md` M-2, L-2; DL-1507; DL-1514; ADR-0136 amendments 1-2 | 2026-12-15 | repository | The required fix shape: own queue with concurrency and per-tenant fairness, permanent `TOO_LARGE` cap, email attaches the stored rendition; no PDF-less tax-invoice email. |

### X1 — render time by invoice size (real Chromium, 4 vCPU, `/usr/bin/google-chrome`)

| Lines | Description | HTML bytes | PDF bytes | Render ms |
|---|---|---|---|---|
| 50 | 60 chars | 12,485 | 23,303 | 2,278 (first render, browser launch) |
| 250 | 60 chars | 53,485 | 32,668 | 272 |
| 1,000 | 60 chars | 207,235 | 68,548 | 625 |
| 1,000 | 1,000 chars, words | 1,146,235 | 391,230 | 1,654 |
| 1,000 | 1,000 chars, `a&b<c ` (escape-heavy) | 2,304,235 | 415,922 | 1,574 |
| 2,000 | 1,000 chars, words | 2,290,235 | 763,171 | 3,186 |
| 5,000 | 1,000 chars, words | 5,722,235 | 1,880,773 | 16,659 |

Time grows faster than linearly past the ledger's limit (2,000 → 5,000 lines: 2.5× the size,
5.2× the time). The largest invoice the database accepts (S4) renders in under 2 s here, with at
most ≈ 3 MB of HTML even with escapes and the largest logo (S5).

## Findings

1. **Q1 — The stored PDF is the document; the link goes in the email body.** The stored rendition is
   rendered once at posting and is also what the authorised download and the Salesforce PDF link
   will serve (T-0391). A payment link printed into it would go stale (amount due after part
   payment, a deactivated link) while the record copy must not change (append-only, ADR-0136 rule
   6). Comparable systems put the pay action in the email body (S8). *Decision:* the email always
   attaches the stored rendition byte for byte (same sha256) and never renders; with a payment link
   the "Pay online" link and the amount due are in the email's text and HTML body only. The worker
   registers no payment-link provider today, so no current install changes behaviour; the rendering
   email handler (`invoiceEmailHandler` with a renderer) stays for callers that render in-process.
2. **Q2 — A second outbox queue, not a new job type.** Routing the render through the outbox keeps
   every guarantee for free (S3): the PDF handler moves to a new event `documents.invoice_pdf.requested`
   that `enqueue` sends to the queue `outbox.render` (same job shape `{tenantId, eventId}`, same
   options as `outbox.deliver`, same dead-letter queue, so Sync issues and one-click retry work
   unchanged). The worker consumes `outbox.render` with its own consumer (`localConcurrency: 2`),
   so a slow render never holds `outbox.deliver`. *Fairness:* each render job carries
   `group: { id: tenantId }` and the consumer fetches with `groupConcurrency: 1` (S1, S2): at most one
   render per tenant at a time across all workers, so a tenant with 1,000 queued invoices takes one
   slot and every other tenant's next render takes the other. The one-click retry must send a
   render event back to `outbox.render` (S3 shows it always used `outbox.deliver`): `bossRequeue`
   now reads the event's topic in the caller's tenant transaction and routes it the same way.
   Alternatives: a bespoke render job type with its own failure table (rejected: duplicates the
   Sync-issue machinery); `localGroupConcurrency` (rejected: per node only); a per-tenant queue
   (rejected: unbounded queue count, owner-only DDL).
3. **Q3 — The email follows the stored PDF.** The PDF handler stores the rendition and, in the same
   transaction, publishes `documents.invoice_pdf.stored` (payload `partyId`, `renditionId`); the
   invoice email (`email.invoice_posted`, same handler name, so its dedupe and Sync issues keep
   their meaning) subscribes to that topic in the worker. So the email is sent right after the PDF
   exists, a permanent render failure produces one Sync issue (the render's) and no email, and the
   email never waits by retrying. *AC-3:* if the stored rendition is nevertheless missing when the
   email runs (a hand-made event, a retried email whose rendition the cap refused), the handler
   fails **retryably** (`RenditionMissingError`, `retryable: true`) and renders nothing; it never
   sends a tax-invoice email without the invoice.
4. **Q4 — Cap: 1,000 lines and 4 MiB of HTML, checked before Chromium.** The cap equals the
   database's line limit (S4) so no invoice the ledger accepts loses its PDF, and the HTML bound
   (4 MiB) is above the largest valid HTML (≈ 3 MB, X1 + S5) and below the size where X1's renders
   approach the 30 s timeout on slower machines. Either bound exceeded → `RenditionError('TOO_LARGE')`
   (`retryable: false`): dead letter at once, a Sync issue, no retry schedule, no render. The
   existing 10 MB PDF output limit stays. The cap is defence in depth against a future line-limit
   change or template growth rather than a limit users meet today.
5. **Q5 — `LF_SMTP_URL_FILE` as an optional compose secret.** Same pattern as T-0356 (S7): compose
   declares `smtp_url: { file: '${LF_SMTP_URL_SECRET:-./secrets/none}' }`, mounted by the worker
   only, `LF_SMTP_URL_FILE=/run/secrets/smtp_url`; `LF_SMTP_FROM` is a plain variable
   (`${LF_SMTP_FROM:-}`, an address is not a secret). The worker reads both with an optional reader:
   an empty file and an empty `LF_SMTP_FROM` mean "email not configured" (as today); exactly one of
   them set is a start-up error naming the variables (a half configuration silently sending nothing
   was the old behaviour and hides a mistake); `LF_SMTP_URL` and `LF_SMTP_URL_FILE` both set is an
   error (`readSecret` rule). Errors never contain the URL: the WHATWG parse error carries its input
   (S9), so it is replaced by a message naming only the variable. `init-secrets.sh` creates no SMTP
   file (the operator's credential, as with provider keys).
6. **Q6 — DL-1514 revisited: the outcome stands, the gate moves.** A tax-invoice email still never
   goes out without the invoice (DL-1514's reason holds; ATO tax invoice rules require the document,
   not a promise of it). But the gate is now the stored PDF, not a renderer in the same process: the
   worker registers the stored-PDF email whenever SMTP is configured, and it fires only on
   `documents.invoice_pdf.stored`. Without a renderer no PDF is stored and no invoice email is sent,
   exactly as before, and nothing dead-letters. With T-0393's separate renderer container, the worker
   that sends email no longer needs Chromium at all. The PDF requester and the render consumer stay
   registered only with a configured renderer (ADR-0136 amendment 1: nothing queues or dead-letters
   without one).

## Conclusion

Answered: Findings 1-6 are the decisions (DL-1571..DL-1575); ADR-0136 amendment 3 and ADR-0046
amendment 1 record them.

## Residual risks and follow-ups

- Rendering still runs inside its delivery transaction (ADR-0136 accepted trade-off): two render
  connections can be held for up to 30 s each; the worker pool grows from 4 to 6 connections.
- Invoices posted while no renderer was configured never get a PDF or email; a backfill is not in
  scope (as before T-0390).
- With a separate renderer container (T-0393), that container should consume `outbox.render` and the
  requester must be registered where `ar.invoice.posted` is delivered — revisit there.
