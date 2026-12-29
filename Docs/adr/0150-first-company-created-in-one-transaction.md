---
adr: 0150
title: "The Owner creates the first company in one transaction (chart, fiscal year, tax, profiles, number series); one company per tenant, backed by the database"
status: Accepted
date: 2026-12-27
author: claude
category: security
human_gate: yes (delegated, DL-0691): independent security review and accounting review before acceptance
supersedes: none
superseded_by: none
---

# ADR-0150: First company in one transaction

## Status

Accepted 2026-12-28: the security review passed with fixes, read by the lead (DL-1845), and
accounting re-review 3 passed (DL-1849); acceptance delegated to the building agent (DL-0691,
DL-0263). Proposed 2026-12-27 (T-0516). The coordinator accepted the plan (DL-1827). Research: RQ-0270.
Decisions: DL-1819 to DL-1822. Acceptance needs two things: an independent security review of the
new write path, permission and limit, and an accounting review of the series, the tax-settings
start, the chart and the wording.

## Context and problem statement

The self-hosted setup (ADR-0037) creates a tenant and an Owner but no company. No product code
creates one, so a fresh install cannot start (DL-1818, RQ-0270 G1). Everything a company needs to
post is also seeded only by test fixtures today:
- the chart and its system roles (G2);
- posting profiles (G4);
- the journal-entry and document number series (G5).

Multi-company is Phase 2 (design §8.1), so the first release has exactly one company per tenant.

## Decision

1. **Route.** `POST /companies` calls `createFirstCompany` in `@ledgerforce/setup`. It runs in the
   request's one transaction, as `lf_app`, under the tenant's RLS. It is not migrator work: each
   step goes through its module's public function.
   1. `app.company`: name, legal name, ABN (ABR checksum), base currency AUD.
   2. `generateFiscalYear` (ledger) for the fiscal year containing today, in the report time zone.
   3. `loadChartTemplate(auServicesSmb)` (gl): accounts and the 17 system roles.
   4. `seedTaxCodes` (tax), then `setTaxSettings`. It writes one row from the first BAS period
      start, with the chosen basis and frequency.
   5. `seedPostingProfiles` (products) from the same template.
   6. `ensureEntryNumberSeries` (ledger): one `je_<source type>` series for every key of
      `SOURCE_TYPES`. The list is read from the posting engine's own table, not copied by hand.
      Each prefix is derived from the source type, and a unit test proves the prefixes are
      distinct and valid. Then the document series the modules number with: invoice, credit note,
      receipt, refund, bill and payment batch. Their codes come from the modules' exported
      constants. Prefixes stay changeable until the first number is issued (`defineNumberSeries`,
      `PUT /setup/billing/series`).
   7. Wizard steps 1 to 3 are completed through `completeWizardStep`, so the validators decide.
      Step 1 seeds the reminder schedule as before.

   No ledger table is written.
2. **Existing companies get new series too.** The self-hosted setup re-runs on every start (compose
   `setup` service). After migrating, it calls `ensureEntryNumberSeries` for each company of the
   tenant, as lf_app under RLS. A source type added in a later release therefore gets its series in
   every existing company. Missing series are inserted; existing ones are not touched. The engine
   still refuses a missing series (SS-PLAT-64 stands).
3. **Who.**
   - New permission `settings.company.create`, held only by the Owner template.
   - Step-up MFA within 300 s.
4. **Idempotency.**
   - The Idempotency-Key is required. The replay record is `app.company_creation` (tenant, company,
     key, a hash of the answers, created_by).
   - The same key and the same answers give 200 with the same body.
   - The same key with other answers gives 422 `IDEMPOTENCY_KEY_REUSED`.
