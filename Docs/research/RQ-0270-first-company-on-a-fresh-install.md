---
id: RQ-0270
title: What does a fresh install lack, in order, before its owner can issue an invoice, take a payment, match the bank and prepare a BAS through the product only? How should the first company be created?
status: answered
opened: 2026-12-27
resolved: 2026-12-27
opened_by: claude
linked_tasks: [T-0516, T-0507, T-0508, T-0518, T-0519, T-0520, T-0521, T-0522]
linked_adrs: [ADR-0150]
superseded_by:
---

# RQ-0270: First company on a fresh install

The coordinator accepted the plan with six changes (DL-1827). See Addendum 1, which replaces the
plan's details where they differ; ADR-0150 records the result.

## Question

T-0516 (DL-1818, release condition). The self-hosted setup (`apps/worker/src/setup/setup.ts`,
T-0094, design §6.3) migrates the database, creates the tenant and invites the Owner, but no
product code creates a company. Every module is per company, so a new customer cannot start.

- **Q1.** On an empty migrated database, after the real setup, walking the API as the Owner with no
  direct insert: what is missing, in order, until an invoice, a payment, a bank match and a BAS are
  done? For each gap, name the file or route.
- **Q2.** Which gaps block a first customer, and which are by design? LedgerForce is for
  businesses on Salesforce, so customers, products and invoices may be meant to come only from
  there.
- **Q3.** How do similar systems start a company?
- **Q4.** Plan: one transaction that creates a company with everything it needs. That covers the
  module, permission, step-up, idempotency, audit, one company per tenant (also when two requests
  race), the questions and their wording (one GST basis, DL-1809), what the wizard still asks, what
  pages show before a company exists, and T-0507 AC-3.
- **Q5.** How the AC-4 end-to-end test runs without a direct insert, how long it takes, and how the
  work splits into parts that merge separately.

## Why it matters

Without a company, nothing in the product can be used. DL-1818 makes it a release condition, and
T-0508 waits on it.

## Method

