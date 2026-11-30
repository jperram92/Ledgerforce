---
id: RQ-0201
title: "Test connection follow-ups - keep a rotated refresh token when the request later fails, on one connection; tenant-scoped limits"
status: answered
opened: 2026-11-30
resolved: 2026-11-30
opened_by: claude
linked_tasks: [T-0265, T-0237, T-0243]
linked_adrs: [ADR-0108, ADR-0111, ADR-0105, ADR-0023]
superseded_by:
---

# RQ-0201 — Test connection: commit the re-seal early on the request's own connection; tenant-scoped limits

## Question

The re-review of the T-0237 security fixes (DL-1060) found:

- **Q1 (R1)** `MailboxLimits.hit` is keyed by the bare company UUID and runs before the RLS
  company check. A manager of another tenant who knows the UUID can use up that company's 6 Tests
  a minute. Where should the key come from, and should the limit move after the company check?
- **Q2 (R2)** Since F1 (DL-0997) Test connection re-seals a rotated refresh token on the request
  transaction. A later error (an audit failure, the 90 s idle timeout, a dropped connection)
  rolls it back. How do we make the re-seal durable before the IMAP part starts **without** a
  second pooled connection (the F1 deadlock) and without `@OwnTransactions` on a POST (ADR-0108
  allows that only for read-method routes)?
- **Q3 (R3)** The 2-per-process Test cap can be held by one tenant with two companies. What
  should the per-tenant cap be?

## Why it matters

ADR-0105 rule 6 and T-0243 keep a rotated refresh token because providers with reuse detection
may revoke the whole grant when an already-rotated token is presented again (RQ-0190 S1, S2).
F1 proved that a request transaction which waits for a second pooled connection can freeze the
API. Design §6.7 and ADR-0023 keep access checks and the request audit row central in
TenantInterceptor.

## Sources consulted

Network note (2026-11-30): documentation sites were not fetched from this session. Standards
and documentation text is cited as known to the author and marked "not fetched"; library facts
were checked in the installed source code.

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | RFC 9700 (OAuth 2.0 Security BCP) §4.14.2 refresh token rotation (not fetched; via RQ-0190 S1); RQ-0190 S2 (Auth0 reuse detection) | 2026-11-30 | primary / vendor | With rotation, the client must store the new refresh token; presenting the old one after rotation may be treated as theft and revoke the grant. |
| S2 | PostgreSQL 16/17 docs: COMMIT, BEGIN, SAVEPOINT, `set_config(..., is_local => true)`; "There is no autonomous transaction" (PL/pgSQL porting chapter: Oracle `PRAGMA AUTONOMOUS_TRANSACTION` has no direct equivalent; dblink / pg_background emulate it over a second connection) — not fetched | 2026-11-30 | primary | A session can COMMIT and BEGIN again on the same connection; SET LOCAL values end at COMMIT. A savepoint release does not make work durable: only the top-level COMMIT does. COMMIT of a transaction in the aborted state performs a ROLLBACK without raising an error. An "autonomous" sub-transaction needs another connection. |
| S3 | `node_modules/.pnpm/kysely@0.29.7/.../dist/kysely.js` `TransactionBuilder.execute`, `dialect/postgres/postgres-driver.js` | 2026-11-30 | source code | Kysely runs `begin` on one pooled connection, the callback on that connection, then `commit` (or `rollback` on a throw). Its committed / rolled-back state changes only through the driver calls, so statements on the transaction object go to the same connection in order; a raw `COMMIT; BEGIN` inside the callback leaves Kysely's final `commit` acting on the new transaction. |
| S4 | Spring `Propagation.REQUIRES_NEW` reference docs; HikariCP wiki "About Pool Sizing" (pool-locking: `pool size >= threads × (connections per thread − 1) + 1`) — as known to the author | 2026-11-30 | comparable systems | The usual "independent inner transaction" suspends the outer transaction and takes a second connection; under load this is the documented pool-locking deadlock, the F1 failure mode. |
| S5 | Django `transaction.atomic` / `non_atomic_requests` and `ATOMIC_REQUESTS`; Rails `ActiveRecord::Base.transaction` (`requires_new: true` = savepoint) — as known to the author | 2026-11-30 | comparable systems | Request-wide transactions are a framework option; a view that must make part of its work durable early opts out of the request transaction and manages its own blocks. A nested block is a savepoint, which is not durable by itself. |
| S6 | `apps/api/src/tenancy/tenant.interceptor.ts`, `tenant-tx.ts`; `packages/db/src/tenant.ts` `withTenant` | 2026-11-30 | repository | The request transaction's only local setting is `app.tenant_id` (plus the Test route's own `idle_in_transaction_session_timeout`). The interceptor writes one audit row per successful mutation at the end; `@OwnTransactions` repeats every access check per transaction. |
| S7 | OWASP Automated Threats / API Security Top 10 2023 API4 (unrestricted resource consumption) — as known to the author; GitHub, Stripe and Atlassian per-account rate limits | 2026-11-30 | standards / comparable systems | A rate-limit bucket belongs to the caller's account (tenant / token), not to an identifier the caller only names, so another account cannot drain it; costly work is also bounded per account. |

