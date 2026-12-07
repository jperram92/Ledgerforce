---
adr: 0131
title: "PUT/GET /setup/tax carry credit_note_bas; the API refuses ato_adjustment on cash and changes inside a BAS period (422)"
status: Proposed
date: 2026-12-07
author: claude
category: architecture
human_gate: no
supersedes: none
superseded_by: none
---

# ADR-0131: `credit_note_bas` on the tax settings routes

## Status
Proposed. It becomes Accepted on green CI plus cross-review by codex. Category architecture
(public API change, design §10.6). It amends ADR-0081 items 4 and 5 as that ADR asks ("by a new
ADR … or by an amendment section, never by editing the decided routes"); ADR-0081's text is not
edited. The accounting meaning of the setting is ADR-0124 (Accepted); the two interface rules are
DL-1226 (accepted). No permission, table, migration or dependency is added. Research: RQ-0223.
Decisions DL-1365…DL-1368.

## Context and problem statement
ADR-0124 added `app.tax_settings.credit_note_bas` (`net` default, `ato_adjustment`) and the tax
module reads and writes it, but `GET/PUT /setup/tax` neither show nor accept it (T-0298), so a
company cannot choose the strict presentation. The T-0283 accounting review (DL-1226) asked the
interface to offer `ato_adjustment` only on the accruals basis and to accept a change only from
the start of a BAS period. No OpenAPI file exists (ADR-0075), so the contract is recorded here.

## Decision drivers
- Thin controller over module functions; the rule text lives once, in the tax module.
- Backwards compatible for clients that do not send the field.
- One BAS never mixes both presentations; no silently ignored `ato_adjustment` row.
- Approved-golden tests store cash + `ato_adjustment` rows through `setTaxSettings` on purpose.

## Considered options
1. **Optional request field; rules in a tax-module check the API calls; 422 for rule refusals** — chosen.
2. Enforce the rules inside `setTaxSettings` (rejected: breaks the Approved-golden tests that
   prove the cash branch, RQ-0223 Finding 1, and the coding rule already makes such rows harmless).
3. Warn and save (rejected by DL-1226: silent mixing is hard to audit).
4. A separate route `PUT /setup/tax/credit-note-bas` (rejected: the setting is effective-dated
   with the basis and frequency in the same row; two routes would race on one row).

## Decision
1. **GET `/setup/tax`** — `settings` is
   `{effective_from, gst_basis, bas_frequency, credit_note_bas} | null`.
2. **PUT `/setup/tax`** `{company_id, effective_from, gst_basis, bas_frequency, credit_note_bas?}`:
   - `credit_note_bas` absent → the value in force on `effective_from` is kept (`net` when none,
     ADR-0124 R1). Present and not `net`/`ato_adjustment` (any type, including null) → 400
     `INVALID_TAX_SETTINGS`.
   - The same effective_from, basis, frequency and resolved `credit_note_bas` as the stored row →
     200 `changed:false`, nothing written, no audit.
   - Before saving, `creditNoteBasRefusal` (tax module) answers **422**
     `CREDIT_NOTE_BAS_NEEDS_ACCRUALS` when the resolved value is `ato_adjustment` and the basis is
     cash, and **422** `CREDIT_NOTE_BAS_NOT_PERIOD_START` when the row changes the value in force
     the day before (`net` before any row) but `effective_from` is not the start of a BAS period
     of the row's frequency (monthly: any 1st; quarterly: 1 Jan/Apr/Jul/Oct; annual: 1 July), or
     when the save would make the next later row such a change. The message names the dates.
   - The response and the audit `before`/`after` use the view of item 1.
3. Unchanged from ADR-0081: permissions (`settings.read`, `settings.tax.manage`),
   Idempotency-Key required, 404 `UNKNOWN_COMPANY` for another tenant's company.

## Consequences
- Good: a company can choose `ato_adjustment` over HTTP and the wizard step 3 screen; each BAS
  keeps one presentation; no cash row silently carries `ato_adjustment` through the API.
- Good: clients that ignore the field keep working; the view only gains a field.
- Bad: rows written directly through `setTaxSettings` (tests, a future importer) are not checked;
  any new writer must call `creditNoteBasRefusal` too.
- Neutral: when the basis changes to cash while `ato_adjustment` is in force, the client must send
  `credit_note_bas: "net"` explicitly (422 otherwise), so the change is visible in the audit.

## Confirmation
`apps/api/src/settings/credit-note-bas-settings.db.test.ts` (SS-PLAT-303, SS-PLAT-304),
`packages/modules/tax/src/credit-note-bas-settings.db.test.ts` (SS-PLAT-304), SS-PLAT-129 view
assertions extended, Playwright `tests/e2e/web/settings-tax-credit-note-bas.spec.ts` (SS-PLAT-305).

## Links
RQ-0223 · RQ-0212 · ADR-0081 · ADR-0124 · ADR-0071 · DL-1226 · T-0298
