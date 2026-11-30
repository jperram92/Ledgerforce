---
adr: 0119
title: "Request commit point on the request's own connection; tenant-scoped Test connection limits"
status: Accepted
date: 2026-11-30
author: claude
category: security
human_gate: yes (delegated, DL-0691)
supersedes: none
superseded_by: none
---

# ADR-0119: Request commit point; tenant-scoped Test connection limits

## Status

Accepted 2026-11-30 by the building agent under the product owner's standing instruction DL-0691
(security decisions delegated if backed by research, a decision-log entry, tests and an
independent security review). Research: RQ-0201. Decisions: DL-1090..DL-1093. The independent
security review is part of T-0265's cross-provider review step and is still pending.

Amends design §6.7 / TenantInterceptor ("one tenant transaction per request") for handlers that
call the commit point. Amends ADR-0111's addendum item 1 (caps) and item 2 (limit keys). ADR-0108
is unchanged: `@OwnTransactions` stays read-only.

## Context and problem statement

The re-review of the T-0237 fixes (DL-1060) found:
- **R1:** the per-company Test and save limits are keyed by the bare company UUID and counted
  before the RLS company check, so another tenant's manager can use them up.
- **R2:** since DL-0997 a rotated refresh token is re-sealed on the request transaction; any later
  failure (audit row, idle timeout, lost connection) rolls it back, and the next refresh presents
  the old token, which a provider with reuse detection may punish by revoking the grant
  (ADR-0105 rule 6, T-0243).
- **R3:** one tenant with two companies can hold both process-wide Test slots.

## Decision drivers

- Never take a second pooled connection while holding one (review r13 F1; RQ-0201 S4).
- Access checks and audit rows stay central in TenantInterceptor (ADR-0023, design §6.8).
- A committed change always has an audit row.
- A limit bucket belongs to the caller's verified account (RQ-0201 S7).

## Considered options (R2)

1. **An interceptor-owned commit point on the same connection (chosen).**
2. `@OwnTransactions` on the POST. Rejected: ADR-0108 limits it to read-method routes because the
   handler would own its audit row and transactions; T-0256's bootstrap check enforces that.
3. A short own transaction for the re-seal on another pooled connection (Spring `REQUIRES_NEW`
   style). Rejected: it is the F1 deadlock (RQ-0201 S4).
4. A savepoint only. Rejected: a released savepoint is not durable (RQ-0201 S2).

## Decision outcome

1. **`TenantTx.commit(audit)`** (`apps/api/src/tenancy/tenant-tx.ts`, provided by
   TenantInterceptor on a request transaction):
   - writes an audit row for the work it commits (action `METHOD route`, the given entity,
     before/after), in the transaction it commits;
   - calls `commitAndContinue(trx, tenantId)` (`packages/db/src/tenant.ts`): a probe statement
     (an aborted transaction fails here, nothing is committed), `COMMIT`, `BEGIN`, then the
     `withTenant` start (leak guard, local `app.tenant_id`) — all on the same connection, so the
     handler's `TenantTx.get()` object stays valid and Kysely's final commit or rollback acts on
     the new transaction;
   - repeats every access check (session/token, MFA, permission, step-up) in the new transaction
     and publishes the result like `TenantTx.run`; a refusal stops the request, which then rolls
     back to the commit point and is audited by the denial path;
   - is available only on mutating routes without `@SoD` that have a request transaction; on a
     read-method route, an `@SoD` route or an `@OwnTransactions` route it throws and commits
     nothing.
   The request's normal audit row is still written at the end of a successful request.
   Transaction-local settings other than the tenant end at the commit; the caller re-sets any it
   needs.
2. **Test connection** passes `commit` to `testBillsMailbox`, which calls it right after a
   successful re-seal (savepoint released) and before any IMAP connection. The audit row is
   `bill_inbox_mailbox` / `{refresh_token_rotated: true}` (never the token). The route re-sets its
   90 s idle timeout after the commit. A failed re-seal is unchanged (savepoint rollback and the
   flag, in the request transaction, no IMAP).
3. **Limits are tenant-scoped.** Test and save windows are keyed by (verified tenant, company);
   the tenant comes from the interceptor's claim (`TenantTx.tenantId()`), never from the body.
   The limit still runs before any work.
4. **One Test per tenant at a time**, at most 2 per API process (unchanged), so one tenant cannot
   hold the process cap.

