# Backlog — LedgerForce task list

The product owner's view of the build. Cards are `T-NNNN.md` in this folder (format: design §10.3 plus
`research`, `success_scenarios`, `evidence`, `estimate_lines`). Agents claim the **first `todo` card in the
table below whose `depends_on` are all `done`** (AGENTS.md §2). Rows are in dependency order.

- Status model: `todo → claimed → researching → in_progress → verifying → review → done`, plus `blocked`.
- Success scenarios (SS ids) live in [Docs/specs/success-scenarios.md](../../Docs/specs/success-scenarios.md).
- Keep this file accurate: the `new-task-card` and `checkpoint` skills update the row when a card changes
  (backlog-sync loop, Docs/process/loops.md). Generated initially on 2026-10-24 by the Sprint-0 scribe.

## Counts

| Status | Cards |
|---|---:|
| blocked | 7 |
| done | 4 |
| in_progress | 1 |
| review | 166 |
| todo | 57 |
| verifying | 113 |
| **total** | **348** |

| Phase | Cards |
|---|---:|
| Sprint 0 | 9 |
| MVP | 101 |
| Phase 1 | 1 |
| Phase 2 | 1 |
| Phase 3 | 1 |

Success scenarios: 121 (94 use-case, 27 platform).

## Critical path to the MVP gate

Longest dependency chain by estimated changed lines (~7400 lines, 24 cards). Any slip here slips the MVP gate.
Note that **T-0007 (golden postings) is blocked on human approval** and gates the golden-posting runner.

```mermaid
graph LR
  T0001["T-0001 Repo scaffold & tooling"]
  T0008["T-0008 DB test harness, platform baseline migration and RLS suite skeleton"]
  T0001 --> T0008
  T0010["T-0010 Tenancy"]
  T0008 --> T0010
  T0018["T-0018 Chart of accounts, system roles and AU templates"]
  T0010 --> T0018
  T0019["T-0019 Dimensions and deduplicated dimension sets"]
  T0018 --> T0019
  T0020["T-0020 Journal tables and deferred balance constraint trigger"]
  T0019 --> T0020
  T0021["T-0021 Immutability triggers and privilege model for ledger tables"]
  T0020 --> T0021
  T0022["T-0022 Hash chain per company and verification report"]
  T0021 --> T0022
  T0025["T-0025 Posting engine pipeline"]
  T0022 --> T0025
  T0031["T-0031 Golden-posting test runner"]
  T0025 --> T0031
  T0034["T-0034 Tax codes"]
  T0031 --> T0034
  T0038["T-0038 Products, party posting profiles and product posting profiles"]
  T0034 --> T0038
  T0039["T-0039 Posting-profile matrix resolution and gap check"]
  T0038 --> T0039
  T0050["T-0050 Supplier bills entry and suggested coding"]
  T0039 --> T0050
  T0052["T-0052 Bill approval workflow with SoD"]
  T0050 --> T0052
  T0054["T-0054 Payment batches with maker-checker and step-up release"]
  T0052 --> T0054
  T0056["T-0056 ABA"]
  T0054 --> T0056
  T0057["T-0057 Payment confirmation posting and remittance advices"]
  T0056 --> T0057
  T0060["T-0060 Matching rules and auto-match"]
  T0057 --> T0060
  T0061["T-0061 Bank reconciliation and reconciliation report"]
  T0060 --> T0061
  T0078["T-0078 Month-end close checklist"]
  T0061 --> T0078
  T0079["T-0079 Hard-lock reopen with two approvers and audit reason"]
  T0078 --> T0079
  T0090["T-0090 UI"]
  T0079 --> T0090
  T0099["T-0099 MVP gate"]
  T0090 --> T0099
```

## Index (dependency order)

