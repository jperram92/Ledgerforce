---
id: RQ-0193
title: Bills mailbox settings - keeping "Test connection" (and the IMAP host field) from becoming an SSRF / port-scan tool; who may see and rotate the inbound address
status: answered
opened: 2026-11-23
resolved: 2026-11-23
opened_by: claude
linked_tasks: [T-0237, T-0251]
linked_adrs: [ADR-0111, ADR-0095, ADR-0099, ADR-0105, ADR-0025]
superseded_by:
---

# RQ-0193 — Bills mailbox Test connection without SSRF; inbound address visibility and rotation

## Question

T-0237 adds HTTP routes that let an administrator type an IMAP host name and press
"Test connection": the API server then opens a TCP/TLS connection to that host. Sub-questions:

- **Q1** How can such a feature be abused (SSRF, internal port scanning, DNS rebinding), and
  what do standards bodies recommend?
- **Q2** Which destinations must be refused, exactly (IPv4 and IPv6)?
- **Q3** What do comparable open-source / commercial systems do, and do they offer an override
  for self-hosted installs whose mail server is on the local network?
- **Q4** Which port(s)?
- **Q5** What exactly may "Test connection" test — a host the user types, or only the saved
  mailbox? What may it change?
- **Q6** The inbound address `bills-<token>@domain` (ADR-0099) is a capability: who may see it in
  full, and how is rotation made safe to repeat (Idempotency-Key) and audited?

## Why it matters

Design §6 (security), §6.9 (abuse limits), UC-05. The API runs inside the deployment's network
(compose: next to PostgreSQL, the worker and possibly a metadata service in a cloud VM). A
"connect to any host:port and tell me what happened" button gives anyone with the settings
permission a probe of that network: open/closed ports, TLS presence, banner-based timing — the
classic SSRF port-scan oracle. The poller (ADR-0095) connects to the same saved host every five
minutes, so the stored host must be guarded too.

## Sources consulted

- **S1** OWASP, *Server-Side Request Forgery Prevention Cheat Sheet* (accessed 2026-11-23):
  <https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html>
  (source markdown in OWASP/CheatSheetSeries). Key text: "Domain allowlisting alone does not
  prevent DNS rebinding. Validate the resolved destination IP addresses against the
  application's permitted networks, then ensure the … client connects only to validated
  addresses. A second, unchecked DNS lookup between validation and connection can bypass these
  checks"; "connect to the validated IP while preserving the original hostname for … TLS Server
  Name Indication (SNI), and certificate verification"; "Apply the destination policy to retries
  and fallback connections as well."
- **S2** IANA *IPv4 Special-Purpose Address Registry* and *IPv6 Special-Purpose Address
  Registry* (RFC 6890, updated by RFC 8190):
  <https://www.iana.org/assignments/iana-ipv4-special-registry/>,
  <https://www.iana.org/assignments/iana-ipv6-special-registry/>; RFC 1918 (private), RFC 6598
  (100.64/10 shared CGN), RFC 3927 (169.254/16 link-local — includes cloud metadata
  169.254.169.254), RFC 4193 (fc00::/7 ULA), RFC 4291 (::1, fe80::/10, ff00::/8, ::ffff:0:0/96
  IPv4-mapped), RFC 6052 (64:ff9b::/96 NAT64), RFC 3056 (2002::/16 6to4), RFC 4380 (Teredo
  2001::/32), RFC 6761 (`localhost.` and `*.localhost.` always loopback).
