---
id: RQ-0244
title: How ambiguous or reference-less Stripe payout bank lines are proposed and stored as suggestions without widening a CHECK
status: resolved
opened: 2026-12-15
resolved: 2026-12-15
opened_by: claude
linked_tasks: [T-0403, T-0130, T-0160, T-0060]
linked_adrs: [ADR-0138, ADR-0141, ADR-0061]
superseded_by:
---

# RQ-0244 — Stored suggestions for Stripe payout bank lines

## Question

T-0130 (RQ-0241 Q5, DL-1487) matches a bank line to a posted Stripe payout (GP-027 entry) only when
amount, a whole-token reference (payout id, trace id, statement descriptor) and the 14-day window
agree and the pairing is unique both ways. Two cases are left with nothing for a person:

- **Q1.** Two payouts qualify exactly (e.g. the same amount and a shared statement descriptor).
- **Q2.** The line carries no reference at all ("STRIPE", "STRIPE PAYMENTS AU") but its amount
  equals a payout's. Which payouts should be proposed, by which rule?
- **Q3.** Where are those proposals stored? `app.bank_match_suggestion.source_kind` has
  `CHECK (source_kind IN ('customer_receipt', 'supplier_payment'))` (migration 0056) and the
  migration runner refuses `DROP CONSTRAINT` (DL-0304, `packages/db/src/migrate.test.ts`), so the
  CHECK cannot take `stripe_payout` and cannot be widened in place.
- **Q4.** How does a person accept one, and what is recorded?

## Sources consulted