1. Builder C's probe, an api-db test run once from a scratch file and not committed. It ran the real `runSetup` with a fake IdP admin against `createTestDatabase({ migrate:
   false })`, then made HTTP calls as the Owner. Where no route existed, the probe used a labelled
   stand-in to reach the next gap. Gaps 1–4 below are taken from its output and re-checked here
   against the code.
2. Gaps 5–10, and the receipt, bank and BAS steps, were checked by reading the controllers, the
   module functions, the worker entry point (`apps/worker/src/main.ts`, `consumers.ts`) and the
   database functions. They have not been run end to end yet; AC-4's test does that (Q5).
3. Design §4.1, §4.3, §5, §6.3 and UC-01, and cards T-0064/66/67/70, T-0080, T-0123, T-0176,
   T-0185 to T-0188, T-0507, DL-1809 and DL-1818.

## Findings

### F1 — The path, in order (Q1)

| # | Step | What happens | File / route | Probe |
|---|---|---|---|---|
| 1 | Setup | Tenant 1, app_user 1 (Owner, invited), company 0. Provisioned in 734 ms. | `apps/worker/src/setup/setup.ts` | run |
| — | Owner signs in | `/auth/me` 200; access shows roles [owner] | `apps/api/src/auth/*` | run (session stand-in for the OIDC callback) |
| **G1** | **No company** | `GET /companies` returns `[]`. No route, module function or screen creates one. `app.company` is written only by fixtures. | `apps/api/src/companies/*.controller.ts` (read-only list) | run |
| 2 | Company details, fiscal year | Work once a company exists: `PUT /setup/company` 200, `POST /setup/company/fiscal-years` 201, step 1 complete 201 | `apps/api/src/settings/company-settings.controller.ts` | run (bare company stand-in) |
| **G2** | **No chart of accounts** | `/accounts` lists 0. `loadChartTemplate` (`packages/modules/gl/src/chart.ts`) is called only by fixtures, and no route loads a template. Step 2 complete returns 422 STEP_INVALID, and later steps stay locked. | `packages/modules/gl/src/chart.ts`; `/accounts` has GET plus role re-binds only | run |
| 3 | Tax codes and settings | `POST /setup/tax/codes/standard` 201 (10 codes), `PUT /setup/tax` 200; step 3 complete 409 STEP_LOCKED, because of G2 | `apps/api/src/settings/tax-settings.controller.ts` | run |
| **G3** | **No bank GL account** | `/setup/bank-accounts` offers `gl_accounts: []`, so no bank account can be added | `apps/api/src/setup/bank-accounts-settings.controller.ts` | run |
| **G4** | **No posting profiles** | `seedPostingProfiles` (`packages/modules/products/src/profiles.ts:202`) has no route. `/posting-profiles` reads the matrix and overrides (T-0187), but cannot create the profiles themselves. | `apps/api/src/…/posting-profiles*.controller.ts` | read |
| **G5** | **No journal-entry number series** | Every posting takes `je_<sourceType>` from `app.next_document_number`, which raises `no_data_found` when the series is missing (`packages/db/migrations/0010_ledger_number_series.sql`; `packages/ledger/src/posting-engine.ts:575`). `PUT /setup/billing/series` accepts only the invoice and credit-note document series (`billing-settings.controller.ts:333`). Nothing creates the `je_*` series, `ar_receipt_document` or `ar_refund_document`; only `packages/modules/ar/src/testing/batch-fixture.ts` does. **Found here, not in C's list.** Even with an invoice, approving it would fail, and so would a receipt or any journal. | `packages/ledger/src/numbering.ts`, `billing-settings.controller.ts` | read |
| **G6** | **Salesforce cannot be connected** | `createJwtConnection` exists (`packages/connectors/salesforce/src/connection-store.ts:75`), but no controller or screen calls it. Step 5 stays incomplete and steps 6–10 stay locked. | — | read |
| **G7** | **Nothing from Salesforce flows in** | Larger than G6. The worker wires only write-back (`apps/worker/src/main.ts:160-172`, T-0067). The CDC subscriber (T-0064), polling (T-0066, card note: "Worker wiring … waits for a Salesforce connection runtime in apps/worker"), nightly reconciliation (T-0070) and the closed-won billing source (`packages/connectors/salesforce/src/billing/source.ts`, `evaluateBillingSource`) are not called anywhere in `apps/`. So even with a connection, no Account, Product or Opportunity arrives, and no draft invoice is made. No card owns this runtime. | `apps/worker/src/main.ts`, `consumers.ts` | read |
| **G8** | **No manual customer, product or billing line** | `createParty` (`packages/modules/parties/src/parties.ts:81`), `createProduct` (`products/src/profiles.ts:335`) and `addBillingLine` (`ar/src/batch.ts:99`) have no route. `/ar/invoices` can only read, approve and render; it cannot create a draft. Batch preview (`/ar/batches/preview`) bills only existing billing lines. | `apps/api/src/ar/*.controller.ts` | read |
| 9 | Remittance account (step 8) | C reported that it needs two people. That is **not a gap**. The rule `SOD_REMITTANCE_SELF_APPROVAL` has `smallTeamException: true` (`packages/shared/src/sod/rules.ts:253`). With small-team mode on (`POST /sod/settings`), no other eligible user, and a `sod_exception` reason on the approve call, the Owner alone approves, and the approval is recorded and notified (T-0180, T-0191, SS-UC01-19). The e2e must prove this path. | `apps/api/src/setup/remittance-account.controller.ts`; `packages/shared/src/sod/evaluate.ts:100` | read |
| 10 | Approve invoice | `POST /ar/invoices/:id/approve` exists (T-0132). Its SoD rule `SOD_INVOICE_SELF_APPROVAL` uses the invoice's creator. A Salesforce-drafted invoice has the integration user as its creator, so the Owner may approve. Blocked by G5 until the series exist. | `apps/api/src/ar/invoices.controller.ts:596` | read |
| 11 | Receipt | `POST /ar/receipts` records, posts and allocates. It needs `ar_receipt_document` and `je_*` (G5) and a bank GL account (G2/G3). No other gap found. | `apps/api/src/ar/receipts.controller.ts:85` | read |
| 12 | Bank match | `POST /bank-rec/accounts/:id/statements` (file upload) and `…/matching-runs` exist. They need a bank account (G3). No other gap found. | `apps/api/src/bank/bank-rec.controller.ts:319,365` | read |
| 13 | BAS | `GET /tax/bas/default-period` 200 on the bare company, `POST /tax/bas/lodgements` and the confirmation exist. They need tax settings (step 3) and posted documents. No other gap found. | `apps/api/src/tax/bas.controller.ts` | partly run |

Invoicing does not wait for the wizard to finish (no AR or bank module reads the wizard state), so a
locked wizard step blocks nothing by itself. What blocks is missing data: G1, G2, G4, G5, and a
customer plus an invoice (G6–G8).

### F2 — By design, or blocking (Q2)

The design intends Salesforce to be the normal way in, but not the only way.

- **The design's normal path is Salesforce.** §4.1 step 6 imports Accounts, Contacts and Products
  from Salesforce. §5.3 brings changes in over CDC or polling. UC-01's precondition is "Salesforce
  org connected … and Opportunity chosen as invoice trigger". §4.2 maps Party to Account, and party
  bank details are "never from Salesforce".
- **But manual creation is in the design too.** §4.3 lists "manual" as a trigger for standard
  invoices, deposits, credit notes and pro-formas. Batch billing is "scheduled or manual".
  §8.1 (module catalog) makes the Salesforce connector one module among many, not a gate on the ledger.
- So a manual customer form or invoice form (G8) is **not** what the release needs, and it is not
  what this task should build. The first customer's way in is Salesforce, which means **G6 and G7
  block**: the connector is built and tested, but nothing in the product connects it or runs it.

| Gap | Blocks a first customer? | Why |
|---|---|---|
| G1 company | **Yes** | Nothing works without it |
| G2 chart | **Yes** | No accounts means no bank account, no posting and step 2 never completes |
| G3 bank GL | Follows from G2 | Fixed by loading the chart |
| G4 posting profiles | **Yes** | An invoice line cannot resolve an account without party and product profiles; profiles from the template are what §4.4 calls "pre-mapped" |
| G5 entry series | **Yes** | No entry can post at all; no customer can work around it |
| G6 connect Salesforce | **Yes** (Salesforce is the way in) | Step 5 and every customer, product and invoice depend on it |
| G7 inbound runtime | **Yes** | A connection alone moves no data; this is the larger part |
| G8 manual party, product, invoice | **No, by design for the first release** | §4.3 "manual" exists, but the Salesforce path covers the first customer. Follow-up card (Phase 1), not part of T-0516 |
| 9 remittance with one person | No (already works) | Small-team exception; prove it in the e2e |

Also out of scope here, and recorded in a follow-up card: a business **not registered for GST**.
`tax_settings.gst_basis` is NOT NULL and the step 3 validator needs a basis, so there is no
"not registered" option. MVP is for GST-registered businesses (design §4.1 step 3 assumes a basis).

### F3 — How other systems start a company (Q3)

| System | How a company starts | What is asked | What is seeded |
|---|---|---|---|
| Xero | "Add an organisation" in My Xero; the set-up guide runs as part of creating it | Name, country, financial year end (AU default 30 June; can change only before transactions), GST registration, accounting basis (cash or accruals), BAS period | Default chart, tax rates for the country |
| Odoo | Company and country at database creation; the fiscal localisation package for the country installs automatically | Country (chooses the package); package can change only until the first entry is posted | `l10n_au` chart of accounts, taxes and reports |
| ERPNext | The setup wizard runs once and creates the first Company | Company name, abbreviation, country and currency, fiscal year start, chart template | Company record, chart from template; fiscal year as its own record |

What they share, and what LedgerForce should copy:

1. A single step creates the company together with the chart, taxes and fiscal year. None of them
   leaves an empty shell that the user has to fill account by account.
2. A small number of questions, with country defaults: financial year end, GST basis and BAS
   period. Choices that cannot change later are asked once and said plainly. Xero and Odoo both lock
   them after the first transaction, which matches DL-1809's one basis.
3. Everything else (bank, branding, integrations) comes later in the guide.

## Conclusion / plan (Q4, Q5) — for the coordinator's decision

### P-A. Creating the company (ADR-0150, category security + data model)

**Route and module.**
- `POST /companies` in `apps/api/src/companies/`.
- The work lives in a new `createFirstCompany(trx, input, actor)` in `packages/modules/setup`
  (it already owns the wizard). It calls each owning module's public function, in one
  transaction:
  1. Insert `app.company`: name, legal name, ABN (checksum checked as in step 1), base currency
     AUD, `tax_rounding` default.
  2. `generateFiscalYear` (ledger) for the year that contains today, from the start month given.
  3. `loadChartTemplate(trx, companyId, auServicesSmb)` (gl): accounts plus the 17 system roles.
  4. `seedTaxCodes` (tax) and the first `tax_settings` row: basis and frequency, `effective_from` =
     the first day of the fiscal year (DL-1809: this is the company's one basis).
  5. `seedPostingProfiles` (products) from the same template.
  6. `defineNumberSeries` (ledger) for every `je_<sourceType>` in `SOURCE_TYPES` and the document
     series `ar_invoice_document`, `ar_credit_note_document`, `ar_receipt_document` and
     `ar_refund_document`, with the default prefixes. This fixes G5. Prefixes stay editable until
     the first number is issued (`numbering.ts:153`).
  7. Wizard: steps 1–3 are satisfied by the data above. The route marks them complete through
     the wizard's own `completeStep`, so the validators decide and nothing is forced.
- No ledger table is written (no entry is posted). Directive "ledger writes only through the
  posting engine" holds.

**Who.**
- A new permission `settings.company.create`, held only by the Owner template. It is a write.
  Finance Admin manages configuration but does not create legal entities, matching §6.4: Owner
  is "everything".
- Step-up MFA within 300 s, as for the remittance account. Creating a legal entity is
  high-impact, and the Owner has just signed in with MFA, so it costs nothing on the first run.

**Idempotency.** An Idempotency-Key is required. The created company is the replay record:
- a repeat with the same key by the same user returns 200 with the same body;
- the same key with a different body is refused with 422 `idempotency_key_reused`.

**One company per tenant (AC-2), also under a race.**
- In the transaction: `pg_advisory_xact_lock(hashtextextended('company.create:' || tenant_id, 0))`,
  then count the active companies. If there is one, refuse with 409 `COMPANY_LIMIT` and the words
  "This LedgerForce has its company. More than one company comes in a later release."
- A database backstop, so no other path can break it: a migration (forward-only, additive) with a
  constraint trigger on `app.company` that refuses a second active row per tenant. It reads the
  limit from `app.tenant` (new column `max_companies smallint NOT NULL DEFAULT 1`, migrator-only
  grant). Phase 2 raises the value; nothing is dropped.
- Test: two concurrent requests with different keys. Exactly one 201, one 409, one company row.

**Audit.** One `company.created` audit event with the answers (no secrets in them). The seeded
rows are covered by that event, as they are for `loadChartTemplate` callers today. The wizard
step completions are audited by the wizard as before.

**What the Owner is asked, and the words** (one screen, "Set up your company"):

| Field | Words on the screen | Default | Can change later? |
|---|---|---|---|
| Legal name | "Legal name (as on the ABN register)" | — | Yes (step 1) |
| Trading name | "Name customers see" | legal name | Yes |
| ABN | "ABN" (checked as typed) | — | Yes |
| Financial year | "Your financial year starts on" (1 July, or another 1st of a month) | 1 July | No once anything is posted; said under the field |
| GST basis | "How do you report GST? Accrual: GST is due when you issue an invoice. Cash: GST is due when you are paid. Use the basis registered with the ATO. You cannot change it in LedgerForce later." | none (must choose) | No (DL-1809); the words say so |
| BAS period | "How often do you lodge a BAS?" monthly / quarterly / annually | quarterly | Yes (a new settings row, same basis) |
| Currency | shown, not asked: "Amounts are in Australian dollars (AUD)." | AUD | No |
| Chart | shown, not asked: "We start you with the Australian services chart of accounts. You can add and rename accounts later." | au-services-smb | Accounts yes |

A business not registered for GST cannot continue. The screen says so ("LedgerForce currently
needs a GST-registered business") and points to the follow-up card's release notes. It is not
silently allowed.

**What the wizard still asks afterwards.** Steps 1–3 are shown complete. Step 4 is bank accounts.
Step 5 is "Connect Salesforce" (needs P-C). Steps 6–10 follow as today.

**Before a company exists (AC-3).**
- `GET /companies` stays `[]`, and the access endpoint tells the web app there is no company.
- The app opens on "Set up your company" for a user with `settings.company.create`. Every other
  user sees "Your owner has not set up the company yet" and nothing else.
- Every page that calls `useCompany()` (`apps/web/src/sales/InvoicesPage.tsx:28` and its
  copies) renders that state instead of calling routes with an empty `company_id`. A Playwright
  test opens each top-level route on a tenant with no company and asserts no error state.

**T-0507 AC-3 (a company created while a time zone change waits).** The pending change waits
for a BAS recording fence that is per company (`loadChartTemplate` takes the same fence, T-0482).
A new company has no recorded BAS and no recording in progress, so the change does not concern
it. Proposal: show this is harmless with an api-db test. Hold a time zone change waiting on
company A's fence, create company B (in a test tenant with `max_companies` 2, set by the migrator
role), and assert three things: creating B does not wait; B's BAS default period uses the time
zone in force after the change commits; A is unaffected. If the test shows a wait or a wrong
period, fence it instead. T-0507 keeps its AC-1/AC-2.

### P-B. Number series and posting profiles

P-B is folded into P-A (steps 5–6 above). It is listed separately only because G4 and G5 also
affect any company created before this change (none exist in production, and fixtures already
seed them).

### P-C. Connecting Salesforce and running the inbound path (G6, G7)

This is the largest part and it is not company creation. Proposal: give it its own release-condition
cards, as AC-4 allows ("each gap is fixed here or gets its own release-condition card").

- **C1.** `POST /setup/salesforce/connection` (JWT bearer, self-host, §5.2). The Owner or Finance
  Admin uploads the consumer key, username, login URL, certificate and private key. Requirements:
  step-up; the key is sealed by `createJwtConnection`; the route checks with one token exchange;
  it is audited without secrets. A test-connection GET and a disconnect are included. Also
  `PUT /setup/salesforce/billing` (`setSalesforceBillingSettings`: trigger object and won stages)
  completes step 5. Security review needed (private key upload).
- **C2.** A worker runtime that, per active connection, runs the existing CDC subscriber (or
  polling, chosen per object), the initial import that step 6 needs, nightly reconciliation and the
  closed-won billing source. It uses the existing modules only, plus pg-boss schedules.
- **C3.** Screens for C1 (wizard step 5) and the import progress for step 6.

### Q5. The AC-4 end-to-end test

- **Where.** `apps/api/src/e2e/first-company.e2e.db.test.ts`, project `api-db`, run in CI with the
  other db tests.
- **No direct insert.** The test uses:
  1. `createTestDatabase({ migrate: false })`;
  2. `runSetup` (the real one, with the FakeIdp admin as in `setup.db.test.ts`);
  3. the real API (`createApi`) as the Owner;
  4. the real worker handlers.

  Salesforce is the existing fake servers in `packages/connectors/salesforce/src/testing`
  (`fake-token-endpoint`, `fake-salesforce-query`, `fake-pubsub-server`, `fake-salesforce-rest`),
  reached through the same injected transport seams the connector tests use. They are external
  systems, not inserts. The only stand-in is the OIDC sign-in, which uses `sessions.create`,
  as every api-db test does; the OIDC callback has its own test. Admin SQL is used only to read
  and assert.
- **Steps.**
  1. Setup.
  2. `POST /companies`.
  3. Bank account.
  4. Connect the fake org; one Account, Contact (Billing To) and Product arrive through the initial
     import.
  5. Small-team mode, and the remittance account with a self-approval exception.
  6. Billing settings.
  7. A closed-won Opportunity drafts an invoice.
  8. The Owner approves it (GP-001).
  9. Receipt (GP-003).
  10. Upload a statement with that payment; the matching run auto-matches it.
  11. BAS preparation for the period, then recording.
  12. Asserts: the trial balance is zero, and the BAS G1 and 1A figures equal the invoice.
- **Time.** Setup 0.7 s, and createTestDatabase with migrations a few seconds. About 40 API calls
  plus one worker cycle should come to **about 15–30 s**, within the 300 s test timeout. The C1/C2
  parts are needed before steps 4 and 7 can run.
- **Until C1/C2 land**, the e2e is committed RED (step 2 of the card) and stays red at step 4 with
  "no route connects Salesforce". It is **not** skipped. Parts A/B make steps 1–3 green first. The
  coordinator decides whether T-0516 waits for C or closes with C as its own release-condition
  card. My recommendation: close T-0516 once steps 1–3 and the rest of the chain run, with
  Salesforce as cards C1–C3 holding the release condition, and the e2e test moved to the last of
  them.

### Parts that merge separately, in order, with sizes

| # | Part | Contents | Size (changed lines, est.) | Depends on |
|---|---|---|---|---|
| 1 | RQ-0270 + ADR-0150 | This record, the ADR (company creation, permission, limit, wording), DL-1819 | docs, ~300 | — |
| 2 | Company limit migration | `app.tenant.max_companies`, constraint trigger, RLS unchanged, db tests (race, second row refused, migrator raises the limit) | ~150 | 1 |
| 3 | `createFirstCompany` + `POST /companies` | Module function (steps 1–7 above), permission `settings.company.create` in the Owner template, step-up, idempotency, audit, api-db tests incl. the concurrent pair, cross-tenant, no permission → 403, ABN invalid → 422, not registered → 422 | ~400 | 2 |
| 4 | Web: "Set up your company" + empty states | The form with the words above, the no-company state for every page, Playwright on each top-level route, evidence screenshots | ~350 | 3 |
| 5 | T-0507 AC-3 test | The harmless-or-fence test above | ~80 | 3 |
| 6 | e2e RED → partly green | `first-company.e2e.db.test.ts` green to the Salesforce step, red there with the reason | ~250 | 3 |
| 7 | C1 Salesforce connection API | Own card, security review | ~400 | 1 |
| 8 | C2 inbound runtime in the worker | Own card | ~400–600 (may split: import + CDC/polling; closed-won source) | 7 |
| 9 | C3 step 5/6 screens | Own card | ~300 | 7, 8 |
| 10 | e2e fully green | The remaining steps of AC-4 | ~100 | 6, 8 |
| — | Follow-ups (not release) | G8 manual party/product/invoice (design §4.3 "manual"), not-GST-registered businesses, multi-company (Phase 2) | — | — |

IDs used:
- DL-1819: plan and scope split.
- DL-1820: company creation design.
- DL-1821: one company per tenant and its backstop.
- DL-1822: e2e approach.
- SS-PLAT-574: owner creates the first company.
- SS-PLAT-575: second company refused, also under a race.
- SS-PLAT-576: no-company pages.
- SS-PLAT-577: fresh install to BAS through the product.
- ADR-0150.

## Sources consulted

- Repository (2026-12-27, branch `feat/T-0516-first-company` at aa45fc8f):
  - `apps/worker/src/setup/setup.ts`, `apps/worker/src/main.ts`, `apps/worker/src/consumers.ts`;
  - `packages/modules/setup/src/wizard.ts` and `wizard-validators.ts`;
  - `packages/modules/gl/src/chart.ts` and `templates.ts`;
  - `packages/modules/products/src/profiles.ts`, `packages/modules/parties/src/parties.ts`;
  - `packages/modules/ar/src/batch.ts` and `testing/batch-fixture.ts`;
  - `packages/ledger/src/numbering.ts` and `posting-engine.ts`;
  - `packages/db/migrations/0010_ledger_number_series.sql`;
  - `packages/connectors/salesforce/src/connection-store.ts`, `billing/source.ts` and `testing/*`;
  - `packages/shared/src/sod/rules.ts`, `evaluate.ts` and `rbac/catalogue.ts`;
  - `apps/api/src/{companies,settings,setup,ar,bank,tax,sod}/*.controller.ts`;
  - `apps/web/src/sales/InvoicesPage.tsx`.
- Builder C's probe output (scratchpad, 2026-12-27), gaps 1–4 as run.
- Design `Docs/solution-design/solution-design.md` §4.1, §4.2, §4.3, §4.4, §5.1–5.5, §6.3, §6.4,
  §8.1 module catalog, §11.2. `Docs/specs/UC-01.md` preconditions.
- Cards T-0064, T-0066, T-0067, T-0070, T-0080, T-0123, T-0176, T-0185–T-0188, T-0507, T-0516;
  DL-1809 (branch `feat/T-0499-basis-change-refusal`), DL-1818.
- Xero, from third-party set-up guides; Xero Central was not reached:
  [Trinity Group Xero set-up checklist](https://trinitygroup.com.au/checklists/xero-setup-checklist/),
  [Packt: Setting up your organisation's financial settings in Xero](https://subscription.packtpub.com/book/business-and-other/9781801812207/4),
  [Xero getting started guide (scribd copy)](https://www.scribd.com/doc/314955489/Xero-Getting-Started-Guide).
- Odoo:
  [Australia fiscal localisation (19.0)](https://www.odoo.com/documentation/19.0/applications/finance/fiscal_localizations/australia.html),
  [Fiscal localisations](https://www.odoo.com/documentation/saas-16.3/applications/finance/fiscal_localizations.html).
- ERPNext:
  [Company setup (v12)](https://docs.frappe.io/erpnext/v12/user/manual/en/setting-up/company-setup),
  [Fiscal year](https://docs.frappe.io/erpnext/fiscal-year),
  [Accounting setup checklist](https://docs.frappe.io/erpnext/accounting-setup-checklist).

## Confidence

- **High** for G1–G5. G1–G3 were run, and G4 and G5 come from code paths with one caller each,
  which were read.
- **High** for G6–G8. They were checked by searching every caller in `apps/`.
- **Medium** for "receipts, bank match and BAS have no further gap". This was read, not run. AC-4's
  test will confirm it or add gaps.
- **Medium** for the comparison. Xero comes from secondary sources; Odoo and ERPNext come from
  their own documentation.

## Addendum 1 (2026-12-27): plan as accepted (DL-1827, DL-1819 to DL-1822)

### Changes the coordinator made

1. **Merged green, not red.** T-0516's end-to-end test is green when it merges. It covers:
   - setup;
   - company;
   - bank account;
   - billing settings;
   - a manual journal posted and approved through the API;
   - a statement line matched to it;
   - a nil BAS prepared and recorded;
   - a zero trial balance.

   T-0518 to T-0520 extend it.
2. **The GST basis wording follows DL-1809.** The basis can be corrected until the first BAS,
   single-supply contract or GST adjustment is recorded, and not after that.
3. **One more question: the first BAS period LedgerForce prepares.** The default is the current
   one. The first tax-settings row starts on its first day.
4. **Entry series come from `SOURCE_TYPES`.** A test fails when a source type has no series, and this
   also covers a company that already exists.
5. **The Owner can still choose the invoice series afterwards** (prefix and digits, as billing
   settings allow now).
6. **Seeds run as lf_app under RLS.**

### Finding 4: readers of tax settings for a date before the first row

The first row now starts at the first BAS period, which can be later than earlier documents,
opening balances and the fiscal year start. Every reader of `app.tax_settings`
(`grep app.tax_settings`, `taxSettingsOf`) was checked for a date before the first row.

| Reader | Before the first row | Verdict |
|---|---|---|
| `prepareBas` / `basisForPeriod` (`packages/modules/tax/src/bas-preparation.ts:63`) | 422 `NO_TAX_SETTINGS` "no GST basis is in force … on <from>" | Clear refusal. A period lodged elsewhere cannot be prepared. |
| `defaultBasPeriod` (`bas-default-period.ts`) | Starts from the first row (`settingsStartOn`); never names an earlier period | Right answer. This is the reason for the change (T-0503 review m3). |
| Waiting decreases and the earlier-period warnings (`ar/src/single-supply-bas.ts:936, 2041`) | Read only from rows and lodgements. Single-supply contracts cannot exist before the first row (next line). | Right answer. |
| Single-supply contract creation (`single-supply.ts:301`) | `INVALID_SINGLE_SUPPLY` "no GST basis is in force on <date>" | Clear refusal. |
| Single-supply receipt, final invoice, variation, cancel, reversal (`single-supply*.ts`) | `BASIS_CHANGED` with "the basis in force on <date> is null". A refusal, but badly worded. Reaching it needs an event dated before the first period on a contract made after it. | Refusal, safe. The wording is a Low follow-up (T-0516 report). |
| Credit-note presentation (`credit-note-bas.ts:89`) | No setting, so `net` (no GST-ADJ coding) | Right answer. A credit note dated before LedgerForce's first BAS belongs to a BAS lodged elsewhere; one dated later is coded by the row in force on its date. |
| Invoices, receipts, journals, bank | Do not read tax settings. GST is coded per line by tax code, and the BAS reads the period. | Right answer. Cash basis: a receipt in the first period for an earlier invoice counts in that period, which is correct for cash. Accrual: earlier invoices fall in periods lodged elsewhere. |
| Opening balances (`setup/src/opening-balances.ts`) | Do not read tax settings. The journal has no tax codes. Open items carry `gst_amount`. | Right answer. |
| Salesforce inbound and other imports | Not wired (G7). When they are, documents dated before the first row behave like invoices above. | Nothing to do now; noted for T-0519. |
| Wizard step 3 validator (`wizard-validators.ts:94`) | Reads the row in force today. The first period starts no later than today, so a row is always in force. | Right answer. |
| Release check T-0510 (`release-check-t0510.ts`) | Counts rows per company | Unaffected. |

**Conclusion:** starting the first row at the first BAS period is safe. No reader gives a wrong
answer, and each refusal names the date.

> **Correction (2026-12-28, T-0516 accounting review 1, DL-1844).** The conclusion above is wrong
> in one respect. No reader gives a wrong answer *for the dates it reads*, but the BAS of the first
> period is understated without any warning when that period is not complete in LedgerForce from its
> first day. Opening balances carry no tax codes, so sales and purchases made in the old system
> earlier in the period never reach the BAS (the reviewer's M1: 1A 100.00 where 500.00 was owed).
> The fixes:
> - the owner now chooses a period that will be complete (Finding 5 as corrected);
> - the BAS warning when the opening balance date falls inside the period is card T-0528 (a release
>   condition).
>
> Two rows of the table change with it:
> - the wizard step 3 validator now also accepts a first row that starts later than today;
> - `defaultBasPeriod` then names no period, and the screen says when preparing starts
>   (`settingsFirstFrom`).

> **Correction 2 (2026-12-28, T-0516 accounting re-review 2 M3, DL-1849).** The Tax settings page
> was missing from the table above. `GET /setup/tax` returned only the row in force today, so for a
> company whose first period is the next one the page said "Not set yet." with an empty form, and
> saving it from an earlier month moved the start of the BAS back without any warning (M1 again).
> Sweep of every reader of tax settings, asking whether it reads only the row in force *today*:
>
> | Reader | Reads | Answer for a row that starts later |
> |---|---|---|
> | `GET /setup/tax` and the Tax settings page | today | **Fixed (M3):** also `starts_later` and `first_from`; the page shows "Set from <day>: …", fills the form from that row, and a save before the first settings date must be confirmed (page and API, `EARLIER_START_NEEDS_CONFIRMATION`) |
> | `PUT /setup/tax` | the save's own month and the whole history | Right; the confirmation above added |
> | Wizard step 3 (`wizard-validators.ts`) | today, then any later row | Right (DL-1844 item 2) |
> | `defaultBasPeriod` (`bas-default-period.ts`) | today, then the first later row | Right (DL-1844 item 2) |
> | `prepareBas` / `basisForPeriod` (`bas-preparation.ts`) | the period's first day | Right: refused `NO_TAX_SETTINGS`, the screen names both causes |
> | Credit-note coding (`credit-note-bas.ts`) | the event date | Right: net when none is in force |
> | Single-supply contract and events (`ar/src/single-supply*.ts`) | the event date | Right: refused, "no GST basis is in force on <date>" |
> | Waiting decreases, earlier-period warnings (`single-supply-bas.ts`) | the whole history | Right |
> | `setTaxSettings` refusals (`tax-settings.ts`) | the whole history | Right |
> | Release check T-0510 (`release-check-t0510.ts`) | the allocation date | Right |
> | First-company creation (`first-company.ts`) | its own new row | Right |
> | Web: BAS screen | `default-period` (above) | Right |
> | Database functions of migration 0122 (T-0499: the one-basis check, `tax_basis_changed_on`, the basis stored with a recorded BAS) | the whole history, or the period's first day | Right (re-review 3) |
>
> No other web page reads tax settings. Only the first row was a "today" reader with a wrong answer.

### Finding 5: bounds of the first BAS period

- Allowed: any BAS period of the chosen frequency (calendar quarters; annual means July to June, as
  in `basPeriodContaining`) that starts no later than the period containing today (report time zone)
  and ends on or after the start of the current fiscal year.
- The default is the period containing today.
- A later period is refused: no period ahead is promised.
- An earlier fiscal year is refused: the opening balances step covers history.

> **Correction (2026-12-28, T-0516 accounting review 1 M1 and M2, DL-1844): superseded.**
> - Only two periods are offered: the period in progress and the next one. Neither is the default:
>   the owner chooses the first period that will be complete in LedgerForce.
> - Earlier periods are no longer offered. They can be added later through Tax settings, once they
>   are complete in LedgerForce.
> - "A later period is refused" no longer holds for the next period. Its settings row starts later
>   than today, and every reader handles that (DL-1844 item 2).
> - "Ends on or after the start of the current fiscal year" was not enough. A first period could
>   start before the only year created, so it could not be posted into (M2). Every year the period
>   touches is now created, from the day before it starts.
> - Re-review 2 (DL-1849): the earlier start through Tax settings is now confirmed on the page and
>   by the API ("This makes LedgerForce prepare your BAS from <day> … It cannot be undone").
