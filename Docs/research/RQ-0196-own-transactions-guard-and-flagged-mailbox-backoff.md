---
id: RQ-0196
title: "@OwnTransactions hardening - a startup check for misuse, fresh access per TenantTx.run, no nested runs, a lock-safe verifier sweep, and backing off a mailbox whose token re-seal failed"
status: answered
opened: 2026-11-29
resolved: 2026-11-29
opened_by: claude
linked_tasks: [T-0256, T-0243]
linked_adrs: [ADR-0108, ADR-0023, ADR-0016, ADR-0027, ADR-0105]
superseded_by:
---

# RQ-0196 — @OwnTransactions hardening and the flagged-mailbox backoff

## Question

Security review r13 of T-0243 (DL-0957) passed with these findings for T-0256:

- **Q1 (M1)** The rule "only read-method routes without `@SoD` may use `@OwnTransactions`" is
  checked per request and is untested. How do frameworks refuse a bad route declaration before
  traffic, and how do we find every handler in NestJS 12?
- **Q2 (L1)** `stepUpVerified()` and `scope().access` keep the values of the first check. What
  should a later `TenantTx.run` expose?
- **Q3 (L2)** ADR-0108 says "a role removed meanwhile → 403". Is that the path a session takes?
- **Q4 (L3)** A mailbox flagged `secret_rotation_failed_at` is polled again every 5 minutes with
  the old refresh token. How long should the poller wait, and how does the operator see it?
- **Q5 (L5, I2)** Can the stale-verifier sweep deadlock concurrent starts, and can a nested
  `TenantTx.run` exhaust the pool?

## Why it matters

Design §6.4–6.8: the `@OwnTransactions` guard is the only thing keeping a mutating or SoD route
from losing its request audit row, its SoD check and its single-transaction rollback. Fresh
access per transaction is the reason ADR-0108 accepted running the handler outside a transaction.
Replaying a refresh token that the provider has rotated can revoke the grant (RQ-0190 S1, S2).

## Sources consulted

Network note (2026-11-29): `www.postgresql.org` and `docs.nestjs.com` did not resolve from this
session (ENOTFOUND). Standards and documentation text is cited as known to the author and marked
"not fetched"; framework facts were checked in the installed source code.

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | `node_modules/@nestjs/core` 12.1.2 `discovery/discovery-service.d.ts`, `discovery-module.d.ts`; `@nestjs/common` `constants` (`METHOD_METADATA`), `RequestMethod` enum | 2026-11-29 | source code | `DiscoveryService.getControllers()` returns an `InstanceWrapper` per mounted controller (its `metatype` is the class); `DiscoveryModule` provides it. A route handler carries `METHOD_METADATA` (a `RequestMethod`: GET, POST, …, ALL, OPTIONS, HEAD). `OnModuleInit` hooks run in `app.init()`, which `app.listen()` calls before the HTTP server listens. |
| S2 | ASP.NET Core `ServiceProviderOptions.ValidateOnBuild` / `ValidateScopes`; Spring Boot fail-fast context start (a `BeanCreationException` stops the application); NestJS itself refuses to boot on an unresolvable provider — as known to the author | 2026-11-29 | comparable systems | Mature frameworks validate the application's wiring at start and refuse to serve, rather than fail per request; the validation is a unit-testable function over the declarations. |
| S3 | `apps/api/src/authz/routes.test.ts` (SS-PLAT-49) | 2026-11-29 | repository | The repository already walks `API_CONTROLLERS` by `METHOD_METADATA` in a static test; a runtime check over the controllers actually mounted also covers `testControllers` and future modules that are not in the list. |
| S4 | Migration 0016 trigger `user_role_revoke_sessions` (ADR-0016), `apps/api/src/auth/session.service.ts` `verify()` (epoch check), `apps/api/src/auth/api-token.service.ts` `verify()` | 2026-11-29 | repository | Any change to a user's role grants bumps `app_user.session_epoch`, so every session of that user stops verifying (401). API tokens are not epoch-bound: a token keeps working, with permissions = scopes ∩ the owner's current role permissions (ADR-0027). |
| S5 | PostgreSQL 16/17 docs §13.3.4 "Deadlocks" and SELECT "The Locking Clause" (`SKIP LOCKED`) (standard text, not fetched) | 2026-11-29 | primary | Deadlocks arise when transactions take row locks in different orders; the best defence is a consistent lock order. With `SKIP LOCKED` a row lock that cannot be taken at once is skipped, so the statement never waits for another transaction and cannot be part of a wait cycle. `FOR UPDATE` needs UPDATE privilege on the table or a column of it. |
| S6 | RFC 9700 §4.14.2 (not fetched; via RQ-0190 S1), RQ-0190 S2 (Auth0 rotation and reuse detection), RQ-0190 S3 (Microsoft returns a new refresh token on each use and does not revoke the old one) | 2026-11-29 | primary / vendor | With rotation and reuse detection, presenting an already-rotated refresh token may revoke the whole grant; Microsoft keeps the old one valid. The risk grows with each replay. |
| S7 | AWS Architecture Blog "Exponential Backoff And Jitter"; Google Cloud "Retry strategy" docs; Microsoft Graph throttling guidance — as known to the author | 2026-11-29 | comparable systems | Clients back off a failing dependency instead of retrying at the normal rate; capped retry intervals of tens of minutes to an hour are common for background sync; a human-triggered action is not backed off. |
| S8 | Node.js `AsyncLocalStorage.run` (docs as known to the author); `pg.Pool` `max` | 2026-11-29 | primary | `storage.run(store, fn)` makes `store` current for `fn` and everything it awaits, and only for that; parallel siblings each see their own store. A pooled client is held until its transaction ends, so a transaction that waits for a second pooled client can wait forever when the pool is full. |

