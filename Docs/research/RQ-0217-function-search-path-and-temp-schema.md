---
id: RQ-0217
title: Which LedgerForce functions can be redirected through the session temp schema, and how should search_path be pinned for SECURITY DEFINER, trigger and helper functions on PostgreSQL 16 and 17?
status: answered
opened: 2026-12-06
resolved: 2026-12-06
opened_by: claude
linked_tasks: [T-0323]
linked_adrs: [ADR-0026, ADR-0106]
superseded_by:
---

# RQ-0217 — search_path for SECURITY DEFINER and trigger functions; pg_temp placement

## Question

- **Q1.** The T-0315 security review (INFO-3, `.agent/evidence/T-0315/security-review-1.md`)
  found that `app.sod_is_superuser()` (migration 0021) reads `pg_roles` unqualified and the 0100
  receipt trigger function sets no `search_path`. Exactly how does PostgreSQL 16/17 resolve an
  unqualified name inside a function, and where does the session temp schema come in?
- **Q2.** Which other functions in `packages/db/migrations` have the same exposure (unqualified
  catalog references, no pinned `search_path`, SECURITY DEFINER or not), in particular those the
  SoD, immutability, balance, hash-chain and RLS guards rely on?
- **Q3.** What is the right fix and placement of `pg_temp`, what does it cost, and what do
  comparable systems do?
