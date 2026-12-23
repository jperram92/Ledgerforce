# Security review T-0457: lodged BAS snapshot

- Reviewed: b89ab4e3 against base 42fab6db. Independent reviewer (claude), not the builder. Tax rules are out of scope.
- **Verdict: FAIL**, on one Medium finding (M1). L1 should be fixed in the same pass, before the migration merges.

## Findings

### M1 (Medium): the immutable snapshot is assembled from several reads, so a concurrent posting makes it permanently wrong
`packages/modules/ar/src/bas-lodged-snapshot.ts:111-133` (claim inferred), `packages/modules/ar/src/single-supply-bas.ts:519` (labels), `:814` (per-contract loop), `:839` (missing notes), `:854` (own rows).

The transaction is READ COMMITTED (`packages/db/src/tenant.ts`, `withTenant`). Labels, missing notes and own-period decreases are separate statements. The advisory lock covers lodgements only, not postings. I injected a real variation, committed on another connection, between those statements:

1. **Commit between the missing-notes query and the `ownRows` query.** `recordLodgedBas` infers `claimed_in_period` from "a candidate that is not in missing". Stored: treatment `claimed_in_period`, G1 0 and 1A 0, although no note exists and the labels do not contain the decrease. After the note was issued, September carried in 0 decreases. The $75.01 GST credit is never claimed. The row cannot be changed and a confirmation is refused (a snapshot exists). A LODGED_ATTRIBUTION_DIFFERS warning appears, but says the BAS claimed the decrease. This window is two adjacent queries, so it is narrow.
2. **Commit after the labels are read, before the missing-notes query.** Stored: `excluded`, with G1 825.11 and 1A 75.01. The same period recomputes to 1A 0.00. The raw labels lack the decrease, but its exclusion is still added back. This window contains the per-contract loop (see L3), so it lasts seconds for a company with many contracts.

Trigger: any user posts a decrease dated in the period while the lodgement is being recorded. No attacker is needed. `confirmLodgedBasDecreases` uses the same preparation.

Fix: compute everything from one database snapshot. Either run the preparation at REPEATABLE READ (take the lodgement lock before the snapshot is established, and handle retries), or block postings for the company while recording. Also read treatment and "note held" in one query instead of inferring a claim from absence. Add a two-connection test.

### L1 (Low): the database does not enforce company, source, or "complete once stored"
`packages/db/migrations/0114_ar_bas_lodgement_snapshot.sql:31,44,60-61,67,73`. Shown with direct SQL as `lf_app`; I found no API path, hence Low. All of these were ACCEPTED:

- A snapshot for company 2 pointing at company 1's lodgement. The foreign key is `(tenant_id, lodgement_id)`, without the company. Company 1's own confirmation then fails with a raw unique violation, which the controller does not map (it would be a 500).
- A decrease already claimed by company 1, claimed again under company 2. The one-claim index is keyed on the row's own `company_id`, which nothing ties to the snapshot, lodgement or source. This contradicts the migration and ADR-0140 A4 text for this case ("the database refuses a second claim").
- A label added to an already stored snapshot, and a decrease with random `source_id` and `entry_id` added to one. Neither id has a foreign key.

Fix before merge: `UNIQUE (tenant_id, company_id, id)` on `bas_lodgement` and on the snapshot; company-inclusive foreign keys for lodgement, snapshot and entry (as `0104_ar_adjustment_note.sql` does for contract, party and entry); `company_id` on the label table; an insert guard that allows child rows only in the transaction that created the snapshot. `source_id` is polymorphic, so it needs a trigger check or documentation.

### L2 (Low): confirmation replay is not fully idempotent
`apps/api/src/tax/bas.controller.ts:290-306`. The replay check runs before the lock, so two identical concurrent requests gave 201 and 409, not 201 and 200. By reading: a list with a duplicated item is stored once but compared with duplicates, so its retry gets 409. Nothing is stored twice. Fix: remove duplicates from `claimed`, and repeat the replay check under the lock.

### L3 (Low): lodgement cost grows with open contracts
`bas-lodged-snapshot.ts:135`, `single-supply-bas.ts:814`. `recordLodgedBas` runs the full preparation twice, and the preparation queries once per open accrual contract (that loop predates this branch). With 2,000 synthetic contracts on a loaded shared host: preparation 5.2 s to 8.6 s and about 2,020 queries; lodgement 12.5 s and 4,053 queries. It holds a pooled connection and the company's lodgement lock for that time. The lock blocks only lodgements and confirmations of the same company, and `tax.bas.prepare` is required. It also widens M1. Fix: batch the loop and avoid the second preparation.

### Info
- `claimed` has no item limit of its own; the 100 KB body limit bounds it (5,000 items gave 413, 900 gave 422). An unknown `source_type` is echoed in the 422 message at up to that size. Validate it against the four allowed values.
- When renumbering to 0116, also update the "0114" mentions in code comments, ADR-0140, the decision log and the card.

## Answers
1. **Tables.** RLS ENABLE and FORCE, USING and WITH CHECK, and SELECT/INSERT-only grants confirmed on all three. Another tenant's lodgement or snapshot is refused, with the same foreign-key error as a nonexistent id for the lodgement case. UPDATE, DELETE, TRUNCATE and disabling triggers are refused. Another company's lodgement, and additions after storage, are not refused (L1).
2. **One claim.** Holds for the same company, including three concurrent lodgements of different periods (one claim). Both claiming treatments are inside the partial index. A different company bypasses it by direct SQL (L1). The index does not cover `entry_id`; I found no module path that gives one decrease two source ids. The index includes `tenant_id`, so it gives no cross-tenant existence signal.
3. **recordLodgedBas.** Atomic: a failure while storing labels left no lodgement. Concurrent same-period recordings gave one record, one replay and one ALREADY_LODGED. Not correct when a posting commits concurrently (M1).
4. **Confirmation route.** Permission enforced (403), key required (400), company scoped. Another tenant's lodgement, another company's lodgement and a random id all give the same 404, echoing only the caller's id. Same key with a different body gives 409 and writes nothing. Success is audited with the claimed list. Size: see Info.
5. **Cost.** See L3.
6. **Web page.** By reading: customer and note text, references and messages are rendered as React text; links use typed router parameters; no `dangerouslySetInnerHTML` in `apps/web/src`. Safe.

## What I ran (local initdb Postgres harness)
- `vitest run --project db` on `bas-lodged-snapshot.db.test.ts` and `packages/db/src/rls.db.test.ts`: 1146 passed.
- `vitest run --project api-db apps/api/src/tax/bas.db.test.ts`: 9 passed.
- My probes record outcomes rather than assert them. Sources: `probe457-module.db.test.ts.txt`, `probe457-http.db.test.ts.txt`. Output: `probe457.txt`, `probe457-scale.txt`. All in `/tmp/claude-0/s/154804194945/scratchpad/`.
- M1 was forced with a query hook at the exact point between statements. I did not reproduce it by unaided timing.

## Not checked
Tax and accounting correctness; full verify.sh; Playwright and the page in a browser; `pnpm audit` (the diff changes no package manifest); the content of the evidence screenshots; the migration after renumbering or on a database with existing data; load with many simultaneous users.
