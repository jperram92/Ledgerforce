# Security review: T-0323 (function search_path) and T-0322 (note-number filter)

Reviewer: claude (security-reviewer role, independent of the builder session). Date: 2026-12-06.
Branch `claude/loving-lovelace-nozqpk` at `ab53fb8`. Review only: no commits, no repo edits, no dockerd.
The DB harness's own local initdb cluster was used (PostgreSQL 16.15).

## Verdicts

| Card | Verdict | Blocking findings |
|---|---|---|
| T-0323 | **PASS** | none (2 LOW, 3 INFO) |
| T-0322 | **PASS** | none (1 LOW, 2 INFO); fits ADR-0129's "accidental paste, not a determined insider" scope |

## Commands run

```
npx vitest run --project db packages/db/src/search-path.db.test.ts \
  packages/modules/email/src/security-notice-acknowledgement.db.test.ts packages/db/src/sod.db.test.ts
  -> 3 files, 33 tests passed
npx vitest run --project unit packages/shared/src/guards/note-number.test.ts   -> 15 passed
npx vitest run --project api-unit apps/api/src/sod/sod-routes.test.ts          -> 4 passed
npx vitest run --config <scratchpad>/probe/vitest.probe.config.ts               (catalog and attack probes, PG fuzz parity)
node --experimental-strip-types <scratchpad>/probe/js.mts                       (JS parity and timing)
node --experimental-strip-types <scratchpad>/probe/reg.mts                      (0099 vs 0101 regression fuzz)
```
`pnpm audit --prod` was not run: neither card adds a dependency.

## T-0323: checks

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Every function in app/audit pins `search_path`, pg_catalog first and pg_temp last | pass | Probe on the migrated DB: app 133 + 18 SECURITY DEFINER + 1 (`pg_catalog, app, pg_temp`); audit 1 + 1. All 154 are owned by lf_migrator. No functions in public or pgboss after migrations. Only extension: plpgsql. |
| 2 | Attacker-controlled resolution through operators, functions or casts | pass | PostgreSQL never looks up functions or operators in pg_temp unless the name is qualified. Probe as lf_app with TEMP: `pg_temp.lower`, a temp type, and `pg_temp.=` were all created; `app.sod_is_superuser()` still returned false with `search_path = pg_temp, app, public`. Relations and types now come from pg_catalog before pg_temp. |
| 3 | Unqualified pg_* relations in bodies | pass | Only `pg_timezone_names` (sod_settings_check) and the old `pg_roles` remain. Both are now resolved through pg_catalog first, and sod_is_superuser names `pg_catalog.pg_roles` explicitly (0102:37). Other tokens are built-in functions (pg_advisory_xact_lock, pg_trigger_depth, pg_current_xact_id). |
| 4 | Pinning broke unqualified app.* references | pass | A heuristic scan of all 154 bodies for unqualified app/audit relation, type or function names (after FROM/JOIN/INTO/UPDATE/`::`/%ROWTYPE, and `name(`) found 0 hits. lf_app has no CREATE on app, audit or public. The full db and api-db suites are green in `.agent/evidence/T-0323/green-*-full.txt`. |
| 5 | Recreating sod_is_superuser keeps owner, grants, attributes and dependants | pass | After 0102: owner lf_migrator, SECURITY INVOKER (same as 0021:216, which was not DEFINER), STABLE, ACL `{=X/lf_migrator,lf_migrator=X/lf_migrator,lf_app=X/lf_migrator}`. The PUBLIC EXECUTE is the default from 0021, not new. There are no pg_depend dependants, because callers are PL/pgSQL trigger bodies that look it up at runtime, so `CREATE OR REPLACE` with the same signature is safe. |
| 6 | SS-PLAT-281 catalog test fails a future unpinned function | pass, with LOW-1 | `search-path.db.test.ts:108-127` scans `pg_proc` across every non-pg_* schema of the fully migrated DB. It runs in `pnpm test:db`, which is in CI (`ci.yml:77`) and in verify gate 2b. A future `CREATE FUNCTION` without SET, a `CREATE OR REPLACE` that drops the SET (as 0101 did for `note_holds_number` before 0102 fixed it), or a `RESET` would fail. |
| 7 | TEMP grant confined to a throw-away DB | pass | `search-path.db.test.ts:139-144` runs `GRANT TEMPORARY ON DATABASE ${tdb.name}`, which is per-database on a `createTestDatabase()` DB, and revokes it in afterAll. SS-PLAT-280 (:77-104) separately pins that lf_app and lf_backup have no TEMP. bootstrap/02_database_grants.sql:11 revokes TEMPORARY from PUBLIC on every install. |
| 8 | sod-routes inherited-handler coverage | pass | `apps/api/src/sod/sod-routes.test.ts` now lists handlers with `MetadataScanner.getAllMethodNames(proto)`, the same walk Nest uses to register routes. The new SS-PLAT-282 test covers a handler inherited from one level, two levels (`MiddleBills`), and an override, without duplicates. |