| Id | Title | Phase | Status | Depends on | UCs | SS |
|---|---|---|---|---|---|---:|
| [T-0001](T-0001.md) | Repo scaffold & tooling (pnpm workspace, TS, lint, Vitest, CI skeleton) | Sprint 0 | review | — | — | 0 |
| [T-0002](T-0002.md) | AGENTS.md / CLAUDE.md, skills and sub-agent role files | Sprint 0 | review | — | — | 0 |
| [T-0003](T-0003.md) | Conductor, lease/heartbeat and provider failover loop | Sprint 0 | review | T-0001 | — | 2 |
| [T-0004](T-0004.md) | Seed ADRs 0001–0010 and decision log | Sprint 0 | review | — | — | 0 |
| [T-0005](T-0005.md) | Sprint-0 research pack (stack, Salesforce, ABA, RLS, Playwright, UI) | Sprint 0 | review | — | — | 0 |
| [T-0006](T-0006.md) | Backlog, use-case specs and success-scenario register | Sprint 0 | review | — | — | 0 |
| [T-0007](T-0007.md) | Golden postings DRAFT (human gate: golden_postings) | Sprint 0 | review | — | — | 0 |
| [T-0008](T-0008.md) | DB test harness, platform baseline migration and RLS suite skeleton | Sprint 0 | review | T-0001 | — | 2 |
| [T-0009](T-0009.md) | Playwright evidence harness and UI principles | Sprint 0 | review | T-0001 | — | 1 |
| [T-0103](T-0103.md) | Conductor: Windows provider process-tree termination on missed heartbeat | Sprint 0 | blocked | T-0003 | — | 1 |
| [T-0010](T-0010.md) | Tenancy: tenant and company tables, RLS context middleware | MVP | review | T-0008 | — | 1 |
| [T-0104](T-0104.md) | API skeleton: NestJS on SWC, health check, per-request tenant transaction | MVP | review | T-0010 | — | 1 |
| [T-0105](T-0105.md) | Server-side sessions: idle/absolute timeouts, revoke-all, session TenantResolver | MVP | review | T-0104 | — | 1 |
| [T-0011](T-0011.md) | OIDC authentication (Keycloak dev realm) and session policy | MVP | review | T-0105 | — | 1 |
| [T-0012](T-0012.md) | Roles and permissions (role templates, permission checks) | MVP | review | T-0011 | UC-02 | 1 |
| [T-0013](T-0013.md) | MFA enforcement for finance roles and step-up re-authentication | MVP | review | T-0011, T-0012 | UC-06 | 2 |
| [T-0014](T-0014.md) | Append-only audit log (separate schema) | MVP | review | T-0010 | — | 1 |
| [T-0015](T-0015.md) | Segregation-of-duties engine and small-team mode | MVP | review | T-0012, T-0014 | UC-05, UC-06, UC-11 | 5 |
| [T-0016](T-0016.md) | User lifecycle (joiner/mover/leaver) and scoped API tokens | MVP | review | T-0012, T-0014, T-0013 | — | 1 |
| [T-0017](T-0017.md) | Money package (decimal.js) and no-float lint rule | MVP | review | T-0001 | — | 1 |
| [T-0018](T-0018.md) | Chart of accounts, system roles and AU templates | MVP | review | T-0010, T-0017 | — | 0 |
| [T-0019](T-0019.md) | Dimensions and deduplicated dimension sets | MVP | review | T-0018 | — | 0 |
| [T-0020](T-0020.md) | Journal tables and deferred balance constraint trigger | MVP | review | T-0018, T-0019 | — | 1 |
| [T-0021](T-0021.md) | Immutability triggers and privilege model for ledger tables | MVP | review | T-0020 | — | 1 |
| [T-0022](T-0022.md) | Hash chain per company and verification report | MVP | review | T-0021 | — | 1 |
| [T-0023](T-0023.md) | Periods, close status matrix and lock-date policy | MVP | review | T-0020, T-0012 | UC-01, UC-03, UC-05, UC-08, UC-10 | 9 |
| [T-0024](T-0024.md) | Gapless document numbering series | MVP | review | T-0010 | UC-02 | 2 |
| [T-0025](T-0025.md) | Posting engine pipeline (command → validate → resolve → build → check → write) | MVP | review | T-0021, T-0023, T-0024, T-0014, T-0022 | — | 1 |
| [T-0026](T-0026.md) | Posting engine preview mode ("show me the journal") | MVP | review | T-0025 | — | 1 |
| [T-0027](T-0027.md) | account_balance maintenance in the posting transaction | MVP | review | T-0025 | — | 0 |
| [T-0028](T-0028.md) | Subledger entries and allocations | MVP | review | T-0025 | — | 0 |
| [T-0029](T-0029.md) | Manual journals with approval rule; control accounts reject manual journals | MVP | review | T-0025, T-0015 | — | 1 |
| [T-0030](T-0030.md) | Transactional outbox and pg-boss worker | MVP | review | T-0025 | — | 1 |
| [T-0031](T-0031.md) | Golden-posting test runner | MVP | review | T-0025, T-0007 | — | 1 |
| [T-0032](T-0032.md) | Reversal (void) of posted entries | MVP | review | T-0025, T-0027, T-0028, T-0031 | UC-10 | 1 |
| [T-0033](T-0033.md) | Accounting invariant property suite (10,000 random documents) | MVP | review | T-0027, T-0028, T-0032, T-0029 | — | 1 |
| [T-0034](T-0034.md) | Tax codes (effective-dated) and GST engine with rounding | MVP | review | T-0018, T-0017, T-0031 | UC-01 | 1 |
| [T-0035](T-0035.md) | BAS box mapping and tax report query (both GST bases) | MVP | review | T-0034, T-0027 | — | 0 |
| [T-0036](T-0036.md) | Parties, roles, contacts and billing contact roles | MVP | review | T-0010 | — | 0 |
| [T-0037](T-0037.md) | Party bank details with envelope encryption and masking | MVP | review | T-0036 | — | 1 |
| [T-0038](T-0038.md) | Products, party posting profiles and product posting profiles | MVP | review | T-0036, T-0018, T-0034 | — | 0 |
| [T-0039](T-0039.md) | Posting-profile matrix resolution and gap check | MVP | review | T-0038 | UC-01 | 1 |
| [T-0040](T-0040.md) | Sales invoice lifecycle: draft → approve → post | MVP | review | T-0039, T-0025, T-0034, T-0028, T-0015, T-0026, T-0031 | UC-01 | 3 |
| [T-0041](T-0041.md) | Billing format templates and PDF rendering (headless Chromium) | MVP | review | T-0040 | — | 0 |
| [T-0042](T-0042.md) | Email delivery (SMTP) via outbox for invoices, statements, reminders, remittances | MVP | review | T-0041, T-0030, T-0031 | UC-01, UC-02, UC-06 | 3 |
| [T-0043](T-0043.md) | Batch billing run: selection and preview | MVP | review | T-0040 | UC-02 | 2 |
| [T-0044](T-0044.md) | Batch billing run: approve, post as one job with per-invoice isolation | MVP | review | T-0043, T-0042, T-0024 | UC-02 | 5 |
| [T-0045](T-0045.md) | Customer credit notes | MVP | review | T-0040, T-0031 | UC-11 | 4 |
| [T-0046](T-0046.md) | Customer receipts and allocations | MVP | review | T-0040, T-0031 | UC-03 | 2 |
| [T-0047](T-0047.md) | Customer prepayments, deposit invoices and application to final invoice | MVP | review | T-0046 | — | 0 |
| [T-0048](T-0048.md) | Bad debt write-off with GST decreasing adjustment | MVP | blocked | T-0046, T-0035 | — | 0 |
| [T-0049](T-0049.md) | Customer statements and aged receivables | MVP | review | T-0046 | UC-12 | 1 |
| [T-0050](T-0050.md) | Supplier bills entry and suggested coding | MVP | review | T-0039, T-0025, T-0034, T-0028, T-0031 | UC-05 | 3 |
| [T-0051](T-0051.md) | Bills inbox: inbound email PDF → draft bill | MVP | review | T-0050 | UC-05 | 1 |
| [T-0052](T-0052.md) | Bill approval workflow with SoD | MVP | review | T-0050, T-0015, T-0031 | UC-05 | 4 |
| [T-0053](T-0053.md) | Supplier/employee bank-detail change verification with cooling-off | MVP | review | T-0037, T-0015, T-0013 | UC-06 | 2 |
| [T-0054](T-0054.md) | Payment batches with maker-checker and step-up release | MVP | review | T-0052, T-0053, T-0013 | UC-06 | 5 |
| [T-0055](T-0055.md) | Customer refunds (bank payment batch and Stripe) | MVP | review | T-0046, T-0045, T-0054, T-0031, T-0057 | UC-11 | 2 |
| [T-0056](T-0056.md) | ABA (Cemtex) file export | MVP | review | T-0054 | UC-06 | 1 |
| [T-0057](T-0057.md) | Payment confirmation posting and remittance advices | MVP | blocked | T-0056, T-0042, T-0031 | UC-06 | 2 |
| [T-0058](T-0058.md) | Bank accounts and statement import (CSV, OFX) | MVP | review | T-0018 | UC-08 | 2 |
| [T-0059](T-0059.md) | CAMT extensions: batch entries (TxDtls), several statements per file, camt.052/054 | MVP | review | T-0058 | UC-08 | 1 |
| [T-0060](T-0060.md) | Matching rules and auto-match | MVP | review | T-0058, T-0046, T-0057 | UC-08 | 3 |
| [T-0061](T-0061.md) | Bank reconciliation and reconciliation report | MVP | review | T-0060 | UC-08 | 2 |
| [T-0062](T-0062.md) | Salesforce SFDX package: objects, fields, permission sets, platform event | MVP | review | T-0001 | UC-12 | 1 |
| [T-0063](T-0063.md) | Salesforce auth: External Client App with JWT bearer and encrypted token store | MVP | review | T-0062, T-0037 | — | 0 |
| [T-0064](T-0064.md) | CDC subscriber via Pub/Sub API with replay-id store | MVP | review | T-0063, T-0030 | — | 1 |
| [T-0065](T-0065.md) | Inbound mapping: Account/Contact/Product → Party/Product with idempotency | MVP | review | T-0064, T-0036, T-0038 | UC-01 | 1 |
| [T-0066](T-0066.md) | Polling fallback (SystemModstamp delta) per object | MVP | review | T-0065 | — | 1 |
| [T-0067](T-0067.md) | Write-back to Salesforce via sObject Collections from the outbox | MVP | review | T-0063, T-0030 | UC-01, UC-03, UC-04, UC-11, UC-12 | 6 |
| [T-0068](T-0068.md) | Basic overdue reminders (UC-04 MVP scope) | MVP | review | T-0049, T-0042, T-0067 | UC-04 | 4 |
| [T-0069](T-0069.md) | Closed Won / Order activated → draft invoice (UC-01) with auto-approve | MVP | review | T-0065, T-0040, T-0067, T-0031 | UC-01 | 7 |
| [T-0110](T-0110.md) | Salesforce write-back: scratch-org e2e and refund/aged-AR write-back scenarios | MVP | todo | T-0067, T-0069, T-0055, T-0049 | UC-01, UC-11, UC-12 | 3 |
| [T-0111](T-0111.md) | LWC Account component: scratch-org e2e with screenshot (sales rep sees the money) | MVP | todo | T-0072, T-0110 | UC-12 | 1 |
| [T-0070](T-0070.md) | Nightly reconciliation with Salesforce | MVP | review | T-0066, T-0067 | — | 1 |
| [T-0071](T-0071.md) | Sync issues inbox, retry/backoff and API-limit throttling | MVP | review | T-0067 | — | 1 |
| [T-0072](T-0072.md) | LWC Account component (balance, overdue, last payment, 5 recent invoices) | MVP | review | T-0067, T-0062 | UC-12 | 3 |
| [T-0073](T-0073.md) | Stripe payment links on invoices | MVP | review | T-0042 | UC-03 | 1 |
| [T-0074](T-0074.md) | Stripe webhooks (signed, replay-protected) → receipt into clearing | MVP | review | T-0073, T-0046, T-0031 | UC-03, UC-11 | 5 |
| [T-0075](T-0075.md) | Stripe payout reconciliation (net settlement, fees, GST on fees) | MVP | review | T-0074, T-0060, T-0031 | UC-03 | 2 |
| [T-0076](T-0076.md) | Trial balance, profit & loss and balance sheet | MVP | review | T-0027 | UC-10 | 1 |
| [T-0077](T-0077.md) | GL detail and aged AR/AP reports | MVP | review | T-0076, T-0028, T-0049 | — | 0 |
| [T-0078](T-0078.md) | Month-end close checklist (UC-10) | MVP | review | T-0023, T-0061, T-0076 | UC-10 | 5 |
| [T-0079](T-0079.md) | Hard-lock reopen with two approvers and audit reason | MVP | review | T-0078, T-0015, T-0013 | UC-10 | 1 |
| [T-0080](T-0080.md) | Setup wizard backend (10 steps) and opening balances | MVP | review | T-0018, T-0034, T-0058, T-0063, T-0039, T-0046, T-0050 | — | 3 |
| [T-0123](T-0123.md) | Setup wizard state machine and step validators (steps 1–10) | MVP | review | T-0080, T-0018, T-0034, T-0058, T-0063, T-0039 | — | 0 |
| [T-0157](T-0157.md) | Setup wizard over HTTP: GET /setup/wizard and POST /setup/wizard/steps/:n/complete | MVP | review | T-0123 | — | 0 |
| [T-0158](T-0158.md) | Module-owned settings for wizard steps 3, 8 and 10 (GST basis, BAS frequency, branding, payment terms and methods) and their validators | MVP | review | T-0123, T-0034 | — | 1 |
| [T-0164](T-0164.md) | AR - new invoices take their due date from the company's default payment terms | MVP | verifying | T-0158 | UC-01 | 0 |
| [T-0165](T-0165.md) | Documents - invoice HTML/PDF shows the company's branding and accepted payment methods | MVP | verifying | T-0158, T-0041 | UC-01 | 0 |
| [T-0180](T-0180.md) | AR/Documents - print the company's chosen remittance bank account on invoices (ADR-0079) | MVP | verifying | T-0165 | UC-01 | 1 |
| [T-0183](T-0183.md) | Setup/Web - wizard step 8 asks for a remittance account; screen to request and approve it (T-0180 AC-3) | MVP | verifying | T-0180, T-0176 | UC-01, UC-SETUP | 0 |
| [T-0124](T-0124.md) | Receipts, refunds and payment batches settle opening AR/AP items | MVP | todo | T-0080, T-0046, T-0054, T-0057 | UC-03, UC-06 | 0 |
| [T-0125](T-0125.md) | Cash-basis BAS: GST on opening AR/AP items when they are paid | MVP | todo | T-0080, T-0035, T-0124 | — | 0 |
| [T-0126](T-0126.md) | Opening balances: foreign-currency open items and Xero import | MVP | verifying | T-0080 | — | 0 |
| [T-0106](T-0106.md) | Timeline design system: component fixes and @ledgerforce/ui package | MVP | review | T-0009 | UC-10, UC-12 | 1 |
| [T-0107](T-0107.md) | Company ABN checksum: validate app.company.abn with app.abn_is_valid; fix test fixtures | MVP | review | T-0036 | — | 0 |
| [T-0108](T-0108.md) | OpenBao/Vault transit KMS adapter (HTTP, no SDK) for envelope encryption | Phase 1 | review | T-0037 | — | 1 |
| [T-0109](T-0109.md) | verify.sh gate 9: e2e runs must not write evidence into other tasks' folders | MVP | review | T-0009 | — | 0 |
| [T-0081](T-0081.md) | Web app shell (React, Vite, TanStack, shadcn/ui) with auth and navigation | MVP | review | T-0011, T-0009, T-0106 | — | 0 |
| [T-0082](T-0082.md) | UI: chart of accounts, manual journal and "show me the journal" preview | MVP | review | T-0081, T-0026, T-0029 | — | 0 |
| [T-0083](T-0083.md) | UI: invoices list, detail, approve and post | MVP | review | T-0081, T-0040, T-0041, T-0131 | UC-01 | 1 |
| [T-0084](T-0084.md) | UI: batch billing preview, approval and exception list | MVP | review | T-0081, T-0044 | UC-02 | 1 |
| [T-0151](T-0151.md) | AR cash API for the T-0085 screens: receipts list, idempotent allocation, credit-note journal preview | MVP | review | T-0046, T-0045 | UC-03, UC-11 | 2 |
| [T-0152](T-0152.md) | Customer refund over HTTP and the refund screen: permission decision, routes, UI (split from T-0085) | MVP | review | T-0055, T-0151 | UC-11 | 1 |
| [T-0172](T-0172.md) | AR - Stripe refund of customer credit through the refund document, sent only on approval (ADR-0074) | MVP | verifying | T-0152, T-0074 | UC-11 | 0 |
| [T-0189](T-0189.md) | Stripe: reconcile a Stripe refund whose send is older than 23 hours (KEY_EXPIRED) before any resend | MVP | verifying | T-0172 | UC-11 | 0 |
| [T-0190](T-0190.md) | AR: cancel an approved Stripe refund that Stripe refused permanently, so its amount stops counting as requested | MVP | verifying | T-0172 | UC-11 | 0 |
| [T-0191](T-0191.md) | AR: remittance account hardening — re-activation needs a new approval; notify Owners and Finance Admins of every change | MVP | verifying | T-0180 | UC-01 | 0 |
| [T-0192](T-0192.md) | Security: rotate the session id on step-up re-authentication (ASVS 5.0 7.2.4) | MVP | todo | — | — | 0 |
| [T-0197](T-0197.md) | Platform: send security notices (bank-detail and remittance account changes) by email | MVP | verifying | T-0191 | UC-01, UC-06 | 0 |
| [T-0209](T-0209.md) | Platform: surface failed security notices to administrators with a retry-now action | MVP | verifying | T-0197 | UC-01, UC-06 | 0 |
| [T-0219](T-0219.md) | Platform: show undeliverable (no-recipient) security notices to administrators with a way to add the contact | MVP | verifying | T-0209 | UC-06 | 0 |
| [T-0220](T-0220.md) | Platform: alert administrators to failed security notices outside the Settings list (count badge or home alert) | MVP | verifying | T-0209 | UC-01, UC-06 | 0 |
| [T-0201](T-0201.md) | Opening balances: Xero reader (trial balance and open invoices/bills at the balance date) | Phase 1 | todo | T-0126 | — | 0 |
| [T-0202](T-0202.md) | Opening balances screen: show currency, currency amount and rate of foreign-currency items | MVP | verifying | T-0126, T-0177 | — | 0 |
| [T-0191](T-0191.md) | AR: remittance account hardening — re-activation needs a new approval; notify Owners and Finance Admins of every change | MVP | todo | T-0180 | UC-01 | 0 |
| [T-0192](T-0192.md) | Security: rotate the session id on step-up re-authentication (ASVS 5.0 7.2.4) | MVP | verifying | — | — | 0 |
| [T-0085](T-0085.md) | UI: receipts, allocations, credit notes and refunds | MVP | review | T-0081, T-0046, T-0045, T-0055, T-0151 | UC-03, UC-11 | 2 |
| [T-0086](T-0086.md) | UI: bills, bills inbox and approvals | MVP | review | T-0081, T-0052, T-0051 | UC-05 | 1 |
| [T-0153](T-0153.md) | AP release API for the T-0087 screens: batch list, named batch view, bank-detail change list | MVP | review | T-0054, T-0053 | UC-06 | 1 |
| [T-0087](T-0087.md) | UI: supplier bank-detail verification and payment batch release (step-up) | MVP | review | T-0081, T-0054, T-0053, T-0056, T-0153 | UC-06 | 1 |
| [T-0154](T-0154.md) | UI: bank file (ABA) download on the payment batch screen | MVP | review | T-0087, T-0056, T-0057 | UC-06 | 1 |
| [T-0162](T-0162.md) | AP: preview the GP-009 confirmation journal from the posting engine (API) | MVP | todo | T-0057 | UC-06 | 0 |
| [T-0163](T-0163.md) | UI: record the bank's confirmation of a payment batch, with the GP-009 preview | MVP | todo | T-0154, T-0162, T-0057 | UC-06 | 0 |
| [T-0149](T-0149.md) | Bank reconciliation over HTTP (for the reconciliation screens) | MVP | review | T-0058, T-0059, T-0060, T-0061 | UC-08 | 3 |
| [T-0088](T-0088.md) | UI: statement import and bank reconciliation | MVP | review | T-0081, T-0061, T-0059, T-0149 | UC-08 | 1 |
| [T-0150](T-0150.md) | Bank: journal preview for a transaction from a line (suggestions → T-0160, large files → T-0161) | MVP | review | T-0149, T-0088 | UC-08 | 1 |
| [T-0160](T-0160.md) | Bank: accept a candidate suggestion (module, route, Accept button) — split from T-0150 | MVP | verifying | T-0149, T-0088 | UC-08 | 1 |
| [T-0161](T-0161.md) | Bank: accept large statement files over HTTP (route-scoped body limit) — split from T-0150 | MVP | verifying | T-0149 | UC-08 | 1 |
| [T-0089](T-0089.md) | UI: TB, P&L, balance sheet, GL detail, aged AR/AP | MVP | review | T-0081, T-0077 | — | 4 |
| [T-0090](T-0090.md) | UI: close checklist and period status | MVP | review | T-0081, T-0078, T-0079, T-0148 | UC-10 | 1 |
| [T-0091](T-0091.md) | UI: setup wizard | MVP | verifying | T-0081, T-0080, T-0123, T-0157 | — | 0 |
| [T-0176](T-0176.md) | UI: settings forms for setup wizard steps 1 and 3 (steps 4, 8, 10 → T-0185, T-0186) — split from T-0091 | MVP | verifying | T-0091 | — | 0 |
| [T-0185](T-0185.md) | UI: bank accounts settings screen (wizard step 4) — split from T-0176 | MVP | verifying | T-0176 | — | 0 |
| [T-0186](T-0186.md) | UI: numbering and billing (step 8) and approval amounts (step 10) settings screens — split from T-0176 | MVP | todo | T-0176 | — | 0 |
| [T-0193](T-0193.md) | Bank: change ABA details or archive a company bank account over HTTP — found in T-0185 | MVP | verifying | T-0185 | — | 0 |
| [T-0185](T-0185.md) | UI: bank accounts settings screen (wizard step 4) — split from T-0176 | MVP | todo | T-0176 | — | 0 |
| [T-0186](T-0186.md) | UI: numbering and billing (step 8) and approval amounts (step 10) settings screens — split from T-0176 | MVP | verifying | T-0176 | — | 0 |
| [T-0195](T-0195.md) | UI: invoice logo, accent colour and Stripe payout accounts on the Numbering and billing screen — split from T-0186 | MVP | verifying | T-0186 | claude | 0 |
| [T-0196](T-0196.md) | API: require an Idempotency-Key on POST /sod/exceptions/weekly/acknowledge — from T-0186 | MVP | verifying | T-0186 | — | 0 |
| [T-0177](T-0177.md) | UI: opening balances import and posting-profile matrix screens (wizard steps 9 and 7) — split from T-0091 | MVP | todo | T-0091 | — | 0 |
| [T-0176](T-0176.md) | UI: settings forms for setup wizard steps 1, 3, 4, 8 and 10 — split from T-0091 | MVP | todo | T-0091 | — | 0 |
| [T-0177](T-0177.md) | UI: opening balances import screen (wizard step 9) — split from T-0091; matrix moved to T-0187/T-0188 (DL-0650) | MVP | verifying | T-0091 | — | 0 |
| [T-0187](T-0187.md) | API: posting-profile matrix read and override routes (ADR-0082) — split from T-0177 | MVP | verifying | T-0039 | — | 0 |
| [T-0188](T-0188.md) | UI: posting-profile matrix screen (wizard step 7) — split from T-0177 | MVP | verifying | T-0187, T-0091 | — | 0 |
| [T-0092](T-0092.md) | UI: Salesforce sync issues inbox | MVP | review | T-0081, T-0071 | — | 0 |
| [T-0093](T-0093.md) | UI: users, roles, SoD exceptions report and audit log viewer | MVP | review | T-0081, T-0016, T-0015 | — | 0 |
| [T-0094](T-0094.md) | Self-hosted Docker Compose install (api, worker, web, postgres, keycloak) | MVP | review | T-0081, T-0030, T-0011 | — | 1 |
| [T-0095](T-0095.md) | CI security gates: SAST, dependency, container and secret scanning, SBOM | MVP | review | T-0001 | — | 1 |
| [T-0096](T-0096.md) | DAST smoke test against the compose stack | MVP | review | T-0094, T-0095 | — | 0 |
| [T-0097](T-0097.md) | Pilot hardening: backups, restore drill, security headers, rate limits (superseded by T-0142, T-0143, T-0144) | MVP | blocked | T-0094, T-0096 | — | 0 |
| [T-0142](T-0142.md) | Platform - API security headers, strict CORS and rate limits on auth and mutating routes | MVP | review | T-0094 | — | 1 |
| [T-0143](T-0143.md) | Ops - encrypted database backup and restore drill that proves the hash chain | MVP | verifying | T-0094 | — | 0 |
| [T-0144](T-0144.md) | Platform - CSRF guard with Fetch Metadata and Origin checks for cookie-authenticated mutations | MVP | review | T-0142 | — | 0 |
| [T-0098](T-0098.md) | Pilot data migration (opening balances, open AR/AP) and dry run | MVP | todo | T-0080, T-0142, T-0143, T-0144 | — | 0 |
| [T-0099](T-0099.md) | MVP gate: pilot month and gate evidence pack (human gate) | MVP | todo | T-0098, T-0082, T-0083, T-0084, T-0085, T-0086, T-0087, T-0088, T-0089, T-0090, T-0091, T-0092, T-0093, T-0069, T-0070, T-0072, T-0075, T-0068, T-0048, T-0047, T-0033, T-0031, T-0035 | — | 0 |
| [T-0100](T-0100.md) | EPIC — Phase 1 backlog (payroll bridge, BAS, collections, Rules Studio, …) | Phase 1 | todo | T-0099 | UC-04, UC-07, UC-09 | 12 |
| [T-0101](T-0101.md) | EPIC — Phase 2 backlog (multi-entity, deferred revenue, Peppol, …) | Phase 2 | todo | T-0100 | — | 0 |
| [T-0102](T-0102.md) | EPIC — Phase 3 backlog (defined at Gate 3) | Phase 3 | todo | T-0101 | — | 0 |

