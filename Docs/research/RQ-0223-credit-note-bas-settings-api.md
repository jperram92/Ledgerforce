---
id: RQ-0223
title: credit_note_bas over the settings API and screen — accruals-only, BAS-period-start changes, where the rules live, refusal codes
status: answered
opened: 2026-12-07
resolved: 2026-12-07
opened_by: claude
linked_tasks: [T-0298]
linked_adrs: [ADR-0124, ADR-0081, ADR-0071, ADR-0131]
superseded_by:
---

# RQ-0223 — Exposing `credit_note_bas` over `/setup/tax` and the Tax settings screen (T-0298)

## Question

ADR-0124 stores `credit_note_bas` (`net` | `ato_adjustment`) on the effective-dated
`app.tax_settings` (migration 0095) and the tax module reads and writes it, but `GET/PUT
/setup/tax` (ADR-0081) and the Tax settings screen (wizard step 3) do not. The T-0283 accounting
review added two rules (DL-1226): `ato_adjustment` is accruals-only (on cash it is silently
ignored by `adjustmentCoding`), and a change may take effect only from the start of a BAS period
so that one BAS never mixes both presentations. Before code:

- **Q1** Where do the two rules live: the module's `setTaxSettings`, the API, the screen?
- **Q2** Cash basis: refuse or warn? What when the request omits `credit_note_bas` and the value
  carried forward is `ato_adjustment` while the basis becomes cash?
- **Q3** What is "the start of a BAS period" for the check — which frequency, which row, what is
  the value "before" the first row, and can a save make a *later* row a mid-period change?
- **Q4** How do the law and comparable systems treat mid-period changes of reporting settings?
- **Q5** Refusal codes and HTTP statuses; replay (`changed:false`) and audit shape.
- **Q6** Does the public API change need an ADR (design §10.6)?

## Sources consulted

The ATO site and legislation registers cannot be fetched from this session (`curl` to
legislation.gov.au and austlii.edu.au fails, ato.gov.au answers 403), as in RQ-0009 and RQ-0153.
Statute points below are therefore taken from earlier records or marked as unverified prior
knowledge.

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | `Docs/adr/0124-credit-note-bas-setting.md` R1, R2, R5; `packages/modules/tax/src/credit-note-bas.ts` | 2026-12-07 | primary (repo) | R2: GST-ADJ only when the setting in force on the event date is `ato_adjustment` **and** the basis in force is `accrual`; otherwise null (Approved taxable coding). R5 names T-0298 for API and wizard exposure. `basPeriodOf` gives the BAS period of a date (calendar month; quarters Jul–Sep, Oct–Dec, Jan–Mar, Apr–Jun; FY 1 July–30 June). |
| S2 | `packages/modules/tax/src/tax-settings.ts` (`setTaxSettings`) | 2026-12-07 | primary (repo) | Validates shape (UUID, month start, enum values); an omitted `creditNoteBas` keeps the value in force on `effectiveFrom` (`net` when none); same date corrects that row. No basis or period rule. |
| S3 | `packages/modules/ar/src/credit-note-bas.db.test.ts` (SS-PLAT-252, SS-PLAT-258), `packages/modules/tax/src/credit-note-bas.db.test.ts` (SS-PLAT-251) | 2026-12-07 | primary (repo) | Approved-golden tests deliberately store **cash + ato_adjustment** rows (2027-03-01, 2027-07-01; 2028-07-01 carried) through `setTaxSettings` to prove the coding rule ignores the setting on cash. |
| S4 | DL-1226; `.agent/evidence/T-0283/accounting-review-1.md` | 2026-12-07 | primary (repo) | "The settings screen shows `ato_adjustment` only for accruals and refuses mid-period changes." Why: on cash it is silently ignored; a mid-quarter change mixes presentations in one BAS. "Allow and warn" was rejected. |
| S5 | RQ-0153 Finding 4 (ATO S2–S5 extracts there) | 2026-11-13 | primary (extract) | A change in reporting cycle or basis applies from the start of a tax period; every GST period starts on the 1st of a month. |
| S6 | RQ-0212 source 4 (research report "AASB decisions confirmed by law" Q4) | 2026-11-30 | secondary | Xero / QuickBooks / Zoho post credit notes as negative sales in the note's period (the `net` default); the ATO-adjustment presentation is the "strict" option. |
| S7 | Prior knowledge, **unverified here**: GST Act 1999 Div 29 (s 29-40 / 29-45 choosing and ceasing the cash basis "from the start of a tax period"), Div 27 (tax periods; changes of tax period take effect from the start of a period); Xero's Financial Settings (GST basis and period apply to BAS reports going forward; the Activity Statement is prepared per period with one basis) | — | prior knowledge | Settings that shape a period's return take effect at a period boundary; no system reviewed mixes two bases or presentations in one return. |
| S8 | `Docs/adr/0081-setup-settings-http-routes.md` | 2026-12-07 | primary (repo) | Route contract of `/setup/tax`; 400 for malformed input, 422 for a well-formed request a rule refuses (`INVALID_ABN`), 409 for state conflicts; "each adds its routes … by a new ADR … or by an amendment section". No OpenAPI file exists (ADR-0075). |
| S9 | `apps/api/AGENTS.md`; design §10.6 | 2026-12-07 | primary (repo) | "Public API changes need an ADR (design §10.6); keep the OpenAPI contract in sync." |