- **Q4.** How is INFO-4 (`sod-routes.test.ts` reads only own prototype methods) closed so the
  test enumerates what Nest actually routes?

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | PostgreSQL 16 and 17 docs, §20.11.1 `search_path` (https://www.postgresql.org/docs/16/runtime-config-client.html, …/17/…) | 2026-12-06 | primary (vendor doc, fetched) | "the current session's temporary-table schema, pg_temp_nnn, is always searched if it exists. It can be explicitly listed in the path by using the alias pg_temp. If it is not listed in the path then it is searched first (even before pg_catalog). However, the temporary schema is only searched for relation (table, view, sequence, etc.) and data type names. It is never searched for function or operator names." Identical text in 16 and 17. |
| S2 | PostgreSQL 16 and 17 docs, CREATE FUNCTION, "Writing SECURITY DEFINER Functions Safely" (https://www.postgresql.org/docs/16/sql-createfunction.html, …/17/…) | 2026-12-06 | primary (fetched) | "search_path should be set to exclude any schemas writable by untrusted users … Particularly important in this regard is the temporary-table schema, which is searched first by default, and is normally writable by anyone. A secure arrangement can be obtained by forcing the temporary schema to be searched last. To do this, write pg_temp as the last entry in search_path." The example `SET search_path = admin, pg_temp` notes that "with a SET clause mentioning only admin, the function could be subverted by creating a temporary table". |
| S3 | PostgreSQL 17 release notes, E.x "Migration to Version 17" (https://www.postgresql.org/docs/17/release-17.html) | 2026-12-06 | primary (fetched) | "Change functions to use a safe search_path during maintenance operations … Functions used by expression indexes and materialized views that need to reference non-default schemas must specify a search path during function creation." PostgreSQL itself moved to `pg_catalog, pg_temp` for maintenance. |
| S4 | PostgreSQL source `src/backend/optimizer/util/clauses.c` REL_17_STABLE, `inline_function` and `inline_set_returning_function` (raw.githubusercontent.com/postgres/postgres) | 2026-12-06 | source code (fetched) | A SQL function is not inlined if `prosecdef` or if `proconfig` is not null (line ~4839: `!heap_attisnull(func_tuple, Anum_pg_proc_proconfig, NULL)`). Pinning `search_path` therefore stops inlining. |
| S5 | PostgreSQL security advisory CVE-2018-1058 "Uncontrolled search path element in pg_dump and other client applications" (https://www.postgresql.org/support/security/CVE-2018-1058/) | 2026-12-06 | security advisory (fetched) | CVSS 8.8; the class of attack is object shadowing through a schema earlier in `search_path`; the project's guidance (S1, S2) is the remedy. |
| S6 | Supabase splinter lint `0011_function_search_path_mutable` (https://raw.githubusercontent.com/supabase/splinter/main/lints/0011_function_search_path_mutable.sql) | 2026-12-06 | source code of a comparable open-source system (fetched) | Flags as SECURITY / WARN every non-extension function in a user schema whose `proconfig` has no `search_path=` entry ("Function … has a role mutable search_path") — all functions, not only SECURITY DEFINER. |
| S7 | Project: `packages/db/bootstrap/02_database_grants.sql:11` (REVOKE TEMPORARY FROM PUBLIC; T-0227, ADR-0106), migrations 0008, 0009, 0018, 0023, 0025, 0028, 0064, 0072, 0079, 0081, 0083, 0086 (existing `SET search_path = pg_catalog, pg_temp`) | 2026-12-06 | project code | Every SECURITY DEFINER function already uses the S2 pattern; the convention was never applied to SECURITY INVOKER functions. lf_migrator keeps TEMPORARY. |
| S8 | Experiment: catalog dump of all functions after 0100 on the local PostgreSQL 16 test cluster (`pg_proc` × `pg_namespace` × `pg_language`, `proconfig`, `prosecdef`, `prosrc`, `pg_trigger`), plus a scan of each body for unqualified relation names after FROM/JOIN/UPDATE/INTO/TABLE, `pg_*` names, `%ROWTYPE`, casts and unqualified calls to any app function | 2026-12-06 | experiment | 154 functions (152 in app, 2 in audit): 23 SECURITY DEFINER, all pinned to `pg_catalog, pg_temp`; 7 others pinned; 130 unpinned (findings below). |
| S9 | Experiment: `packages/db/src/search-path.db.test.ts` RED run (`.agent/evidence/T-0323/red-db.txt`) with TEMPORARY granted to lf_app in a throw-away database | 2026-12-06 | experiment | `CREATE TEMP VIEW pg_roles …` made `app.sod_is_superuser()` return true; a receipt inserted with `received_at` 2001-02-03 kept it; a temp `pg_timezone_names` let `Mars/Olympus_Mons` past the time-zone check (the insert reached the later 42501 user check instead of 23514). |
| S10 | NestJS 12.1.2 `@nestjs/core/metadata-scanner.js` `getAllMethodNames` (node_modules) | 2026-12-06 | source code | Walks the prototype chain (`do { … } while ((prototype = Reflect.getPrototypeOf(prototype)) && prototype !== Object.prototype)`), skipping names already seen, getters/setters and the constructor; RouterExplorer uses it, so inherited handlers are routed. |

## Findings

1. **Resolution rule (Q1).** Inside a function without its own `SET search_path`, unqualified
   names resolve with the caller's `search_path`. Unless `pg_temp` is listed, the temp schema is
   searched first for relations and types, before `pg_catalog` (S1, identical on 16 and 17).
   Functions and operators are never looked up in `pg_temp` (S1). So a temp view `pg_roles` or
   `pg_timezone_names` shadows the catalog view, and a temp type or domain could shadow a type
   name; an app function called unqualified could not be shadowed through `pg_temp`.
2. **Audit (Q2, S8).** All 154 functions in `app` and `audit` after 0100:
   - SECURITY DEFINER: 23, every one already `SET search_path = pg_catalog, pg_temp`.
   - Pinned, not definer: `bill_inbox_address_forward_only`, `bill_inbox_oauth_request_verifier_guard`,
     `period_record_change`, `remittance_account_masked` (`pg_catalog, pg_temp`) and
     `bill_inbox_mailbox_secret_guard` (`pg_catalog, app` — pg_temp not listed, so still
     searched first: exposed in principle).
   - Unpinned: 130 (90 trigger functions, 33 SQL, 7 other PL/pgSQL). Unqualified catalog
     relations: `app.sod_is_superuser()` (`pg_roles`) and `app.sod_settings_check()`
     (`pg_timezone_names`). All other unqualified FROM/JOIN targets are CTE names, plpgsql
     variables or set-returning functions. No body names an app or audit table unqualified and
     none calls an app function unqualified. Every body uses type names (`uuid`, `text`,
     `jsonb`, `%ROWTYPE` of qualified tables) that are resolved through the same path.
   - Functions the guards rely on are in the unpinned set: immutability (`journal_entry_immutable`,
     `journal_line_immutable`, `allocation_immutable`, `ledger_no_truncate`, `sod_never_changed`),
     balance (`journal_balance_trigger`, `journal_assert_balanced`, `account_balance_guard`), hash
     chain (`journal_canonical_v1`, `journal_entry_no_client_chain`, `journal_line_not_chained`),
     SoD (`sod_is_superuser`, `sod_action_check`, `sod_settings_check`, `sod_exception_check`,
     `*_sod_check`), tenant checks in every `*_guard`, and the 0100 receipt trigger. The full list
     is the `ALTER FUNCTION` block of migration 0102.
3. **Attack confirmed (S9).** With TEMPORARY, the review's attack works exactly as described and
   also defeats the time-zone check. Without TEMPORARY (today, S7) lf_app gets 42501 on
   `CREATE TEMP VIEW`, so the defect is defence in depth, not an open hole.
4. **Fix and placement (Q3).** PostgreSQL's own guidance (S2) and its v17 maintenance change (S3)
   use trusted schemas first and `pg_temp` last; the project already uses
   `pg_catalog, pg_temp` for all definer functions (S7). Supabase lints every function without a
   pinned path, definer or not (S6), because a SECURITY INVOKER trigger runs inside privileged
   guards too. Schema-qualifying `pg_roles` alone would leave type shadowing and the next
   unqualified reference; pinning covers both, and qualifying the one load-bearing reference in
   `sod_is_superuser` costs nothing.
5. **Cost (S4).** A function with a `SET` clause is not inlined and pays a GUC save/restore per
   call. None of the 33 SQL helpers is used in a row-level security policy (policies use only
   already-pinned definer functions); they run in triggers, CHECK constraints and a few module
   queries. The cost is per-call microseconds; correctness of the guards is unchanged (full db
   suites rerun after the migration).
6. **INFO-4 (Q4, S10).** Enumerating routes with Nest's own `MetadataScanner.getAllMethodNames`
   makes the static test list exactly the handler names Nest registers, inherited ones included,
   with the nearest override winning.

## Conclusion / decision

- Migration 0101 (forward-only): `CREATE OR REPLACE app.sod_is_superuser()` with
  `pg_catalog.pg_roles` and `SET search_path = pg_catalog, pg_temp` (same contract);
  `ALTER FUNCTION app.bill_inbox_mailbox_secret_guard() SET search_path = pg_catalog, app, pg_temp`;
  `ALTER FUNCTION … SET search_path = pg_catalog, pg_temp` on the other 129 unpinned functions.
  DL-1310.
- A catalog-wide db test (SS-PLAT-281) requires every function in a non-system schema to pin
  `search_path` with `pg_catalog` first and `pg_temp` last, so a future migration cannot add an
  unpinned function; attack tests run with TEMPORARY granted to lf_app in a throw-away database.
  The lf_app/lf_backup no-TEMP grant is asserted separately (SS-PLAT-280). DL-1311.
- `sod-routes.test.ts` enumerates with `MetadataScanner` and has an inheritance case (SS-PLAT-282).
  DL-1312.
- No ADR: no data-model, public-API or role change; the security model (ADR-0026 SoD, ADR-0106
  grants) is unchanged and hardened. `packages/db/AGENTS.md` and the `migration` skill gain the
  rule "every new function pins search_path" (DL-1313).

## Confidence

`high`: the resolution rule was read in the 16 and 17 docs and reproduced (S1, S9); the audit is a
full catalog dump, not a grep of migration files (S8); the regression guard is the catalog test.

## Follow-ups

- None required. If an extension is ever installed into a LedgerForce schema, the catalog test
  will list its functions; exclude extension-owned functions there (as S6 does) with a reason.

**Affects:** packages/db (migration 0102, search-path.db.test.ts, AGENTS.md), .claude/skills/migration,
packages/modules/ap mailbox-oauth-hardening.db.test.ts (expected path), apps/api sod-routes.test.ts.