## Notes

- Design §9.2 build order is followed: Sprint 0 → platform → ledger core → tax/parties/products → AR/AP/ABA → bank →
  Salesforce/Stripe → reports/close/wizard → UI screens (each with Playwright evidence) → pilot hardening → MVP gate.
- Phase 1–3 are single epic cards that depend on the previous gate; they are split only after the human signs the gate (§9).
- UC-12 (LWC Account component) is MVP per §8.2/§9.1 use-case list but §9.1 Phase-1 scope also lists it — flagged for the product owner; carded as MVP.

## PR review follow-up

| Task | Title | Phase | Status | Depends on |
|---|---|---|---|---|
| [T-0112](T-0112.md) | Repair PR review build and outbox integration failures | MVP | done | none (owner-requested repair) |
| [T-0113](T-0113.md) | Install smoke: wait for completed setup reliably | MVP | done | T-0094 |
| [T-0114](T-0114.md) | Evidence recorder: portable real Vitest launch | Sprint 0 | done | T-0010 |
| [T-0115](T-0115.md) | AASB alignment: research Australian Accounting Standards and update the solution design | MVP | review | — |
| [T-0116](T-0116.md) | Template roles, accounts and source types for the AASB/GST golden postings | MVP | review | T-0031 |
| [T-0117](T-0117.md) | Promote period-end accounts to system roles (additive role binding) | Phase 1 | review | T-0116 |
| [T-0118](T-0118.md) | Tax codes in the database: effective-dated tax_code table, company rounding setting, line wiring | MVP | review | T-0034 |
| [T-0119](T-0119.md) | Chromium in the worker image and PDF rendering as a worker job | MVP | verifying | T-0041 |
| [T-0120](T-0120.md) | Worker: run approved billing batches and deliver document email as jobs | MVP | review | T-0044, T-0042 |
| [T-0121](T-0121.md) | Reconcile verification coverage and golden approval evidence | MVP | review | — | — | 0 |
| [T-0127](T-0127.md) | Bills inbox transports: IMAP polling (self-host) and provider inbound webhooks (SaaS) | MVP | verifying | T-0051 |
| [T-0215](T-0215.md) | Bills inbox transport: signed provider inbound webhooks (SaaS) | MVP | verifying | T-0127 |
| [T-0216](T-0216.md) | Bills mailbox: OAuth2 sign-in (authorization code + PKCE) and IMAP XOAUTH2 for Microsoft 365 and Google Workspace | MVP | verifying | T-0127 |
| [T-0227](T-0227.md) | Ops - least-privilege lf_backup role for the nightly backup (replace the superuser) | MVP | todo | T-0143 |
| [T-0228](T-0228.md) | Ops - point-in-time recovery (WAL archiving) for the hosted RPO 15 min and optional self-host PITR | Phase 1 | todo | T-0143 |
| [T-0223](T-0223.md) | Bills inbox transport: SendGrid Inbound Parse (signed security policy, send_raw) | MVP | verifying | T-0215 |
| [T-0224](T-0224.md) | Bills inbox transport: Postmark inbound (Basic credentials) and AWS SES via S3 + SNS | MVP | verifying | T-0215 |
| [T-0128](T-0128.md) | Restore the unit-coverage gate after the Line A integration | MVP | verifying | — | — | 0 |
| [T-0129](T-0129.md) | Per-party overdue-reminder pause (audited); daily job split to T-0147 | MVP | review | T-0068 | UC-04 | 0 |
| [T-0130](T-0130.md) | Stripe payouts: fetch from the API, payout.paid webhook, bank line match | MVP | verifying | T-0075, T-0060 | UC-03, UC-08 | 0 |
| [T-0131](T-0131.md) | AR invoices read and journal-preview API (list, detail, Show me the journal, approve) | MVP | review | T-0040, T-0041 | UC-01 | 0 |
| [T-0132](T-0132.md) | Approve one invoice over HTTP: permission, SoD and idempotent POST /ar/invoices/:id/approve | MVP | review | T-0131 | UC-01 | 0 |
| [T-0136](T-0136.md) | Bills inbox: HTTP routes and screen (list emailed bills, view PDF, code into a draft) | MVP | review | T-0051, T-0086 | UC-05 | 1 |
| [T-0166](T-0166.md) | Gross ECL allowance reconciliation from source lineage | MVP | blocked | T-0031, T-0048 | — | 3 |
| [T-0167](T-0167.md) | Accounting-review persona with canonical provenance | MVP | blocked | — | — | 1 |
| [T-0168](T-0168.md) | Single-supply attribution reconciliation and implementation | MVP | verifying | T-0047, T-0035 | UC-04 | 3 |
| [T-0203](T-0203.md) | Single-supply GST attribution: role binding, contract record and accruals receipt posting (GP-040) | MVP | verifying | T-0168 | UC-04 | 0 |
| [T-0204](T-0204.md) | Single-supply GST attribution: final invoice, price change, cancellation/refund and BAS-preparation reports (GP-045, GP-044) | MVP | verifying | T-0203 | UC-04, UC-11 | 1 |
| [T-0205](T-0205.md) | Single-supply receipts limited by the contract total as varied (review finding 7) | MVP | todo | T-0203, T-0204, T-0217, T-0232 | UC-04 | 0 |
| [T-0206](T-0206.md) | Single-supply documents on an open contract: s 29-70 tax invoice (candidate GP-046) and deposit-invoice refusal (ADR-0089 R9) | MVP | todo | T-0203 | UC-04 | 0 |
| [T-0207](T-0207.md) | AR: cancel a requested bank refund that no live payment batch pays | MVP | verifying | T-0190 | UC-11 | 0 |
| [T-0208](T-0208.md) | Refund region: check a Stripe refund with Stripe and ask or confirm a resend; nightly sweep for Stripe refunds no document records | MVP | todo | T-0189 | UC-11 | 0 |
| [T-0217](T-0217.md) | Single-supply cancellation and refund (GP-044a-d): refund approval path, contract refund with maker-checker, adjustment-note particulars | MVP | verifying | T-0204 | UC-04, UC-11 | 0 |
| [T-0218](T-0218.md) | Single-supply BAS preparation: basis guard, aged unbilled GST report, no negative G1/1A (G18/1B), credit_note_bas setting, lifecycle properties and primary-law reading | MVP | verifying | T-0217, T-0231 | UC-04, UC-11 | 0 |
| [T-0283](T-0283.md) | credit_note_bas company setting (accounting ADR-0124): GST-ADJ on credit notes, GP-044/GP-045c decreases and the single-supply final price reduction | MVP | verifying | T-0218 | UC-04, UC-11 | 0 |
| [T-0284](T-0284.md) | Single-supply lifecycle properties with cancellation and refund (T-0204 AC-5 rest) and the primary-law reading (AC-11) | MVP | todo | T-0218 | UC-04, UC-11 | 0 |
| [T-0208](T-0208.md) | Refund region: check a Stripe refund with Stripe and ask or confirm a resend; nightly sweep for Stripe refunds no document records | MVP | verifying | T-0189 | UC-11 | 0 |
| [T-0217](T-0217.md) | Single-supply cancellation, refund, receipt reversal, contract-variation document and cash-basis final invoice (GP-044, candidate GP-047+, GP-022) | MVP | todo | T-0204 | UC-04, UC-11 | 0 |
| [T-0218](T-0218.md) | Single-supply BAS preparation: basis guard, aged unbilled GST report, no negative G1/1A (G18/1B), credit_note_bas setting, lifecycle properties and primary-law reading | MVP | verifying | T-0217 | UC-04, UC-11 | 0 |
| [T-0229](T-0229.md) | Stripe: a refund that fails after it was recorded paid (refund.updated / charge.refund.updated webhook) | MVP | verifying | T-0189 | UC-11 | 0 |
| [T-0253](T-0253.md) | Stripe: the nightly sweep also finds recorded refunds that Stripe failed or canceled | MVP | verifying | T-0229, T-0208 | UC-11 | 0 |
| [T-0230](T-0230.md) | Bills inbox webhook: slow-upload protection (per-client in-flight cap, minimum transfer rate, first-byte timeout) | MVP | verifying | T-0215 | UC-05 | 0 |
| [T-0243](T-0243.md) | Bills mailbox OAuth2 hardening: code exchange outside the DB transaction, rotation failure handling, verifier cleanup, rotation-function tests | MVP | verifying | T-0216 | UC-05 | 0 |
| [T-0244](T-0244.md) | Backup role hardening: detect missing lf_backup on upgrade, large-object refusal, pg_hba script robustness, /32 rule | MVP | todo | T-0227 | — | 0 |
| [T-0255](T-0255.md) | Refunds: close the post-withdrawal Stripe window (re-check at Stripe after a withdrawal; hold bank refunds of freed credit until it clears) | MVP | verifying | T-0207, T-0208 | UC-11 | 0 |
| [T-0256](T-0256.md) | Own-transaction routes: startup guard and tests for misuse; refresh step-up/permissions per run; role-removed test; flagged-mailbox backoff | MVP | todo | T-0243 | UC-05 | 0 |
| [T-0257](T-0257.md) | Stripe: a worker without a Stripe key turns approval send retries into Sync issues instead of completing them silently | MVP | todo | T-0255 | UC-11 | 0 |
| [T-0265](T-0265.md) | Mailbox Test connection follow-ups: tenant-scoped rate-limit key, commit a re-sealed token before IMAP, per-tenant concurrency cap | MVP | todo | T-0237 | UC-05 | 0 |
| [T-0266](T-0266.md) | Payment batches: database requires a cancelled status once a cancellation row exists; inserts start as draft only | MVP | verifying | T-0241 | UC-06 | 0 |
| [T-0277](T-0277.md) | Keyless send and batch guard follow-ups: re-throw transient read errors, NOT_PAYABLE parity, release-vs-cancel race test, runbook note | MVP | verifying | T-0257, T-0266 | UC-11, UC-06 | 0 |
| [T-0278](T-0278.md) | createPool end(): bounded wait, then destroy remaining sockets; narrow and log shutdown errors | MVP | verifying | T-0247 | — | 0 |
| [T-0289](T-0289.md) | Platform: acknowledge a no-recipient security notice (who, when, how confirmed) so unacknowledged ones join the shell alert | MVP | verifying | T-0219, T-0220 | UC-01, UC-06 | 0 |
| [T-0290](T-0290.md) | Salesforce: prove the <instance_url>/<record id> link opens the Account in a scratch org (no-recipient notices) | MVP | todo | T-0219 | UC-06 | 0 |
| [T-0291](T-0291.md) | AR: fix the zero-amount customer-prepayments line on a cash-basis single-supply receipt (LINE_SIDE property counterexample) | MVP | verifying | T-0249 | UC-04 | 0 |
| [T-0292](T-0292.md) | AR: single-supply variation follow-ups from the T-0232 accounting review — narrow the ordering refusals, measure change GST as a difference | MVP | verifying | T-0232 | UC-04, UC-11 | 0 |
| [T-0350](T-0350.md) | Research: read GST Act s 19-50, s 19-55 and s 29-20 and confirm the single-supply variation measure and ordering (RQ-0222, DL-1360, DL-1361) | MVP | review | T-0292 | UC-04, UC-11 | 0 |
| [T-0351](T-0351.md) | AR: post a variation agreed before the GST attribution as a correction dated at the attribution (research + golden) | MVP | todo | T-0292, T-0350 | UC-04, UC-11 | 0 |
| [T-0293](T-0293.md) | AR/tax: issue adjustment notes as numbered documents and flag decreases over $75 without a note in BAS preparation | MVP | verifying | T-0232, T-0218 | UC-04, UC-11 | 0 |
| [T-0300](T-0300.md) | Security follow-ups from the round-16 review: link-once receipt trigger, one inbound limits source, token test for the attention count, Salesforce link host allowlist | MVP | todo | T-0223, T-0219, T-0220 | UC-05, UC-06 | 0 |
| [T-0301](T-0301.md) | Tax/AR: T-0283 accounting-review fixes — credit note on a single-supply final invoice dated by contract attribution (GP-058e), zero-GST guard on cancellation, mixed-month BAS test | MVP | todo | verifying | UC-04, UC-11 | 0 |
| [T-0304](T-0304.md) | Security notices: acknowledgement follow-ups from re-review 2 — no second SoD exception on a replay, note-filter separators and Unicode digits, case-insensitive notice id | MVP | todo | T-0289 | UC-06 | 0 |
| [T-0305](T-0305.md) | Backup: explain the intermittent PGDMP needle found in an encrypted backup (restore-drill SS-PLAT-176, CI job 142516377038) | MVP | verifying | — | — | 0 |
| [T-0306](T-0306.md) | Images: web image OpenSSL High CVEs with no Alpine fix (nginx links libssl3) | MVP | todo | — | — | 0 |
| [T-0312](T-0312.md) | AR: T-0301 accounting-review minors — GP-022a and cash-basis credit-note regression cases; GP-059 document reference | MVP | todo | T-0301 | UC-04, UC-11 | 0 |
| [T-0314](T-0314.md) | Salesforce connector: validate instance_url from the token response before sending the access token (https, Salesforce domains only) | MVP | verifying | T-0300 | UC-01, UC-12 | 0 |
| [T-0320](T-0320.md) | Sync issues: explain Salesforce sign-in failures (SalesforceAuthError codes, incl. untrusted_instance_url) in plain words | MVP | verifying | T-0314 | UC-12 | 0 |
| [T-0312](T-0312.md) | AR: T-0301 accounting-review minors — GP-022a and cash-basis credit-note regression cases; GP-059 document reference | MVP | verifying | T-0301 | UC-04, UC-11 | 0 |
| [T-0326](T-0326.md) | Research: re-check one comparable-system vendor document for RQ-0213 source 6 (credit-memo tax date of the referenced billing document) | MVP | todo | T-0312 | UC-11 | 0 |
| [T-0314](T-0314.md) | Salesforce connector: validate instance_url from the token response before sending the access token (https, Salesforce domains only) | MVP | todo | T-0300 | UC-01, UC-12 | 0 |
| [T-0315](T-0315.md) | Security notices and receipts: hardening from the T-0300/T-0304 review — note filter removes Unicode format characters, insert-time receipt guard, opt-in performedBy | MVP | todo | T-0300, T-0304 | UC-05, UC-06 | 0 |
| [T-0316](T-0316.md) | Dependencies: resolve the 5 moderate pnpm audit advisories (nodemailer x3, seroval x2 via @tanstack/react-router) | MVP | verifying | — |  | 0 |
| [T-0321](T-0321.md) | Salesforce connector: request functions accept only a checked instance origin; Pub/Sub endpoint allowlist | MVP | todo | T-0314 | UC-01, UC-12 | 0 |
| [T-0322](T-0322.md) | Security notices: note filter also catches combining marks, : and | separators, spaced commas and non-decimal numerals (or document the limit) | MVP | verifying | T-0315 | UC-06 | 0 |
| [T-0321](T-0321.md) | Salesforce connector: request functions accept only a checked instance origin; Pub/Sub endpoint allowlist | MVP | verifying | T-0314 | UC-01, UC-12 | 0 |
| [T-0322](T-0322.md) | Security notices: note filter also catches combining marks, : and | separators, spaced commas and non-decimal numerals (or document the limit) | MVP | todo | T-0315 | UC-06 | 0 |
| [T-0323](T-0323.md) | Database: pin search_path on app.sod_is_superuser() and the 0100 receipt trigger function; test that lf_app has no TEMP privilege | MVP | todo | T-0315 |  | 0 |
| [T-0330](T-0330.md) | Database: search_path test allows only app and audit between pg_catalog and pg_temp; decide pg-boss functions | MVP | todo | T-0323 |  | 0 |
| [T-0331](T-0331.md) | pg-boss pins: detect lost search_path pins at runtime; one transaction for the pin loop; schema-qualified names; non-partitioned queue test | MVP | todo | T-0330 | — | 0 |
| [T-0354](T-0354.md) | Backup leak check: also search the whole file for the dump's first 11 bytes (signature + binary version) | MVP | todo | T-0305 | — | 0 |
| [T-0355](T-0355.md) | API start-up warns when inbound upload limits are weaker than the defaults | MVP | todo | T-0235 | — | 0 |
| [T-0357](T-0357.md) | Tax settings: serialise PUT /setup/tax per company so the credit_note_bas period-start rule cannot race | MVP | todo | T-0298 | — | 0 |
| [T-0358](T-0358.md) | Tests: remove the temp folders they create (lf-conductor, lf-evidence, lf-mig, lf-kmscfg, lf-fakelog, lf-backlog) so runs do not fill the disk | MVP | verifying | — | — | 0 |
| [T-0370](T-0370.md) | Security contract tests: remove their lf-dast-* and lf-security-fixture-* temp folders | MVP | review | T-0358 | — | 0 |
| [T-0359](T-0359.md) | Worker: bound the start-up pg-boss pin check with connect and statement timeouts; test names that need quoting | MVP | todo | T-0331 | — | 0 |
| [T-0360](T-0360.md) | Tax/AR: GST-ADJ coding follows the resolved posting date for final invoices, cancellations, refunds and credit notes (before production) | MVP | todo | T-0292 | UC-04, UC-11 | 0 |
| [T-0361](T-0361.md) | AR: GST_DRIFT messages must not suggest a price variation; tighten SS-PLAT-236 r6 assertion | MVP | todo | T-0292 | UC-04, UC-11 | 0 |
| [T-0359](T-0359.md) | Worker: bound the start-up pg-boss pin check with connect and statement timeouts; test names that need quoting | MVP | verifying | T-0331 | — | 0 |
| [T-0360](T-0360.md) | Tax/AR: GST-ADJ coding follows the resolved posting date for final invoices, cancellations, refunds and credit notes (before production) | MVP | verifying | T-0292 | UC-04, UC-11 | 0 |
| [T-0361](T-0361.md) | AR: GST_DRIFT messages must not suggest a price variation; tighten SS-PLAT-236 r6 assertion | MVP | verifying | T-0292 | UC-04, UC-11 | 0 |
| [T-0374](T-0374.md) | AR/AP: allocations of documents moved by the redirect lock policy use the entry's date | MVP | verifying | T-0360 | UC-04, UC-05, UC-11 | 0 |
| [T-0375](T-0375.md) | Single supply: GST correction for a drifted attributed GST (start only if gstDrift ever lists a contract) | MVP | todo | T-0361 | UC-04, UC-11 | 0 |
| [T-0390](T-0390.md) | Invoice email in the self-hosted stack: SMTP settings as a compose secret; the email attaches the stored PDF | MVP | todo | T-0119 | UC-01, UC-02 | 0 |
| [T-0391](T-0391.md) | Stored document PDFs: authorised download through the API and the Salesforce PDF link | MVP | review | T-0119 | UC-01, UC-02 | 1 |
| [T-0390](T-0390.md) | Invoice email in the self-hosted stack: SMTP settings as a compose secret; the email attaches the stored PDF | MVP | review | T-0119 | UC-01, UC-02 | 0 |
| [T-0391](T-0391.md) | Stored document PDFs: authorised download through the API and the Salesforce PDF link | MVP | todo | T-0119 | UC-01, UC-02 | 0 |
| [T-0392](T-0392.md) | Worker image: remove Chromium again (image scan Highs with no fix); keep the PDF job and table with rendering off until a separate PDF image exists | MVP | verifying | T-0119 | UC-01 | 1 |
| [T-0393](T-0393.md) | PDF rendering: a separate locked-down PDF-renderer image (research base images whose Chromium passes the scan; new ADR; owner OK to add it to the scan workflow) | MVP | todo | T-0392 | UC-01 | 0 |
| [T-0408](T-0408.md) | PDF renderer hardening before any renderer is enabled: relaunch after a disconnect, gate the invoice email like the PDF job, no browser under a writable /tmp, wording and docs fixes | MVP | review | T-0392 | UC-01 | 0 |
| [T-0414](T-0414.md) | Adjustment notes: count only notes held by the BAS date, refuse future issue dates and a missing supplier ABN, report the decrease to defer | MVP | review | T-0293 | UC-01 | 0 |
| [T-0419](T-0419.md) | Adjustment notes held as at lodgement: record when a note was issued and when the BAS was lodged | MVP | review | T-0414 | UC-04, UC-11 | 0 |
| [T-0420](T-0420.md) | Show the single-supply BAS lodgement warnings on the BAS preparation route and screen when they are built | MVP | review | T-0414 | UC-04, UC-11 | 0 |
| [T-0415](T-0415.md) | Mailgun inbound db test fails intermittently on timing under full-suite load | MVP | review | — | — | 0 |
| [T-0416](T-0416.md) | Inbound email hardening before ADR-0139 is accepted: SNS topic publish policy as a documented trust root, Postmark auth before the body is read, SES low findings | MVP | review | T-0224 | UC-02 | 1 |
| [T-0417](T-0417.md) | SES certificate fetch budget per client so forged certificate names cannot stop SES intake; transient fetch failures not cached for 60 s | MVP | review | T-0416 | UC-02 | 1 |
| [T-0418](T-0418.md) | SES certificate budget keyed on the IPv6 /64 and shared URLs prioritised; install note for front proxies without X-Forwarded-For | MVP | review | T-0417 | UC-02 | 0 |
| [T-0421](T-0421.md) | inbound_email rate class keyed on the IPv6 /64 (as the SES certificate budget is) | MVP | review | T-0418 | UC-02 | 1 |
| [T-0422](T-0422.md) | SES certificate asker map bounded per URL (N-5); ADR-0139 amendment 3 memory and residual-risk wording corrected | MVP | review | T-0418 | UC-02 | 0 |
| [T-0418](T-0418.md) | SES certificate budget keyed on the IPv6 /64 and shared URLs prioritised; install note for front proxies without X-Forwarded-For | MVP | todo | T-0417 | UC-02 | 0 |
| [T-0423](T-0423.md) | SendGrid inbound db test: hold the in-flight upload on its own long-timeout instance and wait for its bytes, as T-0415 did for Mailgun | MVP | review | T-0415 | — | 0 |
| [T-0424](T-0424.md) | Security contract tests: a failed temp-folder removal warns instead of failing the gate run | MVP | review | T-0370 | — | 0 |
| [T-0406](T-0406.md) | Documents: email delivery and stored PDF of credit notes and adjustment notes (ar.credit_note.posted, ar.adjustment_note.issued) | MVP | todo | T-0293, T-0393 | UC-11 | 0 |
| [T-0407](T-0407.md) | Tax research: read GST Act s 29-20(3), 29-75, 29-80 and GSTR 2013/2 from primary text; decide whether the supplier's decrease must wait for an issued note | MVP | review | T-0293 | UC-04, UC-11 | 0 |
| [T-0427](T-0427.md) | Single-supply BAS preparation applies ADR-0140 R6: a decrease over $75 without a note held at lodgement leaves that BAS and goes to the first BAS lodged while held | MVP | verifying | T-0419 | UC-04, UC-11 | 1 |
| [T-0428](T-0428.md) | Tax research: read GST Act s 29-20(3), 29-75, 29-80, s 195-1 and the 2022 adjustment-note Determination in full once reachable; confirm RQ-0245 and RQ-0246 | MVP | todo | T-0407, T-0350 | UC-04, UC-11 | 0 |
| [T-0434](T-0434.md) | BAS preparation screen shows every single-supply review list | MVP | todo | T-0420 | UC-04, UC-11 | 0 |
| [T-0435](T-0435.md) | Decide whether the as-at preview of an unlodged BAS period counts a note only from the day it was recorded | MVP | todo | T-0419 | UC-04, UC-11 | 0 |
| [T-0429](T-0429.md) | SES certificate budget: deterministic operation-count test replaces the timing ratio gate (SS-PLAT-399); amendment 4 note on evicting SNS's URL entry | MVP | review | T-0422 | UC-02 | 1 |
| [T-0438](T-0438.md) | Invoice PDF render outside the delivery transaction (connection held only to load and store) | MVP | todo | T-0390 | UC-01, UC-02 | 0 |
| [T-0439](T-0439.md) | Independent security review of T-0390 (SMTP URL compose secret, render queue, size cap, stored-PDF email) | MVP | todo | T-0390 | UC-01, UC-02 | 0 |
| [T-0400](T-0400.md) | Setup journey against the real stack: Playwright drives the web app on createApi and a migrated PostgreSQL (follow-up of T-0182, DL-1480) | MVP | todo | T-0182 | UC-SETUP | 0 |
| [T-0401](T-0401.md) | Shell keyboard-path spec (SS-PLAT-53) fails on the base branch: the first Tab does not focus the skip link | MVP | todo | — | — | 0 |
| [T-0402](T-0402.md) | Stripe payouts: catch-up sweep of paid payouts (List Payouts) and reversal of a payout that fails after paid | MVP | review | T-0130 | UC-03, UC-08 | 1 |
| [T-0403](T-0403.md) | Bank matching: stored suggestions for ambiguous or reference-less Stripe payout lines | MVP | review | T-0130 | UC-08 | 1 |
| [T-0436](T-0436.md) | Bank reconciliation of a failed Stripe payout: match the return line to GP-061, cancel a never-arrived pair, exclude failed payouts from payout candidates | MVP | verifying | T-0402 | UC-08 | 0 |
| [T-0437](T-0437.md) | Stripe payouts: a person-started catch-up of payouts older than the nightly sweep window (30 days) | MVP | todo | T-0402 | UC-03, UC-08 | 0 |
| [T-0401](T-0401.md) | Shell keyboard-path spec (SS-PLAT-53) fails on the base branch: the first Tab does not focus the skip link | MVP | verifying | claude | — | 0 |
| [T-0334](T-0334.md) | Security notices: pin the accepted time-rule cases and add a seeded SQL-vs-TypeScript fuzz to the note-filter parity test | MVP | verifying | T-0322 | UC-06 | 0 |
| [T-0322](T-0322.md) | Security notices: note filter also catches combining marks, : and | separators, spaced commas and non-decimal numerals (or document the limit) | MVP | todo | T-0315 | UC-06 | 0 |
| [T-0323](T-0323.md) | Database: pin search_path on app.sod_is_superuser() and the 0100 receipt trigger function; test that lf_app has no TEMP privilege | MVP | verifying | T-0315 | claude | 0 |
| [T-0324](T-0324.md) | Dependencies: resolve the dev-only pnpm audit advisories (minimatch, glob, @babel/core in eslint, jest and testcontainers chains) | MVP | todo | T-0316 |  | 0 |
| [T-0314](T-0314.md) | Salesforce connector: validate instance_url from the token response before sending the access token (https, Salesforce domains only) | MVP | todo | T-0300 | UC-01, UC-12 | 0 |
| [T-0315](T-0315.md) | Security notices and receipts: hardening from the T-0300/T-0304 review — note filter removes Unicode format characters, insert-time receipt guard, opt-in performedBy | MVP | verifying | T-0300, T-0304 | UC-05, UC-06 | 0 |
| [T-0316](T-0316.md) | Dependencies: resolve the 5 moderate pnpm audit advisories (nodemailer x3, seroval x2 via @tanstack/react-router) | MVP | todo | — |  | 0 |
| [T-0294](T-0294.md) | Tax/AR: report on the cash-basis BAS the GST of a prepaid single-supply contract that no receipt carried (GST-only rounding residue) | MVP | todo | T-0291 | UC-04, UC-11 | 0 |
| [T-0298](T-0298.md) | Settings API and setup wizard step 3: expose the credit_note_bas setting (net \| ato_adjustment) | MVP | verifying | T-0283 | UC-04, UC-11 | 0 |
| [T-0299](T-0299.md) | credit_note_bas follow-ups: a GP-019 void in a later BAS period follows the setting; worksheet G7/G18 amounts for code-driven adjustments | MVP | todo | T-0283 | UC-10, UC-11 | 0 |
| [T-0266](T-0266.md) | Payment batches: database requires a cancelled status once a cancellation row exists; inserts start as draft only | MVP | todo | T-0241 | UC-06 | 0 |
| [T-0275](T-0275.md) | API and scheduler pg pools: drain on shutdown and decide what an idle connection terminated by the server does | MVP | verifying | T-0247 | — | 0 |
| [T-0243](T-0243.md) | Bills mailbox OAuth2 hardening: code exchange outside the DB transaction, rotation failure handling, verifier cleanup, rotation-function tests | MVP | todo | T-0216 | UC-05 | 0 |
| [T-0244](T-0244.md) | Backup role hardening: detect missing lf_backup on upgrade, large-object refusal, pg_hba script robustness, /32 rule | MVP | verifying | T-0227 | — | 3 |
| [T-0247](T-0247.md) | Restore-drill db test: intermittent unhandled 57P01 (terminating connection due to administrator command) after the run | MVP | todo | T-0143 | — | 1 |
| [T-0235](T-0235.md) | Bills inbox webhook: upload limits configurable from the environment (compose + config.ts) | MVP | verifying | T-0230 | UC-05 | 0 |
| [T-0356](T-0356.md) | Compose install: pass the bills-inbox webhook keys (as secrets) and inbound domain to the api | MVP | verifying | T-0235 | UC-05 | 0 |
| [T-0241](T-0241.md) | AP: cancel an unreleased payment batch so its bills and refunds can be re-batched or cancelled | MVP | verifying | T-0207 | UC-06, UC-11 | 1 |
| [T-0230](T-0230.md) | Bills inbox webhook: slow-upload protection (per-client in-flight cap, minimum transfer rate, first-byte timeout) | MVP | todo | T-0215 | UC-05 | 0 |
| [T-0231](T-0231.md) | Single-supply receipt reversal and its BAS label, cash-basis final invoice (GP-022), nothing-attributed final invoice decision and final-invoice delivery event | MVP | verifying | T-0217 | UC-04 | 0 |
| [T-0232](T-0232.md) | Single-supply contract-variation document dated at agreement (candidate goldens GP-047+, review finding 7) | MVP | todo | T-0217 | UC-04 | 0 |
| [T-0249](T-0249.md) | Single-supply cash-basis final invoice (GP-022), nothing-attributed final invoice (GP-022a) and the final invoice's ar.invoice.posted delivery event | MVP | todo | T-0231 | UC-04 | 0 |
| [T-0237](T-0237.md) | Bills mailbox settings: password mailbox API, test connection, inbound address show/rotate and the Settings screen | MVP | verifying | T-0216, T-0215 | UC-05 | 0 |
| [T-0251](T-0251.md) | Bills mailbox poller uses the IMAP destination guard (port 993, public addresses, pinned; stored class host_not_allowed) | MVP | todo | T-0237 | UC-05 | 0 |
| [T-0238](T-0238.md) | Bills mailbox: unattended OAuth grants (Microsoft 365 app-only client credentials, Google service-account delegation) | Phase 1 | todo | T-0216 | UC-05 | 0 |
| [T-0122](T-0122.md) | Customer refund via Stripe refund API — superseded by T-0074 | MVP | blocked | T-0055, T-0073, T-0074 | UC-11 | 0 |
| [T-0145](T-0145.md) | AR write-off: resolve the ECL allowance by the AR_ECL_ALLOWANCE role | Phase 1 | review | T-0117 | UC-11 | 0 |
| [T-0146](T-0146.md) | GL: re-bind a system role (core or period-end) through the API | Phase 1 | todo | T-0117, T-0082 | — | 0 |
| [T-0147](T-0147.md) | Worker: daily overdue-reminder run for every company (cross-tenant scheduling) | MVP | review | T-0129 | — | 0 |
| [T-0148](T-0148.md) | Close checklist and period list over HTTP (for the close screen) | MVP | review | T-0078, T-0079 | UC-10 | 0 |
| [T-0159](T-0159.md) | Mark ar_settings.ecl_allowance_account_id deprecated (column comment) and drop the template suggestion | MVP | review | T-0145 | UC-03 | 0 |
| [T-0169](T-0169.md) | RBAC: ar.invoice.approve, ar.refund.create/approve, settings.setup.manage (DL-0477) | MVP | review | — | UC-01, UC-11 | 1 |
| [T-0182](T-0182.md) | Setup wizard end to end: a fresh tenant completes setup through the UI (T-0091 AC-1) | MVP | verifying | T-0091, T-0176, T-0177, T-0188 | UC-SETUP | 0 |
| [T-0287](T-0287.md) | Inbound transports: live confirmation of SendGrid signed Parse and Mailgun retry facts | MVP | todo | T-0223 |
| [T-0404](T-0404.md) | Bills inbox SES: durable worker fetch from S3 and AWS role credentials | MVP | todo | T-0224 | UC-05 | 0 |
| [T-0405](T-0405.md) | Bills inbox: live confirmation of the Postmark and SES transports | MVP | todo | T-0224 | UC-05 | 0 |
| [T-0440](T-0440.md) | Adjustment-note renditions: store the issued adjustment note PDF and download it like the invoice PDF | MVP | todo | T-0391 | UC-11 | 0 |
| [T-0441](T-0441.md) | Salesforce PDF link end to end: worker registers the write-back handler with LF_PUBLIC_URL; signed-out link opens sign-in and returns; Download PDF on the invoice page | MVP | todo | T-0391, T-0067 | UC-01, UC-02 | 0 |
| [T-0442](T-0442.md) | Stored-PDF download hardening from the T-0391 security review (bidi names, cross-site popup oracle, pdfUrl origin) | MVP | todo | T-0391 | UC-01, UC-02 | 0 |
| [T-0448](T-0448.md) | Stripe payout failure hardening from the T-0402 security review (null source, guard lines, stuck payouts raise a Sync issue, log redaction) | MVP | verifying | T-0402 | UC-08 | 0 |
| [T-0458](T-0458.md) | Stripe webhook: ignore payout and refund events of a Connect account (`event.account`) before any Stripe call | MVP | verifying | T-0448 | UC-03, UC-08 | 0 |
| [T-0459](T-0459.md) | Stripe refund sweep: consume the nightly fan-out as a logged no-op when the worker has no Stripe key | MVP | verifying | T-0448 | UC-08 | 0 |
| [T-0442](T-0442.md) | Stored-PDF download hardening from the T-0391 security review (bidi names, cross-site popup oracle, pdfUrl origin) | MVP | verifying | T-0391 | UC-01, UC-02 | 0 |
| [T-0449](T-0449.md) | Follow-ups from the T-0442 security review: same-origin download interstitial, raw pdfUrl canonical form, paymentUrl origin | MVP | todo | T-0442 | UC-01, UC-02 | 0 |
| [T-0446](T-0446.md) | Undo a reconciled failed-payout pair: refused under a completed reconciliation or a hard-locked period | MVP | verifying | T-0436 | UC-08 | 0 |
| [T-0447](T-0447.md) | Failed Stripe payouts on the bank reconciliation screen: list pairs still outstanding, reconcile a pair (API route + UI action), screenshots | MVP | verifying | T-0436 | UC-08 | 0 |
| [T-0454](T-0454.md) | unmatchLine takes the bank-account lock shared with completeReconciliation (lock order bank account → line) | MVP | verifying | T-0446 | UC-08 | 0 |
| [T-0466](T-0466.md) | Stripe payout failure posted after its deposit was matched to a line dated after the failure raises a Sync issue | MVP | verifying | T-0454 | UC-03, UC-08 | 0 |
| [T-0474](T-0474.md) | Reconciliation report reads balance, lines and items from one snapshot | MVP | verifying | T-0454 | UC-08 | 0 |
| [T-0477](T-0477.md) | Stripe: a rule for signed events that carry an organisation context | MVP | todo | T-0458 | UC-03 | 0 |
| [T-0478](T-0478.md) | API error log: sanitised file and line for unexpected errors | MVP | verifying | T-0463 | UC-08 | 0 |
| [T-0479](T-0479.md) | Worker queues: no raw error text in pgboss.job.output | MVP | verifying | T-0459 | UC-08 | 0 |
| [T-0480](T-0480.md) | Refund sweep: a worker without the Stripe key must not take jobs from one that has it | MVP | verifying | T-0459 | UC-03 | 0 |
| [T-0486](T-0486.md) | Payout sweep: a worker without the Stripe key must not take the job; inbox poll log text | MVP | verifying | T-0480 | UC-03, UC-08 | 0 |
| [T-0493](T-0493.md) | Payout sweep: log when the nightly job was never claimed | MVP | verifying | T-0486 | UC-03, UC-08 | 0 |
| [T-0488](T-0488.md) | BAS warnings: an earlier BAS prepared late beside a claim made after lodgement; clearer warning and recording-form text | MVP | todo | T-0457 | UC-04, UC-11 | 0 |
| [T-0486](T-0486.md) | Payout sweep: a worker without the Stripe key must not take the job; inbox poll log text | MVP | todo | T-0480 | UC-03, UC-08 | 0 |
| [T-0488](T-0488.md) | BAS warnings: an earlier BAS prepared late beside a claim made after lodgement; clearer warning and recording-form text | MVP | verifying | T-0457 | UC-04, UC-11 | 0 |