| # | Source | Date | Finding |
|---|---|---|---|
| S1 | Intuit QuickBooks Online help "Match online bank transactions in QuickBooks Online" (https://quickbooks.intuit.com/learn-support/en-au/help-article/bank-feeds/match-online-bank-transactions-quickbooks-online/L6qyw0PvP_AU_en_AU), via web search summary | 2026-12-15 | QuickBooks suggests matches automatically for records of the **same amount** inside a date range (90 days before to 20 days after the bank date); the person confirms ("Match"); "Find match" widens the search manually. |
| S2 | Xero community and blog: "behind the tech: bank rec predictions" (https://blog.xero.com/2021/11/behind-the-tech-bank-rec-predictions/), Xero product ideas "Bank Reconciliation - Suggestions - Matching by invoice number rather than amount" (https://productideas.xero.com/forums/967136-banking-chart-of-accounts/suggestions/46600471-bank-reconciliation-suggestions-matching-by-in), via web search summary | 2026-12-15 | Xero's suggested matches start with an **exact amount** match, then rank the candidates by other details (contact, reference); the person clicks OK. A suggestion is never reconciled without the person (also Xero "Match" in JAX reconciles automatically only when highly confident). |
| S3 | Frappe/ERPNext "Redesigning Bank Reconciliation" (https://frappe.io/blog/engineering/redesigning-bank-reconciliation) and ERPNext manual "Bank Reconciliation Tool" (https://docs.frappe.io/erpnext/user/manual/en/bank-reconciliation-tool) | 2026-12-15 | ERPNext lists vouchers that could match a bank transaction and **ranks** them by the number of fields matched (amount, reference, party, date); amount alone is enough to be listed, more fields rank higher. |
| S4 | Odoo 17 documentation "Reconciliation models" (https://www.odoo.com/documentation/17.0/applications/finance/accounting/bank/reconciliation_models.html) | 2026-12-15 | Odoo's "rule to match invoices/bills" proposes candidates by amount (optionally with a payment tolerance, lower payments only) and partner/label conditions; proposals are shown for validation unless the model is set to auto-validate. |
| S5 | RQ-0108 (T-0060, NetSuite system rules), RQ-0241 Q5 (T-0130), `packages/modules/bank/src/matcher.ts` | 2026-12-15 | Auto-match stays exact (amount + reference + window + unique both ways). Ambiguous exact candidates are suggestions; a generic "STRIPE" token is not a reference. |
| S6 | Repository: migration 0056 (`app.bank_match_suggestion`, `app.bank_match` with `source_kind = 'journal_entry'` and its guard), migration 0062 (ADR-0061: a `security_invoker` view over two tables, required by `findRlsViolations` for every app view), `packages/db/src/migrate.ts` refusals, the migration skill ("replacing a function body with CREATE OR REPLACE that keeps its contract" is allowed) | 2026-12-15 | A new table plus a view is the established forward-only pattern (ADR-0061). A CHECK cannot be widened; a guard **function** can be widened with `CREATE OR REPLACE FUNCTION` in a later migration, which the runner and the skill allow. |
| S7 | Stripe SDK types (RQ-0241 S1): `Payout.amount` > 0, `arrival_date` = the expected bank arrival day | 2026-12-15 | A payout's bank line is money in, on or shortly after the arrival date; the same 14-day window as exact matching covers bank processing delays. |

## Analysis and conclusion

- **Q1 — ambiguous exact candidates.** As for receipts (T-0060/T-0160): every exactly matching
  payout is stored as an open suggestion with basis `reference`; nothing is applied.
- **Q2 — reference-less lines.** All four systems (S1–S4) propose candidates by **exact amount**
  inside a date window and let the person confirm; none auto-reconciles on amount alone. LedgerForce
  therefore proposes, for a line with **no exact candidate of any kind**, every unmatched posted
  payout of the **same signed amount** whose arrival date is within `MATCH_WINDOW_DAYS` (14) of the
  line, with basis `amount`. A single such payout is still only a suggestion (never auto: RQ-0108 and
  S2). We do **not** require the word "STRIPE" in the line: descriptors vary by bank and by the
  payout's `statement_descriptor`, and the amount + window filter already keeps the list short; the
  window is tighter than QuickBooks' 90/20 days (S1) because a payout's arrival date is the bank's
  credit date (S7). A payout that this run auto-matches to another line is not proposed. Amount-only
  suggestions are limited to Stripe payouts (the card's scope); receipts and supplier payments keep
  their T-0060 behaviour.
- **Q3 — storage.** A new tenant-owned table `app.bank_match_entry_suggestion` (migration 0107) holds
  candidate suggestions whose book source is a posted journal entry made by another document: here
  `source_kind = 'stripe_payout'`, `source_id` = the `app.stripe_payout` row, `journal_entry_id` =
  its GP-027 entry, `basis` = `reference` | `amount`. `source_kind` and `basis` are **not** CHECK
  constraints: a BEFORE INSERT guard function validates them (and that the payout posted the entry
  in that company, and that the line belongs to the bank account), so a later kind is added by
  `CREATE OR REPLACE FUNCTION` — forward-only, no constraint ever dropped. A `security_invoker` view
  `app.bank_line_suggestion` unions both suggestion tables (as ADR-0061's binding view) so readers
  (module, API, screen) see one list; writers write the table the kind belongs to. The 0056 table is
  not deprecated: it stays the home of receipt, supplier-payment and rule suggestions. RLS ENABLE +
  FORCE, `tenant_isolation`, no DELETE, `UPDATE` only on the decision columns; the cross-tenant suite
  discovers the table automatically and needs a seed hook for the guard.
- **Q4 — accept.** `acceptSuggestion` accepts an id from either table. A payout suggestion becomes a
  `bank_match` with `method = 'suggestion'`, `source_kind = 'journal_entry'`, `source_id` = the
  entry (as T-0130's auto match, already allowed and guarded by 0056); the suggestion is closed as
  accepted and every other open suggestion of the line, in both tables, as dismissed. Nothing is
  posted; the 0056 guard re-checks the amount on the bank GL account and the unique index refuses a
  payout that is already matched to another line (a stale suggestion).
- **Golden.** No journal is created or changed (the match posts nothing): no golden posting.

## Decision

DL-1539 (proposal rule), DL-1540 (storage: new table, guard function instead of CHECK, union view),
DL-1541 (accept as a journal-entry match), ADR-0141 (suggestion data model).
