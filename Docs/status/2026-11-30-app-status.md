# LedgerForce — where the app is at (2026-11-30)

Branch `claude/loving-lovelace-nozqpk`. This is a point-in-time snapshot. The live state is always
the backlog (`.agent/backlog/README.md`), `.agent/HANDOVER.md` and the success-scenario register
(`Docs/specs/success-scenarios.md`).

## 1. In one paragraph

LedgerForce is a double-entry accounting system (small-business ERP) for companies that sell
through Salesforce. All ledger writes go through one posting engine, posted entries cannot be
changed (corrections are reversals), and every tenant is isolated by PostgreSQL row-level
security. The MVP use cases have been built:
- quote-to-cash from Salesforce and Stripe;
- supplier bills and payment batches;
- bank reconciliation;
- month-end close;
- credit notes and refunds;
- reports;
- the setup wizard;
- self-hosting and backups.

Almost all of it is built and green locally, but none of it is on `main` yet. The remaining
product-owner gates are the Codex cross-review and the merge to `main`.

## 2. Numbers

| What | Count |
|---|---:|
| Backlog cards | 220 (3 done, 146 review, 36 verifying, 2 in progress, 26 todo, 7 blocked) |
| Success scenarios in the register | 370 |
| Golden postings (expected journals, GP-001 to GP-057) | 47 numbered postings, several with sub-cases |
| ADRs | up to ADR-0127 |
| Research records | 133 |
| Database migrations | 0001 to 0093 (next is 0094) |
| Web screens with Playwright specs | 34 spec files in `tests/e2e/web/` |
| Task folders with evidence | 191 under `.agent/evidence/` |

**What the statuses mean.**
- **review:** the card passed `verify.sh`. Only gate 2c (coverage baseline) and gate 8 (Codex
  cross-review) are pending, by design.
- **verifying:** the card is built and tested, but gate 4 (golden guard, ADR-0047) waits until the
  golden-postings approval record is on `main`. Only the owner can merge it there.

## 3. What it can do (by use case)

| Use case | What works today |
|---|---|
| **UC-01 Closed Won → invoice** | The Salesforce connector (CDC/Pub-Sub with a polling fallback) creates draft invoices. The invoice list and detail screens have "Show me the journal" (the posting-engine preview). Invoices are approved with segregation of duties and step-up. Numbering is gapless. Invoice PDFs and branding are supported. |
| **UC-02 Monthly batch billing** | Batch preview, approval and posting. Batch screens at `sales/batches`. |
| **UC-03 Payment received** | Stripe webhooks become receipts and allocations. Receipts screen. Write-back of the paid status to Salesforce. |
| **UC-04 Follow-up / single-supply contracts** | Aged receivables. Prepayments on single-supply contracts (GST attributed on receipt), cash-basis final invoices, cancellation and refund, contract variations (GP-057), and BAS preparation that never shows a negative label (T-0218). |
| **UC-05 Supplier bills** | Bill entry and approval. A bills inbox fed by an IMAP mailbox (OAuth2 for Microsoft/Google, destination guard), a Mailgun webhook and now a SendGrid Inbound Parse webhook (T-0223). Attachments are checked and stored. |
| **UC-06 Pay suppliers in a batch** | Payment batches with ABA file output, approval and cancelling an unreleased batch. Supplier bank-detail changes need approval, and a security notice is sent to Owners and Finance Admins. Failed and undeliverable notices are listed, and the shell shows an alert (T-0219/T-0220). |
| **UC-08 Bank reconciliation** | Statement import, suggested matches, the match and reconciliation screens, and a bank-rule preview. |
| **UC-10 Month-end close** | Period locking, the close screen, control-account exceptions, and the audit log. |
| **UC-11 Credit note and refund** | Credit notes. Stripe refunds with idempotency keys, a "check with Stripe" step and a safe resend. GST adjustments. |
| **UC-12 Sales rep sees the money** | A read-only mirror of invoices and payments in Salesforce and an LWC Account component. Proving these in a scratch org is still pending. |
| **Platform** | Multi-tenant row-level security (ENABLE + FORCE) with a cross-tenant suite. OIDC sign-in and MFA step-up. Role-based access with segregation-of-duties rules. CSRF protection, rate limits and security headers. An append-only audit log with a hash chain. Envelope-encrypted secrets. The setup wizard steps and the users screens. Docker Compose self-host install, nightly backup with a restore drill, and a least-privilege backup role. |
| **Reports** | Trial balance, profit and loss, balance sheet, GL detail, aged receivables and payables, control exceptions, audit log. |