### Consequences

- Good: a rotated refresh token survives any later failure of the Test request; no second
  connection; the committed part is audited; another tenant cannot drain a company's limits or
  the Test slots.
- Bad: a request that uses the commit point is no longer all-or-nothing; each use must be
  justified (here: a secret the provider has already replaced). Two audit rows for a successful
  Test that rotated the token.
- Follow-ups: none. Another handler using the commit point must cite this ADR.

## Validation

- `apps/api/src/tenancy/commit-point.db.test.ts` (SS-PLAT-222, pool of one connection): work
  before the commit point stays when the handler then throws, with its audit row; the rest rolls
  back; same backend and tenant context afterwards; a stale step-up at the commit point is 401
  and the rest does not run; refused on GET, on `@SoD` and on an aborted transaction.
- `packages/db/src/tenant-context.db.test.ts` (SS-PLAT-222): `commitAndContinue` keeps the work,
  keeps the backend and the tenant, leaks nothing to the next user, refuses an aborted
  transaction.
- `apps/api/src/ap/bills-mailbox.db.test.ts`: SS-PLAT-222 (the request's final audit row fails
  after the re-seal: the next refresh presents the rotated token; audit row without the token),
  SS-PLAT-221 (another tenant's Tests and saves naming the company are 404 and do not use up
  its window), SS-PLAT-223 (a second Test of the same tenant is 429 while another tenant runs;
  the parallel stalled-server test runs one per tenant).
- `apps/api/src/ap/mailbox-limits.test.ts`: SS-PLAT-221 and SS-PLAT-223 unit cases.

## Links

RQ-0201, RQ-0190, RQ-0193, ADR-0105, ADR-0108, ADR-0111, ADR-0023, DL-0997, DL-0999, DL-1060,
DL-1090..DL-1093.

## Addendum 2026-11-30 — security review r15 fixes (status unchanged)

The independent security review r15 failed T-0265 on one Medium finding (M1) and listed Low
findings. Decided under DL-0691 (DL-1094..DL-1098); this strengthens rule 1 above.

1. **M1 — the commit point is allow-listed.** `TenantTx.commit` is offered only on a handler that
   declares `@CommitPoint(reason)` (`apps/api/src/tenancy/commit-point.decorator.ts`), on a
   mutating method, without `@SoD`. `OwnTransactionsCheck` refuses to start the API when a mounted
   handler declares `@CommitPoint` on a GET/HEAD/OPTIONS route, with `@SoD` or with
   `@OwnTransactions` (inherited routes included). A unit test pins the allow-list to exactly
   `BillsMailboxController.test`; adding a route changes that test and so shows up in review.
   An undeclared POST calling `commit` fails with 500 and commits nothing.
2. **L1 — one batch, no open savepoint.** `commitAndContinue` sends the probe, COMMIT, BEGIN, the
   leak guard (a `DO` block raising SQLSTATE `LF001`, mapped to `TenantContextLeakError`) and
   `set_config('app.tenant_id', …, true)` as one simple-protocol batch, the tenant inlined only
   after the UUID check: no statement can run in between. The handler of a commit-point route gets
   the request transaction through a savepoint tracker (Kysely plugin following raw `SAVEPOINT`,
   `RELEASE` and `ROLLBACK TO`); `commit` is refused while a savepoint is open.
3. **L2 —** a commit-point audit row carries `after.commit_point = true`; the request's final row
   does not, so a request that failed after its commit point is recognisable.
4. **L3 —** the `@OwnTransactions` case is tested (no commit point) and refused at start-up.
5. **L4 —** the limit table never evicts a live window: expired windows are dropped first, a tenant
   holds at most 200 live windows (`maxKeysPerTenant`), and a full table makes new keys wait (429
   `rate_limited` with Retry-After) instead of resetting someone's bucket.
6. **I1 —** SS-PLAT-207 also asserts, as one list, that the four 429s are all `test_in_progress`.

Validation added: `own-transactions.check.test.ts` (allow-list, misuse, bootstrap),
`commit-point.db.test.ts` (undeclared route, @OwnTransactions, open savepoint, released
savepoints, audit mark), `tenant-context.db.test.ts` (one round trip, leak guard after commit),
`mailbox-limits.test.ts` (no live eviction, per-tenant cap), `bills-mailbox.db.test.ts`.
