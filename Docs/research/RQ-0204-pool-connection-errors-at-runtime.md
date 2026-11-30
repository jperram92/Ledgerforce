---
id: RQ-0204
title: What should a LedgerForce process do when the server drops an idle or a checked-out pooled connection?
status: resolved
opened: 2026-11-30
resolved: 2026-11-30
opened_by: claude
linked_tasks: [T-0275, T-0278, T-0247]
linked_adrs: []
superseded_by:
---

# RQ-0204 — Pool connection errors at runtime: crash and restart, or log and reconnect?

## Question

Q1. When PostgreSQL terminates a pooled connection (restart, failover, `pg_terminate_backend`,
`idle_in_transaction_session_timeout`) or the network drops it, what do pg-pool and pg do with
the error for (a) an idle connection and (b) a checked-out connection, with and without a query
running, and when is it an uncaught exception?

Q2. What should the API, the worker and the scheduler do: let the process crash so the supervisor
restarts it, or log, fail the affected request or job, and reconnect? How do the libraries we use
and comparable services handle it, and how is the outage reported to health checks?

## Why it matters

T-0275 and security review r15 F4: the API pool (`apps/api/src/app.ts`) and the scheduler pool
(`apps/worker/src/cli/scheduler.ts`) have no pool `error` listener, and nothing listens on a
checked-out client. Any database restart or failover crashes every API and scheduler process at
once, and a tenant-reachable path that ever trips the 90 s idle-in-transaction backstop of the
bills-mailbox Test connection (`bills-mailbox.controller.ts`, `TEST_IDLE_TIMEOUT`) would crash the
API (a denial of service across tenants). Design §6 (security), §7.1 (stack).

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | `node_modules/.pnpm/pg-pool@3.14.0_pg@8.23.1/node_modules/pg-pool/README.md` § Events → error | 2026-11-30 | primary (library docs) | "Emitted whenever an idle client in the pool encounters an error. This is common when your PostgreSQL server shuts down, reboots, or a network partition otherwise causes it to become unavailable while your pool has connected clients." The example attaches `pool.on('error', …)`. |
| S2 | pg-pool 3.14.0 `index.js` `makeIdleListener`, `_acquireClient`, `_release` | 2026-11-30 | source code | The idle listener removes the client and calls `pool.emit('error', err, client)` (throws with no listener). `_acquireClient` emits `'acquire'` and then `client.removeListener('error', idleListener)`; `_release` re-adds it, emits `'release'`, and removes the client when `err` is given or `!client._queryable` or `client._ending`. |
| S3 | pg 8.23.1 `lib/client.js` `_handleErrorEvent`, `_handleErrorMessage`, connection `'end'` handler | 2026-11-30 | source code | An ErrorResponse with no active query, or any socket error, goes to `_handleErrorEvent`: `_queryable = false`, every queued query is rejected, `this.emit('error', err)`. When the socket closes without `end()` having been called, the client emits `Connection terminated unexpectedly` the same way, even after a running query already received the FATAL. A query on a client that is not queryable rejects ("Client has encountered a connection error and is not queryable"). |
| S4 | Kysely 0.29.7 `dist/dialect/postgres/postgres-driver.js` | 2026-11-30 | source code | `acquireConnection` calls `pool.connect()`, `releaseConnection` calls `client.release()` with no argument; no `error` listener on the client. |
| S5 | pg-boss 12.37.1 `dist/db.js` `open()` and the transaction helper | 2026-11-30 | source code | pg-boss's own pool: `this.pool.on('error', error => this.emit('error', error))` (log-and-continue via the boss `error` event, which LedgerForce already logs in `main.ts`/`scheduler.ts`). For a checked-out transaction client it attaches `client.on('error', onClientError)`, which releases the client with the error and fails the transaction. |
| S6 | Node.js 22 `events` documentation, "Error events" (quoted from the published docs, not re-fetched here; the behaviour is reproduced by S8) | 2026-11-30 | primary (runtime docs) + experiment | "If an EventEmitter does not have at least one listener registered for the 'error' event, and an 'error' event is emitted, the error is thrown, a stack trace is printed, and the Node.js process exits." |
| S7 | `infra/compose/compose.yaml` (`restart: unless-stopped`, healthchecks), `apps/api/src/health/health.controller.ts`, worker/scheduler heartbeat in `apps/worker/src/main.ts` and `cli/scheduler.ts` | 2026-11-30 | source code | The services are restarted by compose, the API's `/health` runs `SELECT 1` and answers 503 `{db:'down'}` on failure, the worker and scheduler touch a heartbeat file only after a successful `SELECT 1`. |
| S8 | Experiment: `packages/db/src/pool-connection-errors.db.test.ts` on the T-0278 commit (no `connectionErrors` handling) and the API / scheduler tests on the old pools; RED output `.agent/evidence/T-0275/red-*.txt` | 2026-11-30 | experiment | `pg_terminate_backend` on an idle pooled backend, on a checked-out backend in an open transaction, and on a checked-out one running `pg_sleep`: each produces an uncaught `terminating connection due to administrator command` or `Connection terminated unexpectedly` (5 in the db file, 3 in the API, 1 in the scheduler heartbeat). A `pool.query('SELECT pg_sleep(30)')` terminated mid-query did not crash (see finding 2). |
| S9 | Recollection of comparable stacks (not re-fetched; the proxy refuses outbound fetches to these docs from this environment): TypeORM's Postgres driver attaches `pool.on('error', …)` and logs a warning; Prisma and SQLAlchemy (`pool_pre_ping`, invalidate-on-disconnect) discard a broken connection and reconnect on the next checkout; HikariCP evicts broken connections and fails only the statement in flight | 2026-11-30 | secondary (unverified here) | All treat a dropped connection as a per-connection failure: fail the work on it, discard it, reconnect; none terminate the process. Used only as corroboration of S1/S5; the decision rests on S1–S8. |