The full screen list is in the router (`apps/web/src`):
- `sales/*`: invoices, batches, credit notes, receipts
- `purchases/*`: bills, inbox, payment batches, bank details
- `bank/*`: statements, match, reconciliation
- `accounting/*`: chart, journals, posting profiles, close
- `reports/*`
- `settings/*`: company, tax, billing, approvals, bank accounts, bills mailbox, remittance account,
  security notices, sync issues, users, setup and opening balances

## 4. What is still pending

### Owner gates (only the product owner can do these)
1. **Codex cross-review, then merge this branch to `main`.** About 35 cards are at `verifying`
   because the golden guard only trusts an approval record once it is on `main`. After the merge,
   re-run `bash scripts/agent/verify.sh --task T-NNNN` on each one and re-record the coverage
   baseline (T-0128).
2. **MVP gate:** the pilot month and the gate evidence pack (T-0098, T-0099). Releases and phase
   gates remain with the owner.

### Being built now (round 17)
- **T-0291:** fix the zero-amount customer-prepayments line on a cash-basis single-supply receipt
  (a counterexample found by a property test).
- **T-0289:** acknowledge a no-recipient security notice, so it joins the shell alert.
- **T-0283:** the `credit_note_bas` company setting (GST-ADJ on credit notes).
- **Independent security review** of ADR-0126 (SendGrid inbound) and ADR-0127 (notice visibility).

### Ready to build (todo)
- **Accounting follow-ups**
  - T-0292: narrow the variation date-order refusals; GST on a change is measured as a difference.
  - T-0293: numbered adjustment-note documents.
  - T-0205, T-0206: single-supply receipts limit and tax invoice on an open contract.
  - T-0284: single-supply lifecycle properties.
  - T-0124, T-0125: settling opening AR/AP items and their cash-basis GST.
- **Payments:** T-0057 (payment confirmation posting and remittance advices; blocked), T-0162
  and T-0163 (GP-009 confirmation preview and screen), T-0130 (Stripe payouts).
- **Inbox transports**
  - T-0224: Postmark and AWS SES inbound.
  - T-0287: confirm the SendGrid and Mailgun retry facts against the live services.
  - T-0235: upload limits from config.
  - T-0238: unattended OAuth grants.
- **Ops:** T-0228 (point-in-time recovery), T-0119 (Chromium in the worker image for PDFs).
- **Setup:** T-0182 (the full setup wizard end to end), T-0201 (Xero opening-balance reader).
- **Needs a Salesforce scratch org:** T-0110, T-0111, T-0290.

### Blocked
- **T-0048:** bad-debt write-off.
- **T-0166 / T-0167:** accounting-review provenance work.
- **T-0103:** Windows process-tree termination for the conductor.
- **T-0097 and T-0122:** superseded and kept for history.

### Known limits of this environment
- ato.gov.au and legislation.gov.au cannot be reached from the build sandbox. Research records say
  when a legal point comes from search extracts or recall rather than the primary law.
- Live Salesforce scratch orgs, Stripe test mode and real inbound-email providers have not been
  exercised. Contract tests use recorded fixtures and published test vectors.

### Later phases
- Phase 1 (T-0100): payroll bridge, full BAS, collections, Rules Studio.
- Phase 2 (T-0101): multi-entity, deferred revenue, Peppol.

## 5. Showing the app working with Playwright screenshots

Every screen has a Playwright spec in `tests/e2e/web/`. Each spec:
- starts the real React app with Vite;
- fakes the API per test with `page.route`, using the real API response shapes;
- signs in as a given role;
- takes full-page screenshots at 1440 px (desktop) and 390 px (phone), with an axe accessibility
  check.

So you do **not** need a database, Salesforce or Stripe to see the screens. The screenshot helper is
`evidence(scenarioId, slug)` from `@ledgerforce/testing/evidence`
(`packages/testing/src/evidence/fixture.ts`).

### Prerequisites
- Node.js 22 and pnpm (`corepack enable`).
- Chromium for Playwright:
  - In the agent sandbox, Chromium is pre-installed; do not run `playwright install`.
  - On your own machine, run `pnpm exec playwright install chromium` once. It must match the
    pinned `@playwright/test` version.

```bash
pnpm install --frozen-lockfile
```

