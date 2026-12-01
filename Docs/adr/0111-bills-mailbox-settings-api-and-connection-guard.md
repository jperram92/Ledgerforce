---
adr: 0111
title: "Bills mailbox settings API: password mailbox, Test connection behind a destination guard (port 993, public addresses only, pinned), inbound address show/rotate"
status: Accepted
date: 2026-11-23
author: claude
category: security
human_gate: yes (delegated, DL-0691)
supersedes: none
superseded_by: none
---

# ADR-0111: Bills mailbox settings API and the IMAP destination guard

## Status

Accepted 2026-11-23 by the building agent under the product owner's standing instruction DL-0691
(security decisions delegated on condition of research, a decision-log entry, tests and an
independent security review): research RQ-0193, decisions DL-0990..DL-0996, tests listed below.
The independent security review is part of T-0237's cross-provider review step.

Adds to ADR-0095 (IMAP client), ADR-0099 (inbound address) and ADR-0105 (OAuth connect); changes
none of their rules. Public API change (design §10.6): new routes under `/setup/bills-mailbox`.

## Context and problem statement

T-0127 stores a password mailbox and polls it; T-0215 gives each company an inbound address;
T-0216 connects Microsoft 365 / Google mailboxes. None of it is reachable from Settings yet.
T-0237 adds the settings API and screen. Two parts are security-relevant: a "Test connection"
button makes the API server open a connection to a host an administrator typed (an SSRF /
port-scan primitive, RQ-0193 F1), and the inbound address is a bearer capability whose rotation
the ADR-0099 review said needs a permission and step-up.

## Decision drivers

- No probe of the deployment's own network from a tenant user (RQ-0193 F1–F3).
- No secret ever leaves: passwords and refresh tokens are write-only (ADR-0018, ADR-0105 rule 8).
- Every write needs `settings.setup.manage`, step-up where a credential or capability changes,
  an Idempotency-Key, replay safety by state (DL-0642) and an audit row without secrets.
- No new dependency.

## Considered options

1. **Test any host the user types, before saving** — rejected: every request is a probe
   (RQ-0193 F5).
2. **Name allowlist only** — rejected: DNS rebinding and internal names (RQ-0193 F1, S1).
3. **Resolve, check every address, connect to the checked address; port fixed at 993; test the
   saved mailbox only; install-level override** — chosen (RQ-0193 conclusion).

## Decision outcome

