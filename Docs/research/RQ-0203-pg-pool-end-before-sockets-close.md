---
id: RQ-0203
title: Why does the restore-drill db test sometimes end with an unhandled 57P01 on an idle pooled client, and what is the correct fix?
status: resolved
opened: 2026-11-30
resolved: 2026-11-30
opened_by: claude
linked_tasks: [T-0247, T-0143, T-0244]
linked_adrs: [ADR-0101]
superseded_by:
---

# RQ-0203 — pg-pool's end() resolves before its connections are closed

## Question

`packages/ledger/src/ops/restore-drill.db.test.ts` passes every test but, about once in five runs
(T-0244 evidence `.agent/evidence/T-0244/flake-restore-drill-57P01.txt`), Vitest reports an
uncaught `error: terminating connection due to administrator command` (57P01) from a pooled `pg`
client. Which client receives it, why is it uncaught, and what fix removes the cause instead of
hiding the error?

## Sources consulted

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | `.agent/evidence/T-0244/flake-restore-drill-57P01.txt` | 2026-11-30 | evidence | The client has `_poolUseCount: 1` and a `release` function (pooled), `database: 'postgres'`, port 41307 (not the shared test server on 42597, so the file's throw-away target cluster), `_ending: true` (end() already called), one anonymous `error` listener, and the error object carries `client` (set only by pg-pool's idle listener). |
| S2 | `node_modules/.pnpm/pg-pool@3.14.0_pg@8.23.1/node_modules/pg-pool/index.js` lines 128–145, 172–188, 488–499 | 2026-11-30 | source code | `end()` sets `ending` and pulses the queue; the pulse calls `_remove(client)` for each idle client, which removes it from `_clients` synchronously and calls `client.end(cb)`; when `_clients` is empty it calls `_endCallback()` at once, so `end()` resolves in the same tick, before any socket closed. |
| S3 | same file lines 51–63 (`makeIdleListener`) | 2026-11-30 | source code | An idle client's `error` is handled by the idle listener: it sets `err.client`, swaps itself for an anonymous no-op listener (the one seen in S1), removes the client and calls `pool.emit('error', err, client)`. With no `error` listener on the pool, `EventEmitter.emit('error')` throws, i.e. an uncaught exception. `_remove` does not detach the idle listener, so a client being closed by `end()` still routes its errors there. |
| S4 | `node_modules/.pnpm/pg@8.23.1/node_modules/pg/lib/client.js` `end()` (lines 798–835), `_handleErrorMessage` (426–435) | 2026-11-30 | source code | `Client.end()` writes Terminate and resolves (or calls back) only on the connection's `end` event; an ErrorResponse with no active query is emitted as the client's `error` event. |
| S5 | PostgreSQL 17 docs, "Server shutdown" (`pg_ctl stop -m fast`: SIGTERM to every backend, open sessions are terminated) and error code table (57P01 `admin_shutdown`) — https://www.postgresql.org/docs/17/server-shutdown.html, https://www.postgresql.org/docs/17/errcodes-appendix.html | 2026-11-30 | official docs | A backend that has not yet processed the client's Terminate when SIGTERM arrives sends FATAL 57P01 before exiting. |
| S6 | `packages/db/src/testing/start-test-database.ts` `stop()`; restore-drill test `withSu()`/`databaseExists()` and `afterAll` | 2026-11-30 | source code | The test's only pooled connections to the target's `postgres` database are `withSu(targetUrl())` (createDb, pool of 1, `await db.destroy()`); `afterAll` stops the target with `pg_ctl stop -m fast` shortly after the last one. |
| S7 | Reproduction `.agent/evidence/T-0247/race-reproduction.txt` | 2026-11-30 | experiment | Holding the backend (SIGSTOP) so it has not read Terminate when `db.destroy()` is called, then SIGTERM + SIGCONT (as fast shutdown would): on the base commit `destroy()` resolved while the session was open 5/5 times and each run ended with an uncaught 57P01 identical to S1; with the fix 0/5 and 0 uncaught. |

## Findings

1. **The client** is the `withSu(targetUrl())` pool (S1, S6): pooled, superuser, database
   `postgres`, on the throw-away target cluster, already told to end.
2. **Root cause.** `await db.destroy()` (Kysely → `pg.Pool.end()`) returns before the connection
   is closed (S2). Under CPU load the backend has not yet read Terminate when `afterAll` stops the
   cluster; fast shutdown terminates it with 57P01 (S5), pg emits it on the client (S4), pg-pool's
   idle listener re-emits it on the pool (S3), and the pool has no `error` listener → uncaught.
   The same window exists in production: `runRestoreDrill` destroys its pool and then drops the
   database (the comment there already noticed "sessions that are already closing"), and a
   `DROP DATABASE ... WITH (FORCE)` would terminate them the same way.
3. **Correct fix:** make "pool closed" mean closed. LedgerForce creates its pools through
   `createDb` (and the test harness's admin pool); a `createPool` whose `end()` additionally waits
   for every client's `end` event closes the window at the source, for tests and the drill alike.
   While `end()` is closing them, an error on one of its own connections is the expected outcome
   (the session is being discarded) and is ignored; idle-connection errors outside `end()` keep
   pg-pool's behaviour (reach the pool's `error` event, throw if nobody listens), so nothing is
   swallowed.
4. **Rejected:** a global `process.on('uncaughtException')` or a blanket pool `error` listener
   (hides real failures, brief forbids it); a sleep before `target.stop()` (narrows, does not
   close, the race); `-m smart` shutdown (waits for clients but leaves the race for the drop
   path); only patching the test (the drill code has the same window).

## Conclusion

Root cause is pg-pool resolving `end()` before its sockets close, plus pg-pool turning a closing
client's 57P01 into an unhandled pool `error`. Fix: `createPool` in `@ledgerforce/db` (used by
`createDb` and the test harness) whose `end()` waits for every connection to close and treats an
error on a connection it is closing as expected. Production pools created elsewhere
(`apps/api/src/app.ts`, `apps/worker/src/cli/scheduler.ts`) and the general question of an idle
pool error outside shutdown are follow-up card T-0275. Decision DL-1110.