### Option A — a showcase run that does not touch the repository (recommended)

Normally a spec writes its screenshots into `.agent/evidence/<task>/` and appends to that folder's
`manifest.json`, which are tracked files. Setting `LF_EVIDENCE_ONLY_TASK` to a name that is not a
task sends every spec's screenshots to a temp folder instead (`packages/testing/src/evidence/destination.ts`):

```bash
export TMPDIR="$PWD/.showcase-tmp" && mkdir -p "$TMPDIR"
```

```bash
LF_EVIDENCE_ONLY_TASK=SHOWCASE pnpm exec playwright test tests/e2e/web --trace off --workers=2
```

The screenshots land in `.showcase-tmp/lf-evidence-gate/SHOWCASE/other-tasks/<task>/`, with one
folder per card. Each file is named `<timestamp>-<scenario>-<screen>-<width>.png`. To list them:

```bash
find .showcase-tmp/lf-evidence-gate -name '*.png' | sort
```

If you keep the folder, add `.showcase-tmp/` to your local git excludes; do not commit it.

### Option B — one screen or one journey at a time

Pick the spec for the screen you want to show and filter by test name:

```bash
LF_EVIDENCE_ONLY_TASK=SHOWCASE pnpm exec playwright test tests/e2e/web/invoices.spec.ts --trace off
```

```bash
LF_EVIDENCE_ONLY_TASK=SHOWCASE pnpm exec playwright test tests/e2e/web/payment-batch.spec.ts -g "1440" --trace off
```

Useful specs for a demo, in order:

| Story | Spec |
|---|---|
| Setup wizard | `setup-wizard.spec.ts`, `settings-company-tax.spec.ts`, `opening-balances.spec.ts` |
| Invoice and "show me the journal" | `invoices.spec.ts`, `invoice-approve.spec.ts`, `batch-billing.spec.ts` |
| Getting paid | `receipts.spec.ts`, `stripe-refunds.spec.ts`, `credit-notes.spec.ts` |
| Bills and paying suppliers | `bills-inbox.spec.ts`, `bills.spec.ts`, `payment-batch.spec.ts`, `payment-batch-cancel.spec.ts` |
| Bank reconciliation | `bank-rec.spec.ts`, `bank-suggestion.spec.ts`, `bank-preview.spec.ts` |
| Month-end and reports | `close.spec.ts`, `gl.spec.ts`, `reports.spec.ts` |
| Security and admin | `admin.spec.ts`, `security-notices.spec.ts`, `step-up-rotation.spec.ts`, `sync-issues.spec.ts` |

### Option C — the HTML report, to click through

The HTML report attaches each screenshot to its test:

```bash
LF_EVIDENCE_ONLY_TASK=SHOWCASE pnpm exec playwright test tests/e2e/web --trace off --reporter=html
```

```bash
pnpm exec playwright show-report
```

### Option D — screenshots already in the repository

Every card that changed a screen has committed evidence in `.agent/evidence/T-NNNN/*.png`, with a
`manifest.json` that names the scenario, viewport, commit and test result. For example, the
invoices screens are in `.agent/evidence/T-0083/`. The success-scenario register links each
scenario to its evidence.

### Adding a new showcase screenshot

In a spec, after the page shows what you want:

```ts
await evidence('SS-UC01-10', 'invoice-list-1440');
```

This writes a full-page PNG and adds a manifest entry when the test finishes. To file screenshots
under a card on purpose, which is how the evidence gate works, set `test.use({ evidenceTaskId:
'T-NNNN' })` or run with `LF_TASK_ID=T-NNNN`.

### Tips
- When the machine is busy, use `--workers=2` or `--workers=1`. On a loaded sandbox one invoice
  test timed out at 30 s during the dry run for this document; it passed in 6 s on rerun.
- Each spec deletes its own Vite cache in `afterAll` (DL-0820). If runs are interrupted, clear
  stale `$TMPDIR/lf-web-*` folders.
- To show the real stack instead of faked API responses, follow `Docs/ops/install.md`. It covers
  Docker Compose, Postgres, the API, the worker and the web app, and the first Owner sign-in. Then
  point Playwright at `http://localhost:<port>`.

**Recipe check.** Option B was tried on `invoices.spec.ts` on 2026-11-30. The run wrote its PNGs
into the temp folder and left `git status` clean. On that run 3 of 4 tests passed; the fourth was
the timeout above, which passed on rerun.
