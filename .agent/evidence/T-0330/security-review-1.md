# Security review: T-0330 (pgboss function search_path; stricter middle-schema rule)

- Reviewer: claude (independent security-reviewer, read-only), 2026-12-07
- Tree: branch claude/loving-lovelace-nozqpk at fd46516 (T-0330 merged in 23f5fe2)
- Scope: packages/db/src/testing/search-path.ts, packages/db/src/search-path.db.test.ts,
  apps/worker/src/queue-admin.ts, apps/worker/src/pgboss-search-path.db.test.ts,
  packages/db/AGENTS.md, RQ-0220, DL-1340..1342, source findings LOW-1/LOW-2 (T-0323 review)

## Verdict: PASS (no blocking findings; 1 LOW, 5 INFO)

## Commands run

| Command | Result |
|---|---|
| `npx vitest run --project db packages/db/src/search-path.db.test.ts` | 1 file, 9/9 passed |
| `npx vitest run --project db apps/worker/src/pgboss-search-path.db.test.ts` | 1 file, 5/5 passed |
| `pnpm audit --prod` | No known vulnerabilities found |
| `git diff 625b371 23f5fe2 -- '**/package.json' pnpm-lock.yaml` | empty (no dependency change) |
| `grep -rhoi "SET search_path *= *..." packages/db/migrations \| sort \| uniq -c` | 152x `pg_catalog, pg_temp`; 1x `pg_catalog, app, pg_temp`; 1x `pg_catalog, app` (0083, re-pinned by 0102:41) |
| `grep CREATE EXTENSION / CREATE SCHEMA` in migrations + bootstrap | schemas app, audit, pgboss only; no extensions |
| Scratch PG 16 cluster (scratchpad, stopped afterwards): probes below | see Q1 and INFO-3 |

Scratch probes (UTF8 database):
- `regexp_replace(E'SELECT pg_catalog.now();','\s+',' ','g')` collapses to the exempt body (t); NBSP does not (f); VT/FF do (t).
- `CREATE FUNCTION ... AS E'SELECT pg_catalog.now();'` -> syntax error; `E'SELECT\u000bpg_catalog.now();'` -> syntax error at body validation. A body that only normalises to the exempt text cannot be a different valid statement.
- `'pgboss.f(text)'::regprocedure::text` -> `pgboss.f(text)` by default, `f(text)` when pgboss is on the session search_path.

## Checks

| # | Check | Verdict | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass (n/a) | No new tables. pgboss tables carry no tenant data (0024_outbox.sql:11-18, DL-0153). |
| 2 | Roles | pass | installQueue asserts `current_user = 'lf_migrator'` (queue-admin.ts:19-30, 95) before pg-boss start and pin; lf_migrator owns schema pgboss (0024:79) and every function pg-boss creates, so ALTER ROUTINE has the ownership it needs. lf_app: USAGE + table DML only on pgboss, no CREATE, NOINHERIT, no TEMPORARY (bootstrap 01:30, 02:63-71). |
| 3 | Money movement controls | pass (n/a) | Not touched. |
| 4 | Secrets | pass | None in diff/evidence; no `.env*` reads. |
| 5 | Input/transport | pass (n/a) | Not touched. |
| 6 | Ledger | pass (n/a) | No ledger writes; no UPDATE/DELETE paths added. |
| 7 | Dependencies | pass | No dependency change; `pnpm audit --prod` clean. |
| 8 | Logs | pass | Only fixed messages; no PII. |
| S1 | job_now exception cannot be abused | pass | See Q1. |
| S2 | Pin failure is loud, not silent | pass with LOW-1 / INFO-1 | See Q2. |
| S3 | Pinning keeps every pg-boss function working | pass with INFO-2 | See Q3. |
| S4 | Stricter middle rule correct for every existing function | pass | SS-PLAT-281 green over the whole migrated catalog (>150 functions) with the new rule; the only non-default path `pg_catalog, app, pg_temp` (0102:41) is allowed; lf_app has no CREATE on app/audit/pg_catalog (SS-PLAT-290). Quoted/upper-case spellings fail safe (flagged unsafe). |
| S5 | Other schemas with functions ignored by the catalog test | pass | Test scans every schema except pg_catalog, information_schema and `pg\_%` (search-path.db.test.ts:118-123); no extensions are installed; public holds only schema_migrations and CREATE is revoked from PUBLIC (bootstrap 02:69-71). pgboss is empty in the db test DB and covered by SS-PLAT-291 instead (strict `[]` middle list). |

## Questions asked by the caller

**Q1. Can the job_now exception be abused?** No.
- The exemption (queue-admin.ts:76-78; mirrored in the test at pgboss-search-path.db.test.ts:42-44) needs ALL of: name `job_now`, 0 args, schema pgboss, `LANGUAGE sql`, SECURITY INVOKER, `proconfig IS NULL`, and whitespace-collapsed `prosrc` exactly equal (case-sensitive) to `SELECT pg_catalog.now();`. Any comment, case change, extra token, SET clause, SECURITY DEFINER or other language falls through to pinning.
- Whitespace normalisation only maps bodies whose sole difference is the separator between `SELECT` and `pg_catalog` (and leading/trailing space). ASCII whitespace variants are semantically identical; Unicode spaces that `\s` matches are not SQL whitespace and produce a syntax error at CREATE (probed). With `check_function_bodies = off` an owner could store such a body, but it only errors at runtime (no redirection), and only the owner can do it.
- The body resolves nothing through search_path: one schema-qualified function, no relation/type/operator; functions are never looked up in pg_temp. Inlining resolves to the same OID.
- Who can replace it: only the owner (lf_migrator) or a superuser (CREATE OR REPLACE needs ownership). lf_app has no CREATE on pgboss and no membership in lf_migrator. An attacker with lf_migrator already owns the whole schema, so the exception adds nothing to that threat.

