---
id: RQ-0252
title: Rendering the invoice PDF outside its outbox delivery transaction — exactly-once, fairness and the worker pool with a split transaction
status: answered
opened: 2026-12-21
resolved: 2026-12-21
opened_by: claude
linked_tasks: [T-0438, T-0390, T-0393]
linked_adrs: [ADR-0136, ADR-0008]
superseded_by:
---

# RQ-0252 — Render outside the delivery transaction

## Question

T-0438 follows RQ-0249's first residual risk and DL-1572's deferred alternative: `documents.invoice_pdf`
renders inside its outbox delivery transaction, so each of the two render slots can hold a pooled
connection, in an open transaction, for up to the 30 s render timeout (the worker pool grew from 4 to
6 for it). The card asks to load the document in one tenant transaction, render with no
transaction, and store the rendition and the inbox row in a second one.

- **Q1** What do the outbox's inbox semantics guarantee today, and which of them depend on the effect
  and the inbox row sharing one transaction?
- **Q2** Where does the split go: in the handler (two `withTenant` calls of its own), or in the
  outbox's `deliver`?
- **Q3** Do redelivery, concurrent deliveries and a crash between render and store still give one
  stored PDF and one `documents.invoice_pdf.stored` event per request?
- **Q4** Does per-tenant render fairness (DL-1582, `localGroupConcurrency: 1`) still hold?
- **Q5** Can the pool return to 4, and is "no connection held while Chromium renders" observable in
  a test?
- **Q6** What can change between the load and the store, and does it matter?

## Sources consulted