## Findings

1. **Q1 — where.** The module's `setTaxSettings` is used directly by Approved-golden tests that
   intentionally store cash + `ato_adjustment` (S3) to prove the coding rule's cash branch (S1).
   Refusing there would break those tests and the reason they exist; the coding rule already makes
   such a row harmless. DL-1226 scopes the rules to the interface ("the settings screen …
   refuses"). So the rules live in a **tax-module check function** (`creditNoteBasRefusal`), next to
   `basPeriodOf`, that the API calls before `setTaxSettings`; the screen shows the same rules as
   guidance and says the API's refusal in words. The rule text stays in one module; the API stays
   thin (apps/api rules); `setTaxSettings` and its callers are unchanged (inference).
2. **Q2 — cash.** Refuse (DL-1226 rejected "allow and warn"). The *resolved* value counts: an
   omitted `credit_note_bas` that would carry `ato_adjustment` into a cash row is refused too,
   because otherwise switching the basis to cash would store a silently ignored `ato_adjustment`
   — exactly what the review asked to stop. The message tells the user to choose `net`. The screen
   disables the `ato_adjustment` choice while cash is chosen and moves an `ato_adjustment` choice
   back to `net` visibly when cash is picked.
3. **Q3 — period start.** A *change* is a row whose resolved value differs from the value in force
   the day before its `effective_from` (`net` before the first row, ADR-0124 R1 default). Such a
   row must start a BAS period under **its own** frequency (`basPeriodOf(effective_from,
   bas_frequency).from === effective_from`): monthly any 1st; quarterly 1 Jan/Apr/Jul/Oct; annual
   1 July. Because rows are effective-dated and can be saved out of order, a save can also make
   the **next later row** a change (or stop it being one); that row is checked the same way under
   its frequency. Re-saving the same month (a correction) compares with the value before that
   month, not with the row being corrected. Rows further on are unaffected (their predecessors do
   not change). A row that keeps the value (e.g. a frequency change mid-quarter with the same
   `credit_note_bas`) is not a change and is not refused here (inference from S4/S5).
4. **Q4 — law and systems.** The ATO applies changes of basis and reporting cycle from the start
   of a tax period (S5; S7 unverified detail). Systems that offer the strict presentation keep one
   presentation per return (S6, S7). Applying the period-start rule to `credit_note_bas` keeps each
   BAS internally consistent and reproducible (ADR-0124 driver 2).
5. **Q5 — codes.** Shape errors stay 400 `INVALID_TAX_SETTINGS` (card AC-1). The two rules refuse
   a well-formed request, so they answer **422** like `INVALID_ABN` (S8):
   `CREDIT_NOTE_BAS_NEEDS_ACCRUALS` and `CREDIT_NOTE_BAS_NOT_PERIOD_START` (message names the
   period start to use). Replay: the same `effective_from`, basis, frequency and resolved
   `credit_note_bas` again → 200 `changed:false`, nothing written or audited. The settings view
   (GET, PUT, audit before/after) gains `credit_note_bas`.
6. **Q6 — ADR.** A new request field, a new response field and two refusal codes on a public
   route: design §10.6 public API change → ADR-0131 (architecture), amending ADR-0081 item 4–5.
   No OpenAPI file exists (ADR-0075, S8), so the ADR records the contract (AC-2).

## Conclusion / decision

- `GET /setup/tax` and `PUT /setup/tax` read and write `credit_note_bas`; omitted keeps the value
  in force; other values 400 `INVALID_TAX_SETTINGS`.
- `creditNoteBasRefusal(trx, request)` in `packages/modules/tax` refuses (422)
  `CREDIT_NOTE_BAS_NEEDS_ACCRUALS` and `CREDIT_NOTE_BAS_NOT_PERIOD_START` as in Findings 2–3; the
  API calls it before `setTaxSettings`. `setTaxSettings` is unchanged.
- The Tax settings screen offers the choice with GP-029's explanation, disables `ato_adjustment`
  on cash, states the period-start rule for the chosen frequency and says both refusals in words.
- ADR-0131 records the contract. Decisions DL-1365…DL-1369.
