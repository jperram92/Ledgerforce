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