### T-0323 findings (ranked)

- **LOW-1: the catalog test accepts any schema between pg_catalog and pg_temp.** `search-path.db.test.ts:122-123` checks only `parts[0]` and `parts.at(-1)`. A future `SET search_path = pg_catalog, public, pg_temp` or `pg_catalog, "$user", pg_temp` would pass. It is not exploitable today, because lf_app has no CREATE on public, app or audit and only CONNECT on the database. But if a later grant gave a writable middle schema, the guard would no longer catch the problem. Fix: allow only `{app, audit}` in the middle, and also assert that every SECURITY DEFINER function's path has no schema that lf_app can CREATE in.
- **LOW-2: pg-boss functions are outside both the pin and the test.** `apps/worker install-queue` installs pg-boss 12.37.1 as lf_migrator after the migrations (0024_outbox.sql:11-13). It creates `pgboss.job_now`, `job_table_format`, `job_table_run`, `job_table_run_async`, `create_queue` and `delete_queue` with no `search_path` (node_modules/.pnpm/pg-boss@12.37.1*/dist/plans.js:277, 722, 738, 766, 993, 1108). They are SECURITY INVOKER and qualify every relation with `${schema}.`, and the unqualified names in them are functions (format, regexp_replace, sha224, encode), which are never looked up in pg_temp. So no shadowing path is known. However, `packages/db/AGENTS.md` says "every function pins search_path", and the test never sees these functions because the test DB does not run install-queue. Fix: record pgboss as an accepted exception, or extend the test to run the pg-boss install and allow-list its functions.
- **INFO-1: stale numbers.** `packages/db/AGENTS.md` (search_path bullet) says "migration 0101", but the pin is 0102. `mailbox-oauth-hardening.db.test.ts:412` says "0101 (T-0323)". The test comments at `search-path.db.test.ts:117` say "154 functions after 0101".
- **INFO-2:** 0102's header (line 27) says no pinned SQL helper is used from a row-level security policy. Policies do call `app.active_tenant_ids`, `tenant_id_for_slug`, `bill_inbox_route` and `consume_inbound_webhook_token`. These were already pinned SECURITY DEFINER functions, so 0102 changes no inlining for them. The statement is only imprecise.
- **INFO-3:** Pinning a path stops the planner from inlining SQL functions, so `note_holds_number` and the role helpers now pay a GUC save and restore on each call. This is negligible at the measured scale (see the T-0322 performance results).

## T-0322: checks

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Parity between SQL `app.note_holds_number` and TS `noteHoldsNumber` | pass | The shared case list passes in both. On top of that, a random differential fuzz of 6,000 strings (digits, `:`, `：`, `|`, `¦`, `.`, `-`, `–`, `/`, `,`, `'`, `_`, spaces and tabs, U+0332, U+0301, fullwidth and Arabic-Indic digits, ZWSP, ①) gave 1,552 refused and **0 mismatches**. 42 hand-picked bypass probes also gave 0 mismatches. |
| 2 | Existing guard behaviour unchanged | pass | 0101 only runs `CREATE OR REPLACE` on `note_holds_number`, with the same signature, IMMUTABLE STRICT PARALLEL SAFE and the same ACL (verified in the catalog). `security_notice_acknowledgement_guard` is untouched. The diff removes no entry from `NOTE_NUMBER_CASES` and no assertion from either test file. The 10-1000 length CHECK (0094:36) still applies. |
| 3 | ReDoS and performance | pass | PostgreSQL at about 1,000 characters (18 adversarial shapes: `1:` runs, `1 , ` runs, `12:34:` chains, 5,000 spaces, combining marks, repeated dates and times): 2.7-4.3 ms per call. At 100k characters: 101 ms. JS at about 1,000 characters: at most 3.6 ms; at 100k characters: at most 8.6 ms. Every pattern has bounded lookarounds, and the separator and digit classes are disjoint, so no catastrophic backtracking is possible. The column caps notes at 1,000 characters. |
| 4 | Bypasses through the new time rule | accepted risk (LOW-3) | See below. |

