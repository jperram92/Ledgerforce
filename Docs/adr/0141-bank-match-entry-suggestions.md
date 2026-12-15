---
adr: 0141
title: "Bank match suggestions for journal-entry sources (Stripe payouts) live in a new guarded table read through one security_invoker view; their kind and basis are checked by a replaceable guard function, not a CHECK"
status: Accepted
date: 2026-12-15
author: claude
category: architecture
human_gate: no
supersedes: none
superseded_by: none
---

# ADR-0141: Stored bank match suggestions for Stripe payouts (migration 0107)

## Status

Accepted 2026-12-15 (T-0403). Research RQ-0244; decisions DL-1539..DL-1541. Extends ADR-0138
(payouts are bank-match candidates) and follows the ADR-0061 pattern (a `security_invoker` view
over two tables). No runtime dependency, no journal shape, no change to the security model: the new
table is tenant-owned with RLS ENABLE + FORCE and the same grants as its 0056 sibling.

## Context and problem statement

T-0130 matches a bank line to a posted Stripe payout only on an exact unique match. When two
payouts qualify, or the line has no reference, nothing was stored, because
`app.bank_match_suggestion.source_kind` (migration 0056) is
`CHECK (source_kind IN ('customer_receipt', 'supplier_payment'))` and migrations are forward-only:
the runner refuses `DROP CONSTRAINT`, so the CHECK can never be widened (DL-0304). Any further
candidate kind would hit the same wall.

## Considered options

1. **Add a second CHECK-free column to the 0056 table** (e.g. `entry_source_kind`) — the 0056 row
   CHECK requires `source_kind IS NOT NULL` for candidates, so a payout row would still need a
   receipt/payment kind: impossible without lying in the data. Rejected.
2. **Store the payout as `source_kind = 'customer_receipt'`** with a marker — corrupts meaning and
   the accept path. Rejected.
3. **New table with its own CHECK listing `stripe_payout`** — repeats the trap for the next kind.
   Rejected.
4. **New table whose kind and basis are validated by a BEFORE INSERT guard function, plus a union
   view for readers** — chosen.

## Decision

1. `app.bank_match_entry_suggestion` (migration 0107) holds candidate suggestions whose book source
   posted a journal entry that bank matching records as `source_kind = 'journal_entry'` (T-0130):
   `source_kind` (`stripe_payout`), `source_id` (the `app.stripe_payout` row), `journal_entry_id`
   (its GP-027 entry), `basis` (`reference` = exact but not unique; `amount` = same amount inside the
   14-day window, no reference), `status` open / accepted / dismissed with the decision columns.
2. `source_kind` and `basis` carry **no CHECK**. `app.bank_match_entry_suggestion_guard()` (search
   path pinned) refuses an unknown kind or basis, a payout that did not post that entry in that
   company, and a line of another bank account (SQLSTATE 23514 with a named constraint). A later
   kind is added by `CREATE OR REPLACE FUNCTION` in a new migration, keeping the contract —
   forward-only, nothing dropped.
3. `app.bank_line_suggestion` (`security_invoker = true`) is the union of both suggestion tables
   with a `basis` column (`reference` for 0056 candidates, null for rules). Readers — the module's
   `listLineMatching`, the API's line listing and its accept replay — read the view; writers write
   the table that owns the kind. The 0056 table is **not** deprecated: it remains the home of
   receipt, supplier-payment and rule suggestions.
4. `acceptSuggestion` accepts an id from either table. A payout suggestion becomes a `bank_match`
   with `method = 'suggestion'`, `source_kind = 'journal_entry'`, `source_id` = the entry (the 0056
   guard re-checks the amount on the bank GL account); every open suggestion of the line in both
   tables is closed. A suggestion whose entry is meanwhile matched to another line is refused as
   `ALREADY_MATCHED`.
5. API: `GET /bank-rec/accounts/:id/lines` suggestions gain `basis` (additive) and may now carry
   `source_kind = 'stripe_payout'`; `POST …/suggestions/:id/accept` may answer
   `source_kind = 'journal_entry'`. The match screen names a payout suggestion and why it was made.

## Consequences

- Positive: payouts are proposed like receipts; the next entry-sourced kind needs only a guard
  function replacement, an insert path and a test. One read model for every suggestion.
- Negative: two tables to write and close; `recordMatch` updates both. `FOR UPDATE` cannot go
  through a UNION view, so accept locks the row in its own table (two lookups).
- Tenant isolation: the generated cross-tenant suite covers the table (seed hook added); the view
  is `security_invoker` as `findRlsViolations` requires.