**Q2. Who runs installQueue, with which role; does a failure leave functions unpinned silently?**
- Callers: `apps/worker/src/cli/install-queue.ts:13` (deploy step, `pnpm --filter @ledgerforce/worker install-queue`) and `apps/worker/src/setup/setup.ts:154`. Both run as lf_migrator, enforced by `assertOwnerRole`. The ALTER needs ownership; lf_migrator has it. If a function were owned by another role (e.g. a manual repair as postgres), ALTER fails 42501, installQueue rejects, the CLI exits non-zero (top-level await) and setup aborts. Not silent.
- Gaps: see LOW-1, INFO-1, INFO-4.

**Q3. Does pinning break pg-boss functions relying on unqualified names?** No, by source reading and test. In pg-boss 12.37.1 plans.js:722-806, 993-1100 every relation is `${schema}.x`; unqualified names are pg_catalog functions (`format`, `regexp_replace`, `sha224`, `encode`) and built-in types. Index DDL run through job_table_format/create_queue names the table as `pgboss.%I`, so indexes land in the table's schema; any unqualified CREATE would target pg_catalog and fail loudly, never land elsewhere. send/fetch/complete do not call the pinned functions (only job_now, which is unpinned/inlined). SS-PLAT-291 exercises create_queue/delete_queue for all policies with partition: true, plus a forced upgrade of job_table_format. See INFO-2 for the non-partitioned path.

## Findings (ranked)

### LOW-1 — No production detection when pins are lost between deploys
- Where: apps/worker/src/queue-admin.ts:94-105 (pins only at install); apps/worker/src/pgboss-search-path.db.test.ts (CI only).
- Scenario: an operator runs pg-boss's CLI repair (re-creates `job_now()`, RQ-0220 S6), an out-of-band pg-boss upgrade, or a harness with TestClock against a real database. These run CREATE OR REPLACE and reset proconfig. The functions stay unpinned until the next `install-queue`, and nothing in the running system reports it.
- Impact today: low. All pgboss functions are SECURITY INVOKER and lf_app has no TEMPORARY, so a shadow could only fool a session that can already create temp objects (lf_migrator/superuser). The pin is defence in depth.
- Suggestion: a read-only readiness or startup check in the worker/maintenance process (pg_proc is readable by lf_app) that logs or alerts when any pgboss function fails `unsafeSearchPath(path, [])` outside the job_now exception. Or add the same query to the post-deploy smoke.

### INFO-1 — The pin loop is not atomic
- Where: queue-admin.ts:83-86. Each ALTER autocommits. If the k-th ALTER fails, functions 1..k-1 are pinned and the rest are not. The error still propagates (deploy fails), so this is not silent. Wrapping the loop in BEGIN/COMMIT would make the outcome all-or-nothing.

### INFO-2 — Pinned non-partitioned create_queue path is not exercised by a test
- Where: pgboss-search-path.db.test.ts:107-120 uses `partition: true` only. Production queues (installJobQueues, security-notices.ts:35, outbox) are non-partitioned, and on first install they are created before the pin. The non-partitioned branch is an INSERT with qualified names and built-in casts, so it is safe by reading. Adding one `partition: false` queue created after installQueue would cover it.

### INFO-3 — regprocedure text drops the schema when pgboss is on lf_migrator's search_path
- Where: queue-admin.ts:71, 85. `oid::regprocedure::text` is qualified only when the function is not visible on the session path (probed: `f(text)` vs `pgboss.f(text)`). Resolution stays consistent (regprocedure omits the schema only when the bare name resolves to the same OID), so this is safe. For robustness, build the name with `format('%I.%I(%s)', nspname, proname, pg_get_function_identity_arguments(oid))` or run `SET search_path = pg_catalog, pg_temp` on that connection first.

### INFO-4 — An install failure before the pin leaves upgraded functions unpinned until the next successful run
- Where: queue-admin.ts:96-104. If boss.start() or queue creation throws after pg-boss re-created functions, the `finally` stops boss and the pin never runs. The deploy fails loudly and RQ-0220 finding 2 records this. Optionally pin in a `finally` (best-effort) as well.

### INFO-5 (pre-existing, out of T-0330 scope) — PUBLIC EXECUTE on pgboss functions
- pg-boss functions keep the default PUBLIC EXECUTE. lf_app can call `pgboss.delete_queue`/`job_table_run`. They are SECURITY INVOKER, so lf_app gets no more than its existing table DML grants (0024:83-86). DROP/CREATE paths fail for lack of ownership. Nothing new; noted for ADR-0008 follow-up only.

## Draft decision-log entries (report only; not written)

- DL-1380 — Security review of T-0330: PASS. The job_now exemption is exact, owner-only and not abusable; pins are applied as owner and failures abort the deploy.
- DL-1381 — Follow-up (LOW-1): add a runtime or post-deploy check that every pgboss function except the shipped clock pins `pg_catalog, pg_temp`. Candidate card.
- DL-1382 — Hardening (INFO-1/2/3): run the pin loop in one transaction, build names via `%I.%I(identity args)`, and add a non-partitioned queue to SS-PLAT-291.