5. **One company per tenant.**
   - The request takes a per-tenant transaction advisory lock and refuses a second active company
     with 409 `COMPANY_LIMIT`.
   - Database backstop: a trigger on `app.company` (insert, or update of status or tenant) takes the
     same lock and counts the tenant's active companies.
   - The limit is read from `app.tenant_company_limit`. lf_app has SELECT only on it; with no row,
     the limit is 1.
   - It is not a column on `app.tenant`, because lf_app holds table-level UPDATE on `app.tenant` and
     could raise its own limit.
   - Phase 2, test fixtures and the T-0507 test raise the limit as the migrator or admin.
   - The count is only correct under READ COMMITTED, where each statement takes a new snapshot
     after the lock. Under REPEATABLE READ or SERIALIZABLE the snapshot is older than the lock, so
     both the route and the trigger refuse instead (`COMPANY_LIMIT_ISOLATION`, SQLSTATE 55000 in
     the trigger): the check fails closed (security review L-1).
   - The trigger fires on `UPDATE OF status` even when the value does not change. A row that was
     already active in the same tenant returns early, because it adds no company. A tenant that
     already held several active companies before the migration gets a limit row with that number
     (security review I-3).
   - A replay is bound to the tenant, the key and the answers, not to the user: another Owner of
     the tenant who sends the same key and answers gets the same 200. That Owner could create or
     see the company anyway (security review I-2, accepted).
6. **Audit.** The route writes one row in `audit.audit_log` with action `POST /companies`,
   entity_type `company`, the company's id, and the created company's view (ids, names, ABN, fiscal
   year, basis, frequency, first period, wizard steps) as `after`. A replay writes none. The audit
   row and the `app.company_creation` row are written in the same transaction.
7. **The first BAS period** (amended after accounting review 1, DL-1844).
   - The Owner chooses the first BAS period that will be complete in LedgerForce, meaning every sale
     and purchase from its first day is entered there. Two periods are offered: the period in
     progress and the next one. There is no default.
   - The screen says what to do otherwise: lodge the current period from the old system, and lodge
     any earlier period that is still due outside LedgerForce.
   - The first tax-settings row starts on the chosen period's first day, so BAS pages never name
     periods lodged elsewhere.
   - A row that starts later than today works until then:
     - wizard step 3 is complete;
     - the BAS screen says when preparing starts, and that sales and purchases dated before that
       day which were entered in LedgerForce go into the BAS lodged from the old system;
     - the Tax settings page shows the row ("Set from <day>: …") and fills its form from it
       (re-review 2 M3, DL-1849);
     - documents dated before it post as before.
   - A save in Tax settings dated before the first settings date moves the start of LedgerForce's
     BAS earlier and cannot be undone. The page says so and asks for a confirmation, and `PUT
     /setup/tax` refuses it unless `confirm_earlier_start` is that same date
     (`EARLIER_START_NEEDS_CONFIRMATION`, 422), so no caller slips past and a tick for one month
     never confirms another; the page clears the tick when the month changes and after a save
     (re-review 3 w1, DL-1849).
   - Such a save is refused when no financial year of the company covers that day
     (`EARLIER_START_NO_FINANCIAL_YEAR`, 422: "No financial year of this company covers <day>. Add
     the financial year in Company settings first, or choose a later month."), because nothing
     could be posted there (re-review 3 w2, DL-1849).
   - Every financial year the period touches is created, from the day before it starts (the opening
     balance date).
   - The BAS warning for a period that is not complete in LedgerForce is T-0528.
8. **Words.** The GST basis is required and has no default. Under DL-1809 it can be corrected until
   the first BAS, single-supply contract or GST adjustment is recorded, and not after; the screen
   says so in those words. Not registered for GST: refused, with the reason (T-0521). Manual
   customers, products and invoices are T-0522. Salesforce is T-0518 to T-0520.

## Consequences

- A fresh install reaches a working company through the product only (AC-4 end-to-end test).
- Two concurrent requests give one 201 and one 409, with one company.
- Phase 2 raises a limit row and needs no schema change.
- Every test fixture that makes more than one company in a tenant must raise the limit first. That
  is a test-support change only; no test is weakened.

## Alternatives considered

- **A column on `app.tenant`.** Rejected: lf_app can update `app.tenant`.
- **A partial unique index on `app.company (tenant_id)`.** Rejected: Phase 2 would have to drop it,
  and directive 6 forbids that.
- **Lazy creation of a missing entry series in the posting engine.** Rejected: it would weaken
  SS-PLAT-64, and a series would appear without anyone choosing it.
- **Seeding as the migrator in setup.** Rejected: the coordinator required lf_app under RLS, and the
  migrator should not write tenant data.