### T-0322 findings (ranked)

- **LOW-3: the clock-time rule lets numbers through when they are written so that part of them looks like a time.** The time pattern (`note-number.ts:187-188`, `0101:84`) treats a time as part of a number only when a digit touches it through `:`, `|` or `.`. A space, `-` or `/` does not count. Results, identical in PostgreSQL and JS:
  - `'12:34 56:78'` is accepted. `12:34` becomes `x`, and `56:78`, which is not a time, leaves only 4 digits.
  - `'12:34 12:34 12:34'` (12 digits), `'1:23 4:56 7:01'`, `'0:00 0:00 0:00 0:00'` and `'23:59:59-23:59:59'` are accepted.
  - `'Acct 12345 1:23'` (8-digit account 12345123) and `'BSB 06:20-00 acct 12:34 5:12'` are accepted.
  - `'1234 12:30'` was refused by 0099 and is accepted by 0101. A fuzz over ASCII digits and separators found 209 of 300k strings that 0099 refused and 0101 accepts. Every one contains a valid H:MM.

  Any 6-10 digit account in which some digit is followed by a pair starting 0-5 can be rewritten as at most 5 digits plus `H:MM`. This needs a colon the user typed on purpose, so it is a determined-insider encoding. That is the same class as the existing accepted bypasses: separators the filter does not know, such as `12;34;56`, `12~34~56`, `12·34·56`, `12ː34ː56`, `12׃34׃56` and `12⁚34⁚56`, which all pass both versions; letters between digit groups; and CJK or Roman numerals. These are explicitly out of scope under ADR-0129 and the RQ-0219 Q5 amendment. No accidental paste of an AU BSB, account or phone number contains H:MM. The 0101 header (line 26-27) already says "stricter than 0099 except for clock times", which is accurate. Recommendation, not blocking: state in the ADR-0129 amendment that time-shaped digit groups next to other digit groups (through space, `-` or `/`) are an accepted bypass, and pin `'12:34 56:78'` and `'Acct 12345 1:23'` as `false` in `NOTE_NUMBER_CASES` so that any future tightening is a visible decision.
- **INFO-4: look-alike colons that are not folded.** U+02D0 `ː`, U+02F8 `˸`, U+05C3 `׃` and U+205A `⁚` are not folded to `:`, so `12ː34ː56ː78` passes. This is consistent with the documented denylist scope and with the "other punctuation" exclusion. Only `：﹕∶꞉` are folded.
- **INFO-5: parity depends on PostgreSQL's longest-match rule and JS's backtracking picking the same match.** For the group-join alternation (`,| ,| , `) and the time pattern, each start position has only one alternative that satisfies the lookarounds, so the two engines agree, which the 0-mismatch fuzz confirms. A future edit that adds overlapping alternatives could diverge silently. A seeded differential fuzz like the one used here, added to `security-notice-acknowledgement.db.test.ts`, would guard against that.

## Draft decision-log entries (report only, not written)

- **DL-1326**: Security review of T-0323 passed. 154/154 app and audit functions pin pg_catalog first and pg_temp last. sod_is_superuser keeps its owner, ACL and INVOKER rights. Temp-schema shadowing of relations, types, functions and operators was tested as lf_app with TEMP. Follow-ups: LOW-1 (allow-list the middle schemas in SS-PLAT-281) and LOW-2 (pgboss functions are an unpinned exception).
- **DL-1327**: Security review of T-0322 passed. SQL and TS parity confirmed on 6,000 fuzzed strings with 0 mismatches. Performance is linear: about 4 ms per 1,000 characters in PG and under 4 ms in JS. The time-rule bypass (`'12:34 56:78'`, `'Acct 12345 1:23'`) is accepted under ADR-0129 as a deliberate-insider encoding. Recommend pinning it as `false` cases and noting it in the amendment.
- **DL-1328**: Fix the stale migration numbers in packages/db/AGENTS.md, mailbox-oauth-hardening.db.test.ts:412 and the search-path.db.test.ts comment (0101 should be 0102). Documentation only.