Network note: no vendor pages were fetched; facts come from code in this repository and the pinned
libraries in `node_modules`.

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | `packages/outbox/src/deliver.ts` (`deliver`), `packages/db/migrations/0024_outbox.sql` (PK `(event_id, handler)`, `GRANT SELECT, INSERT ... TO lf_app`, RLS ENABLE+FORCE) | 2026-12-21 | repository | Per handler, one tenant transaction inserts the inbox row `ON CONFLICT DO NOTHING` and runs the handler only if the row is new; the effect and the row commit together; a concurrent second delivery blocks on the first's uncommitted row (unique index), then sees the conflict and skips. lf_app may SELECT the inbox under RLS. |
| S2 | `packages/modules/documents/src/invoice-rendition.ts` (`storeInvoiceRendition`), migration 0103 (UNIQUE `(tenant_id, company_id, document_type, document_id)`, append-only trigger) | 2026-12-21 | repository | The rendition is idempotent per invoice: an existing row is returned; a concurrent insert loses quietly (`ON CONFLICT DO NOTHING`, then read the winner). Rows are never updated or deleted. |
| S3 | `node_modules/.pnpm/kysely@0.29.7/.../driver/default-connection-provider.js`, `runtime-driver.js`; `packages/db/src/tenant.ts` (`withTenant` = `db.transaction().execute`) | 2026-12-21 | library source | Kysely acquires a pooled connection per query, or for the whole callback of `transaction().execute`, and releases it in `finally`. Code outside a `withTenant` callback holds no connection. |
| S4 | `apps/worker/src/outbox-worker.ts` (`processDelivery`, `startOutboxWorker`), pg-boss 12.37.1 `localGroupConcurrency` (RQ-0249 S1; DL-1582) | 2026-12-21 | repository + library | A pg-boss job stays `active`, and counts against the in-memory per-tenant limit, until the handler callback (`processDelivery` → `deliver`) returns. A handler error is attributed to a handler by `onHandlerError`, logged in `app.outbox_delivery_failure` and dead-lettered when `retryable === false`. |
| S5 | `packages/outbox/src/queue.ts` (`expireInSeconds: 5 * 60`), ADR-0136 (30 s render timeout) | 2026-12-21 | repository | A job running longer than 5 min is expired and retried by supervision; a render is bounded at 30 s, so a split delivery stays well inside it. |
| S6 | `apps/worker/src/main.ts` history (`git show 1482f5b5`): pool 4 before T-0390, 6 after, with the comment "two render deliveries may each hold a connection for up to the render timeout" | 2026-12-21 | repository | The only reason for 6 was the two in-transaction renders. Before T-0390 one consumer rendered inside its transaction on a pool of 4. |
| S7 | PostgreSQL `pg_stat_activity` (columns `state`, `xact_start`, `application_name`, `backend_type`), as used by the repository's db tests | 2026-12-21 | product documentation (known) | A backend in an open transaction has `xact_start` not null (`idle in transaction` between statements); a pooled idle connection is `idle` with `xact_start` null. |
| S8 | Comparable designs (product knowledge, not fetched): the "claim check" / two-phase pattern for slow side computations in outbox consumers (MassTransit and NServiceBus outbox docs describe the inbox check before the handler and the outbox commit after; Rails' Active Storage generates variants outside the request transaction and attaches them idempotently) | 2026-12-21 | secondary | Slow, pure work is done outside the database transaction and the idempotent write plus the dedupe record are committed together afterwards; a lost race only wastes the computation. |

## Findings

1. **Q1 — Exactly-once rests on the store transaction, not on rendering inside it.** The inbox row
   is the dedupe record, and what must commit atomically with it is the *effect*: the rendition row
   and the `documents.invoice_pdf.stored` event (S1). Rendering has no database effect; it is a pure
   function of the HTML (plus Chromium's non-determinism, which is why one PDF per invoice is
   stored, S2). Moving the render before the inbox transaction keeps every guarantee as long as the
   store transaction still inserts the inbox row, re-checks for an existing rendition, inserts with
   `ON CONFLICT DO NOTHING` and publishes the stored event. The load transaction writes nothing.
2. **Q2 — In `deliver`, as an optional `prepare` phase of a handler.** If the handler opened its own
   transactions it would need the raw `db` (handlers get only `trx`) and the inbox row would still be
   inserted by `deliver` around its call, so the connection would be held anyway. Instead
   `OutboxHandler` gains an optional `prepare(ctx, event)`; for such a handler `deliver` (a) checks in
   a short tenant transaction whether the inbox row already exists and skips if so, (b) calls
   `prepare` with no transaction or connection held, giving it `ctx.read(fn)` (a `withTenant`
   transaction of its own for loads), and (c) runs today's inbox transaction, passing the prepared
   value to `handle`. Handlers without `prepare` are delivered exactly as before. `prepare` must have
   no effect (reads and computation only), because it may run more than once. Errors in `prepare`
   go through `onHandlerError`, so Sync issues, retry and dead-letter rules are unchanged (S4).
3. **Q3 — One PDF and one stored event per request in every case.**
   - *Redelivery after commit:* step (a) finds the inbox row → skipped, nothing loaded or rendered.
   - *Concurrent deliveries of one request* (an expired job re-run while the first still runs, or
     a Sync-issue retry job): both may pass (a) and render; the first store commits; the second's
     inbox insert blocks on the first's row, then conflicts and skips, discarding its PDF (S1). One
     rendition, one stored event; the cost is one wasted render.
   - *Crash between render and store:* nothing was committed; the job is retried (failed attempt or
     expiry, S5) and renders again; the second attempt stores.
   - *Two different request events for one invoice:* each has its own inbox row; the second finds the
     rendition at load (`prepare` returns it without rendering) or, if it raced, loses the insert and
     publishes the winner's id (S2), as today.
4. **Q4 — Fairness unchanged.** The whole split delivery runs inside the pg-boss job callback, so the
   job is active and counted by `localGroupConcurrency: 1` from fetch to completion (S4). Nothing in
   the fetch or settlement changes.
5. **Q5 — The pool returns to 4.** During the render no Kysely callback is running, so no pooled
   connection is checked out (S3); each render slot holds a connection only for the inbox check, the
   load (milliseconds) and the store. The pool's peak need is back to the pre-T-0390 shape (S6): the
   `outbox.deliver` consumer, the two render slots' short loads/stores, the sync-issue worker and the
   daily/batch jobs, which pg-boss runs one job at a time each. A short wait for a connection is
   harmless, unlike the 30 s holds that motivated 6. *Observable:* a db test with a renderer that
   blocks until the test lets it go asserts, while it is blocked, that the pool has no checked-out
   client (`totalCount - idleCount == 0`) and that `pg_stat_activity` shows no backend of the test
   database in a transaction other than the probe's own (S7).
6. **Q6 — What can change between load and store.** The invoice is posted and immutable; the
   invoice settings (logo, footer) or the remittance account could change in the render window
   (≤ 30 s). The PDF then reflects the settings as they were at load, which is the same outcome as a
   change committed a moment after an in-transaction render. Not material; recorded only.

## Conclusion

Answered. Decisions: DL-1603 (optional `prepare` phase in `deliver`; the PDF handler loads and
renders there and stores in the inbox transaction), DL-1604 (worker pool back to 4), DL-1605
(ADR-0136 amendment 5 records that the accepted trade-off is removed). No migration, no new
dependency.

## Residual risks and follow-ups

- A concurrent delivery of one request can render twice (one PDF discarded). Rare (expiry or a
  retry racing a slow first attempt); bounded by the render timeout and the size cap.
- T-0393 (separate renderer container) is unaffected: the same handler runs wherever `outbox.render`
  is consumed; its cross-container fairness item (ADR-0136 amendment 4) stands.