## Findings

1. **Q1.** Key both the per-minute window and the concurrency slot by **tenant + company**. The
   tenant comes from the request's verified tenant context (the interceptor's claim), never from
   the body. The limit can then stay before any work (DL-0999: counted before the company check
   and the KMS open), and another tenant only fills its own `(tenant, company)` bucket: its
   requests end in 404 at the RLS company check without touching ours (S7). Moving the limit
   after the company check would also work, but it would let 404 probes of random UUIDs run
   uncounted database work; the tenant key keeps the cheap-first order.
2. **Q2.** PostgreSQL has no autonomous transactions on one connection (S2), and every
   "independent inner transaction" design takes a second connection (S4) — the F1 deadlock. A
   savepoint release is not durable (S2, S5). What does work on the same connection is ending the
   request transaction and starting a new one (S2, S3). Make that an **interceptor-owned commit
   point**, `TenantTx.commit(audit)`:
   - it writes an audit row for the work being committed (same shape as the request row, with the
     handler's entity), so no committed change is unaudited if the rest of the request fails;
   - it refuses when the transaction is already aborted (a probe statement first: COMMIT of an
     aborted transaction silently rolls back, S2);
   - it runs `COMMIT`, `BEGIN` and the `withTenant` start (leak check, `app.tenant_id`) on the
     same connection, then **repeats every access check** in the new transaction and publishes the
     result, as `TenantTx.run` does (ADR-0108, T-0256): a session revoked meanwhile stops the rest
     with 401 and the denial is audited;
   - it is refused on read-method routes, on `@SoD` routes (the SoD record belongs to the one
     decision) and on `@OwnTransactions` routes (no request transaction).
   This differs from `@OwnTransactions` on a POST, which ADR-0108 keeps read-only: the interceptor
   still owns the transaction, the request audit row and the access checks, and there are never
   two connections. (Corrected 2026-11-30, see the correction below: between COMMIT and BEGIN the
   connection is briefly outside a transaction; the batch makes that gap unreachable.) `testBillsMailbox` calls a `commit` hook
   right after a successful re-seal (savepoint released), before any IMAP connection. The Test
   route re-sets its local idle timeout after the commit (it ends with the old transaction, S2).
   A failed re-seal is still rolled back to the savepoint and flagged in the request transaction
   (unchanged; the flag is written and the request returns `token_rotation_failed` before IMAP).
3. **Q3.** One Test per tenant at a time (which implies one per company), the process cap of 2
   unchanged. A Test is an operator action that takes seconds; nothing needs two at once for one
   tenant, and two tenants can each still run one (S7). The existing F1 HTTP test changes from
   "2 of 6 run (one per company)" to "1 of 6 for one tenant"; a second tenant shows the process
   cap of 2 is still used.

## Conclusion

Implement findings 1–3 in T-0265: tenant-scoped `MailboxLimits` keys and slots, a per-tenant
concurrency cap of 1, and `TenantTx.commit(audit)` used by Test connection after a successful
re-seal. No migration, no new dependency. The commit point changes the "one transaction per
request" rule of design §6.7 for routes that call it, so it is recorded in **ADR-0119**
(category security, accepted by the building agent under DL-0691; independent security review in
T-0265's review step). Decisions DL-1090..DL-1093.

## Correction (2026-11-30, security review r15)

The independent review r15 (L1) showed that the first build sent the probe, COMMIT, BEGIN and the
tenant as four separate round trips: a statement issued concurrently on the same `trx` could run
between COMMIT and BEGIN (autocommit, no tenant: RLS denies, but it would commit on its own) or
between BEGIN and `set_config`. The earlier wording "never a moment without a transaction" was
therefore not literally true. Fix (DL-1095): one simple-protocol batch
`SELECT 1; COMMIT; BEGIN; DO … leak guard …; SELECT set_config(…, true)` — PostgreSQL runs a
batch's statements back to back on that connection and stops at the first error (S2), and
node-postgres sends one query at a time per connection, so nothing can be queued in between. COMMIT
also silently ends any open savepoint; the commit point now refuses while one is open (DL-1095).
Review M1: the commit point is offered only on routes that declare `@CommitPoint`, checked at
start-up and pinned by an allow-list test (DL-1094).

## Follow-ups

- None planned. Retrying the Test-path re-seal like the poller (ADR-0108 rule 4) would be a new
  card if wanted.