- **S3** GitLab docs, *Webhooks and insecure internal web services*
  (<https://docs.gitlab.com/ee/security/webhooks.html>): "all webhook and integration requests to
  the following local network addresses are not allowed: … `127.0.0.1`, `::1`, `0.0.0.0`,
  `10.0.0.0/8`, `172.16.0.0/12`, …" with an administrator checkbox *Allow requests to the local
  network from webhooks and integrations* and an allowlist.
- **S4** Nextcloud server `config/config.sample.php`, `allow_local_remote_servers` — "Allow remote
  servers with local addresses, e.g., in federated shares, webcal services, and more. Defaults
  to false." (<https://github.com/nextcloud/server/blob/master/config/config.sample.php>). A code
  search of `nextcloud/mail` for that key (2026-11-23) finds it only in CI configuration: the
  Nextcloud Mail app does not apply it to IMAP hosts, i.e. its account setup will connect to a
  local host.
- **S5** Mattermost `ServiceSettings.AllowedUntrustedInternalConnections` (server
  `public/model/config.go`): outgoing integrations are refused to reserved/private addresses
  unless the administrator lists hosts or CIDRs there.
- **S6** Discourse `FinalDestination` / `allowed_internal_hosts` site setting (SSRF protection
  that resolves, checks every address against private ranges and connects to the checked IP);
  Discourse meta, "Discourse SSRF protection" (FinalDestination::SSRFDetector).
- **S7** RFC 8314 *Cleartext Considered Obsolete* §3.3, §4: mail access uses implicit TLS on port
  993 for IMAP; ADR-0095 rule 1 already allows only implicit TLS.
- **S8** Node.js 22 documentation: `dns.promises.lookup(host, {all: true, verbatim: true})`,
  `net.BlockList` (`addSubnet`, `addAddress`, `check`), `tls.connect({host, port, servername,
  checkServerIdentity})`, `tls.checkServerIdentity(hostname, cert)`
  (<https://nodejs.org/docs/latest-v22.x/api/>).
- **S9** In-repo: ADR-0095 (IMAP client, fixed error classes, implicit TLS with verification),
  ADR-0099 + addendum (inbound address token; "A future rotation endpoint needs a permission and
  step-up"), ADR-0105 rule 3 (settings.setup.manage + step-up 300 s + Idempotency-Key for the
  OAuth start), ADR-0025 (step-up), DL-0642 (settings writes replay-safe by state).

## Findings

- **F1 (Q1).** A test-connection button that connects to an operator-supplied host:port is an
  SSRF primitive even when the protocol is not HTTP: the answer (connect_failed vs tls_failed vs
  timeout) distinguishes closed, open-non-TLS and filtered ports, and timing does the rest (S1).
  Validating the *name* is not enough: a name can resolve to 127.0.0.1 or 169.254.169.254, and a
  second lookup at connect time can answer differently (DNS rebinding). The fix S1 prescribes is
  resolve → check every address → connect to the checked address while keeping the host name
  for SNI and certificate verification.
- **F2 (Q2).** The refusal set is the IANA special-purpose registries' non-globally-reachable
  blocks plus multicast/reserved (S2). IPv4: 0.0.0.0/8, 10/8, 100.64/10, 127/8, 169.254/16,
  172.16/12, 192.0.0/24, 192.0.2/24, 192.88.99/24, 192.168/16, 198.18/15, 198.51.100/24,
  203.0.113/24, 224/4, 240/4. IPv6: ::/128, ::1/128, 100::/64, 2001::/23 (includes Teredo),
  2001:db8::/32, 2002::/16 (6to4 embeds an arbitrary IPv4), fc00::/7, fe80::/10, fec0::/10,
  ff00::/8, 64:ff9b:1::/48; addresses that embed an IPv4 (::ffff:0:0/96 mapped, 64:ff9b::/96
  NAT64) are judged by the embedded IPv4. `localhost` and `*.localhost` are refused by name
  (RFC 6761) before any lookup. When a name resolves to several addresses, *any* refused address
  refuses the name (an attacker could otherwise mix one public and one internal record and win
  the race of which is tried; S6 does the same).
- **F3 (Q3).** GitLab (S3) and Mattermost (S5) refuse local-network destinations by default and
  let the *instance administrator* (not a tenant user) allow them; Nextcloud server has the same
  install-level switch (S4) but Nextcloud Mail does not apply it to IMAP. Discourse (S6) resolves
  and pins. Commercial SaaS mail importers (cloud-hosted) never reach private ranges because
  they are multi-tenant. LedgerForce is multi-tenant per install, so the override must be an
  **install setting** (environment), off by default, never a per-company or per-user option —
  an on-premises install with an internal mail server turns it on knowingly.
- **F4 (Q4).** Only implicit-TLS IMAP on **port 993** is needed (S7; ADR-0095 rule 1, and both
  OAuth providers use 993). Fixing the port removes the port-scan dimension entirely: the route
  accepts no port, the database keeps 993.
- **F5 (Q5).** Testing a host the user types (before saving) would make every keystroke a probe;
  testing only the **saved active mailbox** means each new destination first needs a step-up
  save (audited, rate-limited). The test must not ingest mail or move the cursor; it logs in and
  `EXAMINE`s the folder read-only, then logs out. For an OAuth mailbox the refresh-token call may
  return a rotated refresh token which must be kept (ADR-0105 rule 6), otherwise the next poll
  would fail. The outcome is one of ADR-0095's fixed classes (never server text) plus
  `host_not_allowed` and `credentials_unreadable`.
- **F6 (Q6).** The inbound address is a bearer capability (anyone who knows it can put bills in
  the inbox, ADR-0099). The people who configure forwarding are those with
  `settings.setup.manage`; read-only settings users only need to know that an address exists.
  Rotation must be replay-safe: binding the request to the address being replaced (its id) makes
  a repeat after success harmless (DL-0642 "replay-safe by state"). Rotation and the first
  creation are security-relevant and need `settings.setup.manage` + step-up 300 s (S9).

## Conclusion

1. Port fixed at **993**; the API never accepts a port.
2. Host check at **save** (name syntax; refuse `localhost`/`*.localhost` and IP literals in the
   F2 set) and at **every connection** of Test connection (resolve all addresses, refuse if any is
   in the F2 set, connect to the checked address with SNI and certificate verification against
   the host name).
3. Install setting `LF_MAILBOX_ALLOW_PRIVATE_HOSTS=true` (default off) allows private / loopback
   destinations for on-premises mail servers; it is never a tenant setting.
4. Test connection tests the **saved active mailbox** only, needs `settings.setup.manage` and an
   Idempotency-Key, stores nothing except a rotated OAuth refresh token, reports a fixed class.
5. The same destination guard in the **worker poller** needs a migration (a new stored error
   class `host_not_allowed`) and the worker's configuration: follow-up card T-0251.
6. Inbound address: full address only for `settings.setup.manage`; masked for `settings.read`;
   GET never creates one; create/rotate is one route with `settings.setup.manage` + step-up 300 s
   + Idempotency-Key, bound to the address id it replaces, audited without the token.

Recorded as ADR-0111 and DL-0990..DL-0996.
