# Architecture Decision Records

Significant LedgerForce decisions, one file each, in MADR style. Small decisions go only in the
chronological [decision log](../decisions/decision-log.md); see
[`Docs/decisions/README.md`](../decisions/README.md) for how the two tiers fit together.
Template: [`0000-template.md`](0000-template.md). Skill: `write-adr`.

## When an ADR is required (design §10.6)

Write an ADR for any change to:

- the **data model** (new tables/columns with business meaning, tenancy, keys, retention);
- **accounting treatment** (posting rules, rounding, tax, FX, periods, reversal semantics);
- the **security model** (authn/authz, roles, SoD, secrets, encryption, isolation);
- the **public API** (resources, scopes, versioning, webhooks);
- an **integration contract** (Salesforce, Stripe, ABA, bank, payroll, Peppol);
- a **new runtime dependency** (dev-only tooling needs only a decision-log entry).

Also write one for process or tooling decisions that constrain every future task (e.g. ADR-0011
to ADR-0015). If in doubt, write it — an unnecessary ADR costs minutes; a lost decision costs days.

## Lifecycle

```
Proposed ──(gate passed)──▶ Accepted ──(new ADR replaces it)──▶ Superseded by ADR-NNNN
    └────────(rejected)──▶ Rejected
```

1. **Propose.** The agent copies the template to `NNNN-<slug>.md` (next free number, never
   reused), fills every section, sets `status: Proposed`, adds a row to the index below and a
   decision-log entry, all **in the same branch/PR as the work it governs**.
2. **Gate.** Who accepts depends on `category`:

   | Category | `human_gate` | Accepted when |
   |---|---|---|
   | accounting | yes | the product owner applies PR label **`adr:accounting`** (and approves) |
   | security | yes | the product owner applies PR label **`adr:security`** (and approves) |
   | any category touching a design §11.2 open decision or out-of-scope item | yes | the product owner approves (label `human-gate`) |
   | architecture, integration, data, process, tooling | no | CI is green **and** the cross-provider reviewer approves (label `cross-review`) |

   Data-model changes that affect tenancy, ledger tables or money are classed as `security` or
   `accounting`, not `data`.