## Findings

1. **Idle connection (Q1a).** pg-pool emits the error on the pool after removing the client
   (S2). With no pool listener `EventEmitter` throws and the process exits (S6, S8). The library
   documentation asks applications to attach a listener because this is "common" on restart or
   partition (S1).
2. **Checked-out connection (Q1b).** pg-pool detaches its listener during checkout (S2) and
   Kysely adds none (S4). With no query running the FATAL is emitted on the client; with a query
   running the query rejects with the FATAL and then the socket close is emitted as `Connection
   terminated unexpectedly` (S3). Either is an uncaught exception today (S8). pg already marks the
   client unusable (`_queryable = false`), so release() discards it (S2, S3): no extra "mark
   broken" step is needed, only a listener. Exception: `pool.query()` (pg-pool 3.14.0 `query`,
   lines ~455-485) holds its own `client.once('error', …)` while its query runs and releases the
   client with the error, so a one-shot `pool.query` that is terminated mid-query fails cleanly
   even today (S8, scheduler heartbeat test). Every Kysely request uses `pool.connect()` and is
   therefore exposed (S4).
3. **What comparable software does (Q2).** pg-boss logs pool errors through its `error` event and
   fails the transaction of a checked-out client (S5); TypeORM, Prisma, SQLAlchemy and HikariCP
   discard the connection, fail the affected work and reconnect (S9, secondary). No source
   recommends crashing the process on a dropped connection.
4. **Crash-and-restart is worse here (inference from S7, S8).** A failover would kill every API
   and worker process at once, aborting every in-flight request and job (not only the ones on the
   dropped connections), losing the graceful-shutdown work (T-0247) and adding a restart storm on
   top of the outage. A crash also turns any tenant-reachable path that ends a session (the 90 s
   idle-in-transaction backstop) into a cross-tenant denial of service. The fail-closed property
   is kept by log-and-reconnect too: the request or job on the dropped connection fails (its
   transaction is rolled back by the server), nothing is committed half-way.
5. **Health reporting (S7).** Readiness is already a real query: `/health` answers 503 while the
   database is down and 200 once a new connection works; the worker and scheduler stop touching
   their heartbeat files while `SELECT 1` fails, so compose marks them unhealthy. A process that
   survives therefore reports the outage correctly and recovers without a restart.

## Conclusion / decision

- `createPool` gets `connectionErrors: 'throw' | 'log'`. `'throw'` (default) keeps pg-pool's
  behaviour, which T-0247's SS-PLAT-225 pins for short-lived tools and the test harness. `'log'`
  attaches a pool `error` listener (idle) and, between `'acquire'` and `'release'`, a client
  `error` listener (checked out); both log `{ code, severity, message }` at warn and nothing else.
  During end() the T-0278 shutdown listener logs at debug instead.
- Use `'log'` in every long-running process: `createDb` (worker, setup, restore drill, test app
  pool), the API pool in `createApi`, the scheduler's heartbeat pool. Both production pools move
  to `createPool`, so shutdown also drains and is bounded (T-0247, T-0278).
- No process-wide `uncaughtException` handler, no retry inside the pool: the failed request
  answers 500/503 and pg-boss retries the failed job (its own policy).
- Decisions DL-1121 (behaviour), DL-1122 (wiring). No ADR: no data model, public API or
  dependency change (design §10.6); the security property is availability, recorded in the
  review trail.

## Confidence

`high` for Q1 (library source and an executed experiment). `high` for the decision on Q2: the
library documentation (S1) and pg-boss (S5) both log-and-continue; S9 is corroboration only.

## Follow-ups

- Release / phase-gate checklist: T-0275 and T-0278 listed by the security review r15 (F1, F4).
- None new.

**Affects:** packages/db (createPool, createDb), apps/api (createApi pool), apps/worker
(scheduler heartbeat pool; worker via createDb).
