---
id: RQ-0220
title: Can the functions pg-boss installs into schema pgboss pin search_path, and does the pin survive pg-boss restarts and upgrades?
status: answered
opened: 2026-12-06
resolved: 2026-12-06
opened_by: claude
linked_tasks: [T-0330]
linked_adrs: [ADR-0008, ADR-0106]
superseded_by:
---

# RQ-0220 — search_path for the pgboss functions; restarts and upgrades

## Question

- **Q1.** pg-boss 12.37.1 creates `pgboss.job_now`, `job_table_format`, `job_table_run`,
  `job_table_run_async`, `create_queue` and `delete_queue` without a `search_path`
  (T-0323 security review LOW-2, DL-1326). When does pg-boss create or re-create these functions:
  on every start, only on install, or also on upgrade? Would a pin set after install be lost?
- **Q2.** Does pinning `search_path = pg_catalog, pg_temp` change what these functions do, or
  make pg-boss report schema drift?
- **Q3.** What does a pin cost, in particular for `job_now()`, which pg-boss calls in its hot
  queries?
- **Q4.** Pin them (and where), or record pgboss as an exception? Which option stays correct
  across pg-boss restarts and upgrades?

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | pg-boss 12.37.1 `dist/contractor.js` `start()` (node_modules/.pnpm/pg-boss@12.37.1*/) | 2026-12-06 | source code | `if (installed) { const version = await this.schemaVersion(); if (version !== null && schemaVersion > version) { await this.migrate(version); } } else { … await this.create(); }`. With the schema current (package.json `pgboss.schema` 45), start runs no DDL. `start()` is only called when the instance has `migrate: true`. |
| S2 | pg-boss 12.37.1 `dist/plans.js` lines 275-283, 722-735, 738-760, 766-806, 993-1100, 1108-1125 | 2026-12-06 | source code | The six functions are created with `CREATE FUNCTION`, no SET clause, SECURITY INVOKER. Every relation is written `${schema}.x`; dynamic SQL in `create_queue`/`delete_queue` uses `format('… ${schema}.%I …')`. Unqualified names are functions (`format`, `regexp_replace`, `sha224`, `encode`, `COALESCE`) and casts to built-in types (`::int`, `::bool`, `::bytea`, `jsonb`, `text`). `job_now()` is `LANGUAGE sql STABLE` with body `SELECT pg_catalog.now();`. |
| S3 | pg-boss 12.37.1 `dist/migrationStore.js` lines 167-1237 (`CREATE OR REPLACE FUNCTION ${schema}.create_queue`, 12 versions), 1366/1380 (`job_table_format`), 1458/1502 (`job_table_run_async`, `job_table_run`), 1556-1558 and 1986 (`DROP FUNCTION`), 1970 (`CREATE OR REPLACE FUNCTION ${schema}.job_now()`) | 2026-12-06 | source code | Upgrades re-create the functions with `CREATE OR REPLACE` or `DROP` + `CREATE`, again with no SET clause. |
| S4 | PostgreSQL 16/17 docs, CREATE FUNCTION (https://www.postgresql.org/docs/16/sql-createfunction.html) | 2026-12-06 | primary (vendor doc) | "When CREATE OR REPLACE FUNCTION is used to replace an existing function, the ownership and permissions of the function do not change. All other function properties are assigned the values specified or implied in the command." A SET clause added with ALTER FUNCTION is therefore lost on the next CREATE OR REPLACE; the SS-PLAT-291 upgrade test reproduces this (`search_path=(caller)` after the replace). |
| S5 | pg-boss 12.37.1 `dist/drifter.js` `computeFunctionDrift`, `extractFunctionBody` (lines 160-176, 280-298) | 2026-12-06 | source code | Drift detection compares only the dollar-quoted body (whitespace-normalised) of each expected function. `ALTER … SET search_path` does not change the body, so pinned functions are not reported as drift. |
| S6 | pg-boss 12.37.1 `dist/clock.js` lines 133-161, `dist/cli.js` lines 402-410, 525 | 2026-12-06 | source code | A `TestClock` (tests only) and the CLI's leftover-override repair re-create `job_now()` with `CREATE OR REPLACE`. Neither runs in a LedgerForce production process. |
| S7 | Project: `packages/outbox/src/queue.ts` (`runtimeBossOptions` migrate: false; `ownerBossOptions` migrate: true), `apps/worker/src/queue-admin.ts` (`installQueue` uses owner options; `startMaintenance` passes migrate: false), `apps/worker/src/setup/setup.ts:154` and `cli/install-queue.ts` (both call `installQueue`), `0024_outbox.sql:11-18` | 2026-12-06 | project code | The only production path that can install or upgrade pg-boss is `installQueue`, run as lf_migrator at every deploy right after the SQL migrations. API, worker (lf_app) and the scheduler never migrate. |
| S8 | PostgreSQL 17 `src/backend/optimizer/util/clauses.c` `inline_function` (RQ-0217 S4) | 2026-12-06 | source code | A SQL function with a non-null `proconfig` is never inlined. |
| S9 | Experiment: `apps/worker` throw-away database, `installQueue`, 200,000 rows in `pgboss.job_common`, `EXPLAIN (ANALYZE) SELECT count(*) FROM pgboss.job WHERE start_after < pgboss.job_now() AND created_on < pgboss.job_now()` with `job_now()` pinned, then reset (`.agent/evidence/T-0330/rq-0220-job-now-inlining.txt`) | 2026-12-06 | experiment | Pinned: filter keeps `pgboss.job_now()`, planner cost 106,449, 397-497 ms. Shipped: inlined to `now()`, cost 7,449, 28-45 ms. About 10x slower per scanned row, and the cost estimate changes plan choices. pg-boss uses `job_now()` in about 100 statements, including fetch. |
| S10 | Experiment: SS-PLAT-291 (`apps/worker/src/pgboss-search-path.db.test.ts`) | 2026-12-06 | experiment | After pinning `pg_catalog, pg_temp`: partitioned queues of every policy (standard, short, singleton, stately, exclusive, key_strict_fifo) are created; send, fetch and complete work as lf_app; `deleteQueue` drops the partitions. A restart with `migrate: true` keeps the pins; a `CREATE OR REPLACE` removes them and the next `installQueue` restores them. |
| S11 | Supabase splinter lint `0011_function_search_path_mutable` (RQ-0217 S6) | 2026-12-06 | comparable open-source system | Flags every non-extension function without a pinned `search_path`. It skips only extension-owned functions, which pgboss's are not. |

## Findings

1. **Restarts (Q1).** pg-boss creates its functions only on first install and changes them only
   when its schema version goes up (S1, S3). A restart with the schema current, with or without
   `migrate: true`, runs no DDL, so a pin set by us survives restarts (S10).
2. **Upgrades (Q1).** An upgrade re-creates functions with `CREATE OR REPLACE` or `DROP` +
   `CREATE` and no SET clause, which resets the pin (S3, S4). A one-time pin in a SQL migration
   would be lost at the first pg-boss upgrade, and a migration cannot run before pg-boss is
   installed anyway (0024 runs first). In production only `installQueue` upgrades pg-boss (S7),
   so re-pinning at the end of `installQueue`, every deploy, closes the gap within the same
   deploy step. If an upgrade fails half-way, the functions stay unpinned until the next
   successful `installQueue`; SS-PLAT-291 detects this.
3. **Behaviour (Q2).** All relations are schema-qualified (S2), so `pg_catalog, pg_temp`
   changes no relation lookup; the only effect is that built-in type names in casts can no longer
   be shadowed from `pg_temp`, which is the point. If a future pg-boss migration ran an
   unqualified `CREATE` through the pinned `job_table_run`, it would fail loudly (the first
   schema in the path is `pg_catalog`), not create objects somewhere else. The drift report
   ignores SET clauses (S5).
4. **Cost (Q3).** For `create_queue`, `delete_queue` and the `job_table_*` helpers the pin costs
   nothing measurable (DDL-time only). For `job_now()` it stops inlining in about 100 hot
   statements and is about 10x slower per scanned row (S8, S9).
5. **Risk of leaving `job_now()` unpinned.** Its shipped body `SELECT pg_catalog.now();` names no
   relation, type or operator and calls one schema-qualified function; functions are never looked
   up in `pg_temp` (RQ-0217 S1). No `search_path` can change what it does. It is SECURITY INVOKER,
   and lf_app has no TEMPORARY privilege (SS-PLAT-280).
6. **Threat today.** All six functions are SECURITY INVOKER and lf_app cannot create temp
   objects, so shadowing would only fool the caller's own session. The pin is defence in depth,
   consistent with the rule in `packages/db/AGENTS.md`.

## Conclusion / decision

- Pin, do not exempt the schema: `installQueue` calls `pinPgBossSearchPath` after pg-boss has
  started and the queues exist. It runs `ALTER ROUTINE … SET search_path = pg_catalog, pg_temp`
  on every pgboss function whose `proconfig` is not exactly that, so functions added by a future
  pg-boss are pinned too. Idempotent; as lf_migrator, which owns them. DL-1340.
- One reasoned exception: `pgboss.job_now()`, only while it is the shipped unpinned SECURITY
  INVOKER SQL function with body exactly `SELECT pg_catalog.now();` (Findings 4-5). Any other body
  (a later pg-boss, a TestClock override) is pinned. Recorded in `packages/db/AGENTS.md`.
  DL-1341.
- SS-PLAT-291 runs the real pg-boss install in a throw-away database and asserts the rule, the
  exception (including that the planner inlines it), behaviour after pinning, restart and
  upgrade. The db-package catalog test (SS-PLAT-281) does not install pg-boss, because
  packages/db cannot depend on apps/worker. SS-PLAT-290 makes it allow only `app` and `audit`
  between `pg_catalog` and `pg_temp`. DL-1342.
- No ADR: no data-model, role, grant or dependency change; ADR-0008 (pg-boss as lf_migrator) and
  ADR-0106 are unchanged.

## Confidence

`high`: install, restart and upgrade behaviour were read in the pg-boss 12.37.1 source and
reproduced against a real install (S10); the cost was measured (S9).

## Follow-ups

- On every pg-boss version bump, SS-PLAT-291 re-checks the function list and the clock body.
  If pg-boss changes `job_now()`'s body, `installQueue` pins it and the exception test fails,
  which forces a new look at the inlining cost.

**Affects:** apps/worker (queue-admin.ts, pgboss-search-path.db.test.ts), packages/db
(search-path.db.test.ts, testing/search-path.ts, AGENTS.md).