3. **Accept.** On merge, the status line records how and by whom (e.g. "Accepted 2026-11-03 by
   product owner via PR #21, label adr:accounting"). The gated ADR stays `Proposed` until the
   label is applied — work may continue on a *design-committed* option but must not merge to
   `main` past the gate.
4. **Reject.** A rejected ADR stays in place with `status: Rejected` and the reason.
5. **Supersede — never delete or rewrite.** An accepted ADR's body is frozen. To change the
   decision, write a new ADR with `supersedes: ADR-NNNN`; in the old file change **only** the
   `status:` and `superseded_by:` lines (forward link) and update this index. Deleting an ADR is
   forbidden (ADR-0014).

## Index

| ADR | Title | Category | Human gate | Status |
|---|---|---|---|---|
| [0000](0000-template.md) | Template | — | — | — |
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions as MADR files in `Docs/adr` | process | no | Accepted |
| [0002](0002-modular-monolith-typescript-pnpm.md) | Modular monolith in TypeScript on Node.js 22 LTS, pnpm monorepo | architecture | no | Accepted |
| [0003](0003-postgresql-forced-rls-tenancy.md) | PostgreSQL shared schema with forced row-level security for tenancy | security | yes | Proposed (design-committed; awaiting product owner) |
| [0004](0004-immutable-ledger-reversal-hash-chain.md) | Immutable append-only ledger, corrections by reversal, hash chain | accounting | yes | Proposed (design-committed; awaiting product owner) |
| [0005](0005-numeric-money-decimal-js.md) | Money as NUMERIC(19,4) and decimal.js; floating point banned | accounting | yes | Proposed (design-committed; awaiting product owner) |
| [0006](0006-salesforce-commercial-system-of-record.md) | Salesforce is the commercial system of record; field ownership table | integration | no | Proposed (accept with connector task) |
| [0007](0007-salesforce-auth-eca-jwt-pkce.md) | Salesforce auth: ECA with JWT bearer (self-host) and auth code + PKCE (hosted) | security | yes | Proposed (awaiting product owner; RQ to re-verify platform facts) |
| [0008](0008-postgres-job-queue-transactional-outbox.md) | Postgres-backed job queue (pg-boss) and transactional outbox | architecture | no | Accepted |
| [0009](0009-licence.md) | Licence: AGPL-3.0 core, Apache-2.0 SDKs and Salesforce package | process | yes | Proposed — **open decision** (§11.2) |
| [0010](0010-payroll-by-integration.md) | Payroll by integration until Phase 3 | accounting | yes | Proposed (design-committed; awaiting product owner) |
| [0011](0011-repo-resident-state-dual-provider-failover.md) | Repository-resident agent state with dual-provider failover | process | no | Accepted |
| [0012](0012-tdd-golden-postings-property-invariants.md) | TDD with golden postings and property-based invariants as definition of done | process | no | Accepted |
| [0013](0013-db-test-harness-testcontainers-local-pg.md) | Database test harness: Testcontainers with local PostgreSQL fallback | tooling | no | Accepted |
| [0014](0014-no-delete-superseding-forward-only-migrations.md) | No-delete policy; superseding; forward-only additive migrations | process | no | Accepted |
| [0015](0015-playwright-screenshot-evidence.md) | Playwright screenshot evidence for every UI/report success scenario | process | no | Accepted |
| [0016](0016-oidc-login-and-server-side-sessions.md) | OIDC login with tenant-scoped server-side sessions, idle/absolute timeouts and revoke-all | security | yes | Accepted |
| [0017](0017-journal-hash-chain-canonical-form-v1.md) | Journal hash chain: canonical form v1 (netstrings), computed in the database at commit | accounting | yes | Accepted |
| [0018](0018-envelope-encryption-local-keyring-kms.md) | Envelope encryption of bank account numbers with a pluggable KMS; local keyring for self-host MVP | security | yes | Accepted |
| [0023](0023-role-templates-and-permission-checks.md) | Role templates as code, tenant-scoped role assignments, fail-closed permission checks | security | yes | Accepted |
| [0024](0024-period-control-matrix-and-lock-policy.md) | Period control: §3.5 matrix as data, invariant 3 in the database, personal overrides, two-approver reopen, lock-date policy | accounting | yes | Accepted |
| [0025](0025-mfa-enforcement-and-step-up.md) | MFA enforcement for finance roles and step-up re-authentication on the existing session | security | yes | Accepted (superseded in part by ADR-0087) |
| [0026](0026-segregation-of-duties-engine-and-small-team-mode.md) | Segregation-of-duties engine: rules as data, append-only action ledger, tenant thresholds, visible small-team exceptions | security | yes | Accepted |
| [0027](0027-user-lifecycle-and-scoped-api-tokens.md) | User lifecycle (joiner/mover/leaver) and scoped personal API tokens | security | yes | Accepted |
| [0029](0029-job-queue-privileges-and-supervision.md) | Job queue (pg-boss) privileges: lf_app DML on the shared pgboss schema, owner-run supervision | security | yes | Accepted |
| [0030](0030-bank-detail-change-verification-and-cooling-off.md) | Bank-detail change verification: database-enforced workflow, requester ≠ verifier at commit, step-up proof, cooling-off eligibility, durable notices | security | yes | Accepted |
| [0032](0032-salesforce-pubsub-grpc-client-and-avro-decoding.md) | Salesforce Pub/Sub API client: grpc-js + proto-loader on the vendored proto, avsc for Avro, replay id committed with the batch | integration | no | Accepted |
| [0034](0034-audit-log-read-path-and-admin-read-routes.md) | Audit log read path: permission-checked SECURITY DEFINER reader instead of SELECT for lf_app; admin read routes (users, caller access, audit log) | security | yes | Accepted |
| [0035](0035-subledger-open-items-and-allocations.md) | AR/AP open items signed like the GL, append-only allocations priced by the database, fx_difference recorded without an FX journal | accounting | yes | Accepted |
| [0036](0036-salesforce-writeback-collections-contract.md) | Salesforce write-back: outbox handler with a versioned writeBack snapshot, mirrors upserted by LF_Id__c, Account/Opportunity updated by Salesforce id | integration | no | Accepted |
| [0037](0037-self-hosted-install-owner-bootstrap-and-realm-mfa.md) | Self-hosted install: first Owner with a one-time IdP password, realm-wide MFA via the ACR mapping, file secrets, one public origin | security | yes | Accepted |
| [0038](0038-openbao-transit-kms-adapter.md) | OpenBao/Vault transit KMS adapter: derived-key context binding, 60-byte wrapped key with versioned key id, HTTPS-only fetch without redirects, strict key policy | security | yes | Accepted |
| [0039](0039-manual-journal-document-and-approval.md) | Manual journals as approvable documents posted only through the engine (approval above the threshold or on control/tax/equity accounts, preparer ≠ approver in API and database); control accounts closed to manual, imported and rule journals | security | yes | Accepted |
| [0040](0040-sync-issues-inbox-dead-letters-and-api-budget-share.md) | Sync issues inbox: dead letters become tenant issues, failure log outside pg-boss, one-click retry as a new delivery job, API budget share as connection data | security | yes | Accepted |
| [0042](0042-gl-read-routes-chart-journal-list-preview.md) | GL read routes for the web screens: chart of accounts, manual-journal list and the engine preview of a stored journal | architecture | no | Accepted |

| [0043](0043-ci-security-scanners.md) | Fail-closed CI scans with local rules and verified tooling | security | yes | Accepted |
| [0044](0044-ci-dast-baseline.md) | Run a passive ZAP baseline scan of the compose stack in CI and fail on High alerts | security | yes | Accepted |
| [0045](0045-pdf-rendering-playwright-core.md) | Render document PDFs from HTML templates with playwright-core driving headless Chromium | architecture | no | Accepted |
| [0046](0046-email-smtp-nodemailer.md) | Send document email over SMTP with nodemailer from outbox handlers | integration | no | Accepted |
| [0047](0047-content-bound-golden-approval-records.md) | Content-bound records of existing golden approvals | process | no | Accepted |
| [0048](0048-stripe-payment-link-per-invoice.md) | Stripe Payment Link per invoice and amount due, created at send time by a fetch-based client | integration | no | Accepted |
| [0049](0049-stripe-webhook-endpoint-and-tenant-routing.md) | Stripe webhooks: one signed endpoint per deployment, tenant from signed Payment Link metadata | security | yes | Accepted |
| [0050](0050-customer-bank-details-for-refunds.md) | Let customer-only parties hold verified bank details for refunds | security | yes | Accepted |
| [0051](0051-gross-ecl-allowance-remeasurement.md) | Gross ECL allowance and subsequent remeasurement | accounting | delegated | Accepted |
| [0052](0052-owner-authorized-independent-codex-review.md) | Independent Codex review for the current pickup batch | process | owner instruction | Accepted |
| [0053](0053-mime-parsing-postal-mime.md) | Parse inbound bill email with postal-mime | integration | no | Accepted |
| [0054](0054-api-security-headers-and-rate-limits.md) | API security headers, strict CORS and rate limits on auth and mutating routes | security | yes | Accepted |
| [0072](0072-owner-delegated-permissions.md) | New permissions for invoice approval, customer refunds and the setup wizard | security | yes | Accepted |
| [0076](0076-csrf-fetch-metadata-origin-guard.md) | CSRF guard: cookie-authenticated unsafe requests must prove they are same-origin (fail-safe) | security | yes | Accepted |
| [0075](0075-setup-wizard-http-routes.md) | Setup wizard HTTP routes | architecture | no | Proposed |
| [0074](0074-customer-refund-approval-and-routes.md) | Customer refunds: maker-checker approval before payment, and the refund routes | security | yes (delegated, DL-0477) | Accepted |
| [0073](0073-invoice-approval-sod-creator-from-subject.md) | Approving one invoice over HTTP: maker-checker through the SoD engine, with the subject reporting its creator | security | yes | Accepted |
| [0068](0068-ecl-allowance-by-role.md) | Resolve the ECL allowance by its system role; deprecate ar_settings.ecl_allowance_account_id | data | no | Accepted |
| [0062](0062-cross-tenant-daily-job-scheduling.md) | Reach every tenant from a scheduled daily job without widening lf_app | security | yes | Accepted |
| [0056](0056-period-reopen-http-routes.md) | HTTP routes to reopen a hard-locked period: request, approve, list | architecture | no | Accepted |
| [0057](0057-batch-read-status-and-item-results.md) | Batch billing responses carry the batch status and each item's result | architecture | no | Proposed |
| [0067](0067-setup-wizard-completion-record.md) | Persist only the setup wizard's completion record; derive step status and validate from module state | data | no | Accepted |
| [0071](0071-wizard-module-settings.md) | Store GST basis and BAS frequency in tax_settings, and invoice branding, terms and methods in ar_settings | data | no | Proposed |
| [0078](0078-statement-import-body-limit.md) | Statement import accepts JSON bodies up to 10 MB; every other route keeps the 100 kB default | security | yes (delegated, DL-0477) | Accepted |
| [0079](0079-invoice-remittance-bank-account.md) | Print one chosen company bank account as the remittance account on customer invoices | security | yes | Accepted |
| [0080](0080-remittance-account-change-routes-and-schema.md) | Remittance account: maker-checker change record, database guards and routes | api | no | Accepted |
| [0081](0081-setup-settings-http-routes.md) | HTTP routes for the setup settings screens (company details, fiscal years, tax settings, tax codes) | architecture | no | Proposed |
| [0082](0082-posting-profile-matrix-http-routes.md) | HTTP routes for the posting-profile matrix: read the matrix, set an override | architecture | no | Proposed |
| [0083](0083-stripe-refund-sent-on-approval.md) | A Stripe refund is sent by the approve step, once, with step-up; failures retry through the outbox | security | yes (delegated, DL-0562/DL-0477) | Accepted |
| [0084](0084-setup-bank-accounts-http-routes.md) | HTTP routes for company bank accounts (setup wizard step 4) | architecture | no | Proposed |
| [0085](0085-numbering-billing-and-approval-settings-routes.md) | Numbering and billing routes; a key on the approval-amounts route | architecture | no | Proposed |
| [0086](0086-remittance-designation-release-and-change-notices.md) | Remittance account: archiving releases the designation; every approved change notifies all Owners and Finance Admins | security | yes (delegated, DL-0691) | Accepted |
| [0087](0087-rotate-session-id-on-step-up.md) | A step-up re-authentication rotates the session id and cookie (ASVS 5.0 7.2.4) | security | yes (delegated, DL-0691) | Accepted (supersedes ADR-0025 in part) |
| [0088](0088-opening-fx-items-carried-at-old-system-base.md) | Foreign-currency opening items are carried at the old system's base amount, with currency, amount and rate | accounting | yes (delegated, DL-0263) | Accepted |
| [0089](0089-single-supply-gst-attribution.md) | Single-supply GST attribution on accruals: whole-supply coded line with contra, GST_ATTRIBUTED_UNBILLED asset, code-driven BAS unchanged | accounting | yes (delegated, DL-0263) | Accepted |
| [0091](0091-stripe-refund-reconcile-and-two-person-resend.md) | A stale or failed Stripe refund is reconciled with Stripe first; a resend needs a second person, a step-up and a new recorded key | security | yes (DL-0691) | Accepted |
| [0092](0092-security-notice-email-dispatch.md) | Security notices are emailed by a polling dispatcher: masked, link-free, sent once, retried with backoff | security | yes (delegated, DL-0691) | Accepted |
| [0093](0093-idempotency-key-on-weekly-sod-acknowledgement.md) | Idempotency-Key required on POST /sod/exceptions/weekly/acknowledge (amends ADR-0085) | architecture | no | Proposed |
| [0094](0094-company-bank-account-aba-details-and-archive.md) | Company bank account: change the ABA details in place, or archive it, over HTTP (grant + step-up + audit, no SoD) | security | yes (delegated, DL-0691) | Accepted (supersedes ADR-0084 in part) |
| [0095](0095-bills-inbox-imap-client-and-mailbox-credentials.md) | Bills inbox IMAP polling: in-house minimal IMAP client, sealed mailbox credentials, read-only polling | security | yes (delegated, DL-0691) | Accepted |
| [0099](0099-bills-inbox-mailgun-inbound-webhook.md) | Bills inbox SaaS transport: signed Mailgun inbound webhook, single-use tokens, routing by random inbound address | security | yes (delegated, DL-0691) | Accepted (r11 security addendum 2026-11-22) |
| [0100](0100-invoice-logo-upload-and-stripe-payout-settings-routes.md) | Invoice logo upload and serving, and Stripe payout settings, under /setup/billing (extends ADR-0085) | security | yes (delegated, DL-0691) | Accepted |
| [0101](0101-encrypted-logical-backup-and-restore-drill.md) | Encrypted logical backups: Kms envelope with an AES-256-GCM STREAM payload, snapshot-consistent manifest, restore drill that verifies every company's hash chain | security | yes (delegated, DL-0691) | Accepted |
| [0103](0103-stripe-refund-nightly-sweep-and-waiting-resend-view.md) | A nightly read-only sweep reports Stripe refunds no document records as Sync issues; the refund view shows the waiting resend | integration | no | Proposed |
| [0107](0107-cancel-requested-refund-either-method.md) | Cancel a requested customer refund by either method: bank refunds outside a live batch, unapproved requests after a Stripe lookup | security | yes (delegated, DL-0691) | Accepted |
| [0097](0097-failed-security-notices-list-and-retry-now.md) | Failed security notices: an admin list of their own and an append-only retry-now | security | yes (delegated, DL-0691) | Accepted |
| [0108](0108-own-transaction-routes-and-mailbox-oauth-hardening.md) | Own-transaction routes for slow external calls (access checks repeated per transaction); bills mailbox OAuth verifier cleared after use, failed refresh-token re-seal retried then flagged | security | yes (delegated, DL-0691) | Accepted |
| [0109](0109-backup-role-hardening.md) | lf_backup hardening: start-up role check with named errors, no large-object creation, robust pg_hba step, single-address (/32) rule | security | yes (delegated, DL-0691) | Accepted |
| [0111](0111-bills-mailbox-settings-api-and-connection-guard.md) | Bills mailbox settings API: password mailbox, Test connection behind a destination guard (port 993, public addresses only, pinned), inbound address show/rotate | security | yes (delegated, DL-0691) | Accepted |
| [0112](0112-stripe-refund-failed-after-recorded.md) | A Stripe refund that fails after it was recorded is reversed from the signed webhook (GP-053) and its document is cancelled, reopening the credit | accounting | yes (delegated, DL-0263, DL-0691) | Accepted |
| [0113](0113-post-withdrawal-stripe-recheck-and-bank-hold.md) | After a Stripe refund document is withdrawn, ask Stripe again 10 minutes later and hold bank refunds of the customer until that check is clear | security | yes (delegated, DL-0691) | Accepted |
| [0116](0116-cancel-unreleased-payment-batch.md) | Cancel an unreleased payment batch: maker or releaser with step-up, refused once a bank file exists or money is recorded as gone | security | yes (delegated, DL-0691) | Accepted |
| [0117](0117-mailbox-poll-host-refused-column.md) | Bills mailbox poll: a destination-guard refusal is stored in host_refused_at and shown as host_not_allowed | data | no | Accepted |
| [0124](0124-credit-note-bas-setting.md) | credit_note_bas company setting: later-period sales adjustments coded GST-ADJ (base and GST lines) on the accruals basis (GP-058) | accounting | yes (delegated, DL-0263) | Accepted |
| [0125](0125-single-supply-contract-variation.md) | Single-supply contract variation dated at agreement: the change attributed through the GP-040 mechanism (GP-057), the contract total varied | accounting | yes (delegated, DL-0263) | Accepted |
| [0127](0127-undeliverable-security-notices-and-shell-alert.md) | No-recipient security notices are listed for administrators (never re-sent to a contact added later); failing notices are counted on /auth/me for a shell alert | security | yes (delegated, DL-0691) | Accepted |
| [0126](0126-bills-inbox-sendgrid-inbound-parse.md) | Bills inbox SaaS transport: SendGrid Inbound Parse with a signed security policy, replay key over the signed message, permanent delivery receipts | security | yes (delegated, DL-0691) | Accepted |
| [0126](0126-bills-inbox-sendgrid-inbound-parse.md) | Bills inbox SaaS transport: SendGrid Inbound Parse with a signed security policy, replay key over the signed message, permanent delivery receipts | security | yes (delegated, DL-0691) | Accepted |
| [0129](0129-acknowledge-no-recipient-security-notices.md) | No-recipient security notices are acknowledged (who, when, how confirmed) in an append-only record by an Owner or Finance Admin who did not request the change; unacknowledged ones join the shell alert | security | yes (delegated, DL-0691) | Accepted (re-review 2 passed, DL-1235) |
| [0130](0130-credit-note-contract-attribution-field.md) | Credit-note responses carry the contract GST attribution they adjust (contract_attribution, additive) | architecture | no | Proposed |
| [0131](0131-credit-note-bas-settings-api.md) | PUT/GET /setup/tax carry credit_note_bas; ato_adjustment on cash and changes inside a BAS period are refused 422 (amends ADR-0081) | architecture | no | Proposed |
| [0140](0140-adjustment-notes-as-issued-documents.md) | Adjustment notes are issued as numbered, dated, immutable documents from the credit-note series; single-supply BAS preparation flags decreases with GST over $75 without an issued note | accounting | yes (delegated, DL-0263) | Accepted (DL-1495) |
| [0139](0139-bills-inbox-postmark-and-ses-inbound.md) | Bills inbox transports: Postmark inbound (Basic credentials, 403 terminal) and AWS SES via S3 + SNS (pinned topic and certificate URL, SigV4 S3 fetch); inbound provider keys as optional compose secrets | security | yes (delegated, DL-0691) | Proposed |
| [0141](0141-bank-match-entry-suggestions.md) | Bank match suggestions for journal-entry sources (Stripe payouts) in a new table guarded by a replaceable function (no CHECK), read through a security_invoker union view (migration 0107) | architecture | no | Accepted |
| [0142](0142-stripe-payout-failure-and-catch-up-sweep.md) | A Stripe payout that fails after paid undoes only its transfer to the bank (GP-061); a nightly read-only List Payouts sweep catches up missed paid and failed payouts through the webhook's path (migration 0109) | accounting | yes (delegated, DL-0263) | Accepted (DL-1567) |
| [0138](0138-stripe-payout-webhook-and-fetch.md) | Stripe payouts post from the signed payout.paid / payout.reconciliation_completed webhook into a deployment-configured company; balance transactions fetched from the API; payouts are bank-match candidates | integration | no | Accepted |
| [0143](0143-stored-pdf-download-and-salesforce-pdf-link.md) | Stored invoice PDFs downloaded only through an authenticated, RBAC-checked API route; LF_PDF_Link__c is a non-secret deep link to it (no signed URLs); RFC 6266/8187 file names | security | yes (delegated, DL-0691) | Accepted (amendment 1: T-0442) |
| [0145](0145-payout-failure-compared-on-the-bank-date.md) | A failed Stripe payout is compared with statement lines on the bank's date: statement_timezone (default Sydney), failed_at, one function app.payout_failure_bank_date (migration 0120); replaces ADR-0142 item 6's date in part | accounting | yes (delegated, DL-0263) | Accepted (DL-1788) |
| [0147](0147-payment-links-prepared-outside-the-email-and-switched-off-when-stale.md) | Invoice-email payment links prepared outside the email's locks, only for the exact amount owed, switched off in Stripe when stale (two outbox topics, v2 key, session expiry) | security | yes (delegated, DL-0691) | Accepted (DL-1812) |
| [0148](0148-bank-statement-timezone-setting.md) | A bank account's statement time zone is a setting a person confirms; a change hides nothing and is ordered by one lock (migration 0121; amends ADR-0145 decision 1) | security | yes (delegated, DL-0691) | Accepted (DL-1825) |
| [0150](0150-first-company-created-in-one-transaction.md) | The Owner creates the first company in one transaction (chart, fiscal year, tax, profiles, number series); one company per tenant, backed by the database | security | yes (delegated, DL-0691) | Accepted |
| [0151](0151-salesforce-connection-from-the-product.md) | Connecting Salesforce from the product: LedgerForce makes the key pair; a pending key becomes active only after one good token exchange; one org per company once data has moved (migration 0125) | security | yes (delegated, DL-0691) | Accepted (DL-1855) |
| [0152](0152-salesforce-inbound-runtime-and-first-import-cut-off.md) | The worker runs the Salesforce inbound path per connection under leases; the first import invoices no deal won before a chosen date (T-0519, RQ-0272) | accounting, integration | yes (delegated, DL-0263) | Proposed |

Next free number: **0055** (0055–0060 are reserved for the DL-0409 parallel round) (0048–0052 are used by Line A ADRs arriving through integration) (unused: 0028 — T-0027; 0031 — T-0026; 0033 — T-0076; 0041 — T-0072; none needed an ADR).