## Latest update — 2026-11-01
Existing T-0095 work saved as WIP at user request:
- Added digest-pinned Semgrep, Gitleaks, Syft and Grype inventory and three SAST rules.
- Added Docker runner for SAST, secrets/history, SBOM and vulnerabilities, with read-only source mounts, offline scans, redacted secret reports and separate advisory updates.
- Added four real-scanner test cases and two workflow contract tests.
- Validation: both JavaScript files pass node --check. Focused Vitest contract outside sandbox: 1 passed / 1 failed (security workflow triggers must exist; .github/workflows/security.yml is absent). Sandbox attempt failed to resolve unplugin-swc.
- Not run: real Docker scanner tests, digest verification, full verifier, independent review. Original RED-before-implementation sequence is not established.
- Next: reclaim T-0095, implement authorized workflow and prove seeded failures before full verification/review. Released to todo; no green checkpoint or completed acceptance criteria.
- ADR-0043 was accepted in DL-0241; historical approval blockers below are superseded.
| [T-0456](T-0456.md) | R6 BAS labels under credit_note_bas = ato_adjustment and on the cash basis: prove the moved labels and the GST reconciliation | MVP | verifying | T-0427 | UC-04, UC-11 | 0 |
| [T-0457](T-0457.md) | BAS lodgement recorded late for an earlier period: warn when it changes which lodged BAS took a carried decrease | MVP | verifying | T-0427 | UC-04, UC-11 | 0 |
| [T-0460](T-0460.md) | BAS preparation lists decreases still waiting for an adjustment note from earlier periods; time-limit research | MVP | todo | T-0427 | UC-01 | 0 |
| [T-0461](T-0461.md) | Outbox prepare and rendition hardening from the T-0438 security review (read-only prepare, guarded insertInvoiceRendition, pool acquire timeout) | MVP | todo | T-0438 | UC-01, UC-02 | 0 |
| [T-0462](T-0462.md) | Sign-in return path hardening from the T-0441 security review (planted lf_return_to cookie, dot segments, failed-callback cleanup, router search keys) | MVP | verifying | T-0441 | UC-01, UC-02 | 0 |
| [T-0463](T-0463.md) | API: unexpected errors from the Stripe webhook (and other routes) are logged without raw message text or stack | MVP | todo | T-0448 | UC-03, UC-08 | 0 |
| [T-0468](T-0468.md) | __Host- cookie names for lf_session, lf_oidc and lf_return_to on https deployments (sibling-subdomain cookie tossing) | MVP | todo | T-0462 | UC-01, UC-02 | 0 |
| [T-0469](T-0469.md) | Invoice page Download PDF with an expired session saves the 401 JSON as the file (T-0441 security review I-6) | MVP | verifying | T-0462 | UC-01, UC-02 | 0 |
| [T-0464](T-0464.md) | Lodged BAS: let the preparer enter the lodged labels and claimed decreases when they differ from the preparation | MVP | todo | T-0457 | UC-04, UC-11 | 0 |
| [T-0465](T-0465.md) | Lodged BAS: list changes to a lodged period after lodgement (snapshot vs current preparation) | MVP | todo | T-0457 | UC-04, UC-11 | 0 |
| [T-0461](T-0461.md) | Outbox prepare and rendition hardening from the T-0438 security review (read-only prepare, guarded insertInvoiceRendition, pool acquire timeout) | MVP | verifying | T-0438 | UC-01, UC-02 | 0 |
| [T-0462](T-0462.md) | Sign-in return path hardening from the T-0441 security review (planted lf_return_to cookie, dot segments, failed-callback cleanup, router search keys) | MVP | todo | T-0441 | UC-01, UC-02 | 0 |
| [T-0470](T-0470.md) | Invoice email holds a stored PDF whose printed remittance account is no longer in force (T-0461 security review L-3) | MVP | verifying | T-0461 | UC-01, UC-02 | 0 |
| [T-0485](T-0485.md) | Decide how (and whether) customers of open invoices are told that the remittance account changed (T-0470 follow-up) | MVP | todo | T-0470 | UC-01, UC-02 | 0 |
| [T-0487](T-0487.md) | Invoice PDF versions: list earlier versions, and a manual path for legacy PDFs that need review, including sending the held email (T-0470 follow-up; release condition) | MVP | verifying | T-0470 | UC-01, UC-02 | 0 |
| [T-0489](T-0489.md) | Customer emails other than the invoice email (overdue reminder; future statement and credit-note emails) must not contradict the issued document: seller name read live (T-0470 follow-up) | MVP | todo | T-0470 | UC-01, UC-04 | 0 |
| [T-0494](T-0494.md) | Security updates: Node 22.24.0, Vite, parse5 and domutils (image scan failures); rename a test label the secret scan flags | MVP | verifying | — | UC-03 | 1 |
| [T-0495](T-0495.md) | PostgreSQL 17.12 crashes with a segmentation fault in every GitHub coverage run | MVP | verifying | — | UC-03 | 0 |
| [T-0489](T-0489.md) | Customer emails other than the invoice email (overdue reminder; future statement and credit-note emails) must not contradict the issued document: seller name read live (T-0470 follow-up) | MVP | verifying | T-0470 | UC-01, UC-04 | 0 |
| [T-0463](T-0463.md) | API: unexpected errors from the Stripe webhook (and other routes) are logged without raw message text or stack | MVP | verifying | T-0448 | UC-03, UC-08 | 0 |
| [T-0472](T-0472.md) | API: errors from plain Express middleware (outside Nest's filters) are logged without raw text or stack | MVP | verifying | T-0463 | UC-03, UC-08 | 0 |
| [T-0475](T-0475.md) | Lodged BAS snapshot: store the labels in lodged form (whole dollars, no negatives); G labels on error corrections; cash-basis notice | MVP | todo | T-0457 | UC-04, UC-11 | 0 |
| [T-0476](T-0476.md) | BAS preparation: batch the per-contract GST drift query loop | MVP | todo | T-0457 | UC-04, UC-11 | 0 |
| [T-0481](T-0481.md) | BAS screen: open on the last full BAS period of the frequency in force, not always last month | MVP | todo | T-0457 | UC-04, UC-11 | 0 |
| [T-0482](T-0482.md) | BAS recording fence: fence changes to account_system_role (GST account roles) | MVP | verifying | T-0457 | UC-04, UC-11 | 0 |
| [T-0492](T-0492.md) | Bank reconciliation screen marks a match that a later Stripe payout failure made impossible | MVP | todo | T-0466 | UC-08 | 0 |
| [T-0496](T-0496.md) | Stripe payout failure date in the bank's time zone for the late-match check and the 0112 guard | MVP | verifying | T-0466 | UC-03, UC-08 | 0 |
| [T-0499](T-0499.md) | BAS after a change of GST basis: documents crossing the change are reported twice or never; warn, then report each once | MVP | todo | T-0456 | UC-04, UC-11 | 0 |
| [T-0505](T-0505.md) | R6 on the cash basis by settled share, for the day a split settlement can be recorded | MVP | todo | T-0456 | UC-04, UC-11 | 0 |
| [T-0503](T-0503.md) | BAS screen: a link to the oldest period not recorded as lodged | MVP | todo | T-0481 | UC-04, UC-11 | 0 |
| [T-0506](T-0506.md) | BAS coverage warnings: name the periods with the same rule as the default period after a settings change | MVP | todo | T-0481, T-0464 | UC-04, UC-11 | 0 |
| [T-0508](T-0508.md) | Invoice PDF review: an ignored PDF issue must not leave the review stuck; bind the decision to the recipient shown | MVP | todo | T-0487 | UC-03, UC-11 | 0 |
| [T-0502](T-0502.md) | Worker clock tests: pass 20 to 44 h without ticking a polling worker; a timed-out test cannot break the next | MVP | verifying | T-0486 | UC-03, UC-08 | 0 |
| [T-0491](T-0491.md) | Earlier invoice PDF versions: a visible 'replaced' stamp inside the file, and a guided credit-and-reissue after a review finds a mismatch (T-0487 follow-up) | MVP | todo | T-0487 | UC-01, UC-02 | 0 |
| [T-0497](T-0497.md) | Customer statement and adjustment-note emails: built from the document's snapshot or as-at data, never live company details (T-0489 rule, DL-1733) | MVP | todo | T-0489 | UC-01, UC-04 | 0 |
| [T-0501](T-0501.md) | Wire the Stripe payment-link provider into the worker's invoice email (T-0489 security review I6) | MVP | verifying | T-0489 | UC-01, UC-04 | 0 |
| [T-0496](T-0496.md) | Stripe payout failure date in the bank's time zone for the late-match check and the 0112 guard | MVP | in_progress | T-0466 | UC-03, UC-08 | 0 |
| [T-0500](T-0500.md) | Bank account statement time zone: a setting on the bank account screen once a bank outside Sydney time can be added (T-0496 follow-up) | MVP | todo | T-0496 | UC-03, UC-08 | 0 |
| [T-0512](T-0512.md) | Postings that raise no ledger.entry.posted: bill approval, opening balances, the batch run; future write-off, prepayment and single-supply callers (T-0501 review M1 audit) | MVP | todo | T-0501 | UC-01, UC-05 | 0 |
| [T-0496](T-0496.md) | Stripe payout failure date in the bank's time zone for the late-match check and the 0112 guard | MVP | todo | T-0466 | UC-03, UC-08 | 0 |
| [T-0507](T-0507.md) | Settings change waiting for a BAS recording holds the session row when last_seen_at is due | MVP | todo | T-0482 | UC-11 | 0 |
| [T-0510](T-0510.md) | Cash-basis BAS: a reversed allocation of cash was counted as more cash moved (abs() of the base releases) | MVP | verifying | — | UC-04, UC-11 | 1 |
| [T-0511](T-0511.md) | Cash-basis BAS: reversing a GST-free receipt in a later month makes G3 negative and the whole BAS is refused | MVP | todo | T-0510 | UC-04, UC-11 | 0 |