## Findings

1. **Q1.** Keep the per-request refusal (defence in depth) and add a bootstrap check, the
   pattern of S2: an `OnModuleInit` provider walks `DiscoveryService.getControllers()` (S1) and
   throws when any handler has `@OwnTransactions` together with a route method other than GET,
   HEAD or OPTIONS (ALL counts as mutating), or with `@SoD`. `app.listen()` then rejects and the
   API never serves. The rule itself is a pure function over controller classes so that it is
   unit-tested without Nest. A controller-level `@OwnTransactions` stays ignored (the decorator
   is typed `MethodDecorator`; the interceptor reads the handler only), so it is neither an
   error nor an opt-in; a test pins that it gets the normal single transaction.
2. **Q2.** Each `TenantTx.run` already repeats every check; it should also publish what it found.
   `run` replaces the request's `access` (user and permissions) and `stepUpVerified` with the
   result of its own `authorize()` before `fn` runs, so `requirePermission` and
   `stepUpVerified()` inside and after the run reflect that transaction's check.
3. **Q3.** For a session, a role removed meanwhile is a **401**, not a 403: the role-change
   trigger revokes all of the user's sessions (S4), and the next run's `claim.verify` refuses
   the session. The bills-mailbox callback needs a session (it is bound to the starting
   session), so its test expects 401, no mailbox, and the request consumed. The 403 branch of a
   run is reached by an API token whose owner lost the role (S4); a test route covers it: 403
   `forbidden`, one `permission_denied` audit row from the denial path, `fn` not run.
4. **Q4.** The flag means "the provider gave us a new refresh token we could not store", so the
   next scheduled poll presents the old one again (S6). Back off: the tenant poll job skips a
   flagged mailbox until **60 minutes** after the last failure (the flag is re-stamped on each
   failure), and reports it as `skipped` with `token_rotation_failed` so the worker logs it. An
   operator action is not backed off (S7): Test connection and a reconnect still run, and a
   good rotation (from either) clears the flag. One attempt an hour cuts replays twelvefold yet
   recovers by itself within an hour once the key service is healthy. An attempt counter for
   exponential backoff would need a migration and adds little at one try an hour. To show it,
   the flagging poll also clears `last_error`, and the API view answers
   `last_error: token_rotation_failed` while the flag is set and no later poll recorded another
   class (so a later `auth_failed` still shows "Reconnect"); the web screen already explains
   that class (T-0237). `secret_rotation_failed_at` is returned too.
5. **Q5.** The sweep updates every stale request row of the tenant in one statement inside the
   start transaction; two starts can lock overlapping sets in different orders (S5). Lock with
   `SELECT … ORDER BY id FOR UPDATE SKIP LOCKED` in a CTE and update only those rows: the sweep
   never waits on another transaction, so it can neither deadlock nor stall a start; a skipped
   row is cleared by the next start or poll. lf_app has column UPDATE on `code_verifier`, which
   is enough for `FOR UPDATE` (S5). Nested runs (I2): a run inside a run waits for a second
   pooled client while holding the first (S8). `run` marks the store it gives `fn` (S8) and
   refuses a call from inside; parallel runs from the handler stay allowed.

## Conclusion

Implement findings 1–5 in T-0256. No migration, no new dependency. ADR-0108 gets an addendum
(category security, accepted by the building agent under DL-0691, independent security review in
T-0256's review step). Decisions DL-1031..DL-1036.

## Follow-ups

- None planned. An exponential backoff with an attempt counter, or a best-effort RFC 7009
  revocation after a refused save (review r13 I1), would be new cards if wanted.