1. **Routes** (thin controller `apps/api/src/ap/bills-mailbox.controller.ts`):
   - `GET /setup/bills-mailbox?company_id=` (`settings.read`): the company's mailboxes newest
     first `{id, auth_method: password|oauth2, provider, host, port, username, folder, status,
     last_polled_at, last_error, created_at}` (no secret), `inbound_address` (`null` when none;
     the full `bills-<token>@domain` only for holders of `settings.setup.manage`, otherwise the
     address with the token masked to its first 4 characters, `masked: true`),
     `inbound_configured`, `oauth_providers` (configured ones) and `kms_configured`. A GET never
     creates anything.
   - `PUT /setup/bills-mailbox` `{company_id, host, username, password, folder?}`
     (`settings.setup.manage` + step-up 300 s + Idempotency-Key): stores a password mailbox
     through `saveBillsMailbox` at port 993, superseding the active one. Replay by state: the
     same host, username, folder and password as the active password mailbox answer 200
     `replayed: true` and write nothing. Audited `{company_id, auth_method, host, username,
     folder}`; the password is never returned, logged or audited. 503 `kms_not_configured`
     without a key service.
   - `POST /setup/bills-mailbox/test` `{company_id}` (`settings.setup.manage` +
     Idempotency-Key, no step-up): tests the **active** mailbox (404 `NO_MAILBOX` without one)
     and answers 200 `{mailbox_id, result}` with `result` one of `ok`, the ADR-0095 classes
     (`connect_failed`, `tls_failed`, `auth_failed`, `folder_missing`, `protocol_error`,
     `timeout`, `too_large`), `host_not_allowed` or `credentials_unreadable`. Read-only on the
     mailbox: LOGIN or XOAUTH2, `EXAMINE` the folder, LOGOUT; nothing is ingested, the cursor and
     `last_error` are not touched. The only write is ADR-0105 rule 6: a rotated OAuth refresh
     token is re-sealed in place. Network I/O runs outside the module's own transactions.
   - `POST /setup/bills-mailbox/inbound-address/rotate` `{company_id, address_id | null}`
     (`settings.setup.manage` + step-up 300 s + Idempotency-Key): when `address_id` is the active
     address (or `null` and there is none) a new address is created and the old one superseded
     (`rotateInboxAddress` / first `ensureInboxAddress`) → 201. Otherwise the request was already
     done (replay by state) → 200 `replayed: true` with the current address. Audited
     `{company_id, status}` without the token (plus the module's own `ap.inbox_address.*` row).
     503 `inbound_not_configured` without the Mailgun inbound configuration.
2. **Destination guard** (`packages/modules/ap/src/mailbox-destination.ts`):
   - Port **993** only. Host names: RFC 1123 labels, or an IP literal; `localhost` and
     `*.localhost` refused by name.
   - Every connection resolves the name (`lookup(all)`), refuses if **any** address is in the
     non-public set (IANA special-purpose registries: IPv4 0/8, 10/8, 100.64/10, 127/8,
     169.254/16, 172.16/12, 192.0.0/24, 192.0.2/24, 192.88.99/24, 192.168/16, 198.18/15,
     198.51.100/24, 203.0.113/24, 224/4, 240/4; IPv6 ::/128, ::1, 100::/64, 2001::/23,
     2001:db8::/32, 2002::/16, fc00::/7, fe80::/10, fec0::/10, ff00::/8, 64:ff9b:1::/48;
     IPv4-mapped and NAT64 64:ff9b::/96 judged by the embedded IPv4) and connects to the first
     checked address with `servername` and `checkServerIdentity` bound to the host name (no
     second lookup; certificate verification unchanged).
   - A refusal is the fixed class `host_not_allowed`; nothing is sent.
   - Install setting `LF_MAILBOX_ALLOW_PRIVATE_HOSTS=true` (default false) lifts the address
     check for on-premises mail servers; never a tenant setting. The save check uses the same
     rule for IP literals.
   - OAuth mailboxes connect to the provider's fixed host (ADR-0105 rule 1) through the same
     guard.
3. **Poller.** The worker poller adopts the same guard in T-0251 (it needs a migration for the
   stored class `host_not_allowed` and the worker's configuration). Until then the save check
   (port 993, no private IP literal, no localhost) narrows what the poller can reach.

### Consequences

- Good: no port dimension, no rebinding window, no probe without a step-up save; secrets stay
  write-only; the settings screen can show status and offer Reconnect.
- Bad: an install whose IMAP server resolves to a private address must set the install switch;
  the request transaction stays open (idle) while Test connection talks to the server
  (bounded: 10 s connect, 15 s per command).
- Follow-up: T-0251 (the poller uses the same guard).

## Validation

- `packages/modules/ap/src/mailbox-destination.test.ts` (unit, SS-PLAT-207): address classes,
  host syntax, lookup with any-private refusal, override.
- `packages/modules/ap/src/mailbox-destination.db.test.ts` (loopback TLS, SS-PLAT-207): the
  pinned connector refuses 127.0.0.1 by default, connects with the override and still refuses a
  self-signed certificate (`tls_failed`).
- `apps/api/src/ap/bills-mailbox.db.test.ts` (api-db, SS-PLAT-206..208).
- `tests/e2e/web/settings-bills-mailbox.spec.ts` (Playwright, SS-PLAT-209).

## Links

RQ-0193, RQ-0177, RQ-0187, ADR-0018, ADR-0025, ADR-0095, ADR-0099, ADR-0105, DL-0990..DL-0996.

## Addendum 2026-11-29 — security review r13 fixes (status unchanged)

The independent security review r13 failed T-0237 on one High availability finding (F1) and
listed Medium/Low gaps. Changes, decided under DL-0691 (DL-0997..DL-0999, DL-1015..DL-1016):

1. **F1 — Test connection cannot exhaust the pool.** `testBillsMailbox(trx, …)` now does every
   database step (load, decrypt, re-seal of a rotated refresh token) on the request's own
   transaction: one connection per Test, never a second one requested while the first is held.
   A failed re-seal rolls back to a savepoint and sets `secret_rotation_failed_at`, so the
   request still commits. The request's transaction sets
   `idle_in_transaction_session_timeout = 90s` as a backstop; IMAP commands time out after 10 s.
   At most **2 Tests run at once per API process and 1 per company**; beyond that 429
   `test_in_progress`. The API pool has `connectionTimeoutMillis` 10 s, so an exhausted pool
   answers an error instead of hanging. `@OwnTransactions` (ADR-0108) was not extended to this
   POST: that guard stays read-only (T-0256 adds start-up checks for it) and the bounded
   single-connection design needs no exception (DL-0997).
2. **F6 — per-company limits.** 6 Tests and 6 mailbox saves per company per minute (fixed
   window, in process like ADR-0054), 429 `rate_limited` + `Retry-After` (DL-0999).
3. **F2 — the poller is guarded now.** `pollBillsMailbox`'s default connector is the
   destination guard (`allowPrivateHosts` from `LF_MAILBOX_ALLOW_PRIVATE_HOSTS`, read by the
   worker as by the API); a refusal is stored as `connect_failed` until T-0251 adds the stored
   class `host_not_allowed`. Rule 3 of the decision above is superseded by this item (DL-0998).
4. **F3/F5 — IPv6 is public only inside 2000::/3** (minus the listed blocks and 3fff::/20), so
   IPv4-compatible `::/96`, IPv4-translated `::ffff:0:0:0/96`, `5f00::/16` and future
   reservations are refused (DL-1015).
5. **F4 — no internal-name oracle.** When the install switch is off, a name that resolves to a
   non-public address answers `connect_failed` exactly like a name that does not resolve;
   `host_not_allowed` remains only for what the administrator typed (a non-public IP literal,
   localhost, another port) (DL-1015).
6. **F7 — the install switch is for single-tenant / self-hosted installs only**: on a shared
   install it gives every tenant reach into the internal network on port 993
   (`Docs/ops/install.md`) (DL-1016).
7. **F8** — the replay comparison of passwords is constant-time over SHA-256 digests (DL-1016).

Validation added: `mailbox-destination.test.ts` (new IPv6 cases, uniform refusal, env switch),
`mailbox-destination.db.test.ts`, `inbox-mailbox-guard.db.test.ts` (poller refuses loopback
before any socket), `apps/api/src/ap/mailbox-limits.test.ts`, and in `bills-mailbox.db.test.ts`
six parallel Tests against a stalled server on a 3-connection pool (2 run, 4 get 429, `/health`
and GET answer within 1 s) and the per-company limits. No migration.
