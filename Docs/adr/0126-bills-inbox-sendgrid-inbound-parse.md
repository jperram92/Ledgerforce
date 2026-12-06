---
adr: 0126
title: "Bills inbox SaaS transport: SendGrid Inbound Parse with a signed security policy, replay key over the signed message, permanent delivery receipts"
status: Accepted
date: 2026-11-30
author: claude
category: security
human_gate: yes (delegated, DL-0691) — accepted after the independent security review of T-0223
supersedes: none
superseded_by: none
---

# ADR-0126: Bills inbox SaaS transport — SendGrid Inbound Parse (signed security policy, `send_raw`)

## Status

Proposed 2026-11-30 by the building agent. The decision is taken under the product owner's
standing delegation (DL-0691, AGENTS.md §6): research RQ-0208, decisions DL-1160..DL-1165, tests
below. Under that delegation a security ADR also needs an independent security review; it moves to
Accepted when T-0223's cross-provider/security review passes (card step 5).

Accepted 2026-11-30 after the independent security review passed with no blocker or major
(DL-1210; report in `.agent/evidence/T-0223/security-review-r16.md`); minors carded as T-0300.
The Codex cross-provider review (gate 8) is still pending.

## Context and problem statement

UC-05 on the hosted SaaS: supplier bills reach a mail provider, which POSTs each message to
LedgerForce. ADR-0099 built the first transport (Mailgun) and its rules: route-scoped bounded
body reader, verify before parse, single-use replay record, routing only by the random
per-company inbound address through `app.bill_inbox_route()`, fixed error codes, no content in
logs. SendGrid Inbound Parse is the second provider (RQ-0181 F7, card T-0223). Unlike Mailgun,
its signature (once a security policy is attached to the Parse setting) covers **the whole raw
request body** (RQ-0208 F2), it has no token field (F3), and it retries **every** non-2xx answer
for 72 hours (F4).

## Decision drivers

- Same security model and bounds as ADR-0099 (+ addendum); nothing parsed or stored before the
  request is authenticated and fresh.
- No new runtime dependency (`node:crypto` verifies ECDSA P-256, RQ-0208 X1).
- A genuine SendGrid retry is never lost and never duplicated; an exact replay creates nothing.
- The 0079/0081 provider CHECKs (`IN ('mailgun')`) cannot be widened: the forward-only runner
  refuses DROP CONSTRAINT (precedents 0054, 0062, 0091).

## Considered options

Replay identifier: (a) the signature bytes — rejected: ECDSA signatures are malleable, a
replay with (r, n−s) would look new; (b) a provider message id — none exists; (c) **SHA-256 of
the signed message, timestamp ‖ body (chosen)** — identical exactly when the request is
identical.

Replay storage: (a) widen `app.inbound_webhook_receipt.provider` — impossible (runner); (b) reuse
`app.inbound_webhook_token` + `consume_inbound_webhook_token()` — same CHECK, and the pre-routing
consume exists only because Mailgun's token can be re-bound to another body (r11 F2), which a
signed body rules out; (c) **a new tenant-owned `app.inbound_delivery_receipt` with a global
unique key (chosen)**, provider checked by format so later transports reuse it.

Multiple envelope recipients: (a) refuse unless exactly one (Mailgun rule) — would refuse a bill
copied to two companies of the deployment; (b) **deliver to every distinct resolvable inbound
address, ignore the rest (chosen, AC-3)**.

## Decision outcome

1. **Route and configuration.** `POST /webhooks/sendgrid/inbound`, public. Configured by
   `LF_SENDGRID_INBOUND_PUBLIC_KEY[_FILE]` — one or more P-256 public keys (base64 SPKI DER as
   SendGrid shows it, or PEM), comma-separated during a roll; any other key type or curve is a
   startup error — and the shared `LF_INBOUND_EMAIL_DOMAIN`. Unconfigured: 503
   `inbound_webhook_not_configured`, nothing read. The Parse setting must post the raw message
   (`send_raw`) and have the security policy attached; a dedicated policy for the Parse setting is
   recommended (a key shared with the Event Webhook cannot forge anything here — the body is
   signed and event bodies are JSON, refused 415 — but separation keeps rotation independent).
2. **Bounds.** The ADR-0099 addendum rule 1 reader serves both inbound routes with one shared set
   of slots and byte budget (one process-wide memory bound), the per-client cap, first-byte,
   minimum-rate and total timeouts, 26 MiB per body, `Connection: close` on refusal; the
   `inbound_email` rate class covers `/webhooks/sendgrid/*` too.
3. **Order of checks**, each refusing before the next runs: rate limit → configured (503) →
   `multipart/form-data` without content encoding (415) → size (413) → both
   `X-Twilio-Email-Event-Webhook-Signature` and `X-Twilio-Email-Event-Webhook-Timestamp` present
   (401 `missing_signature`) → timestamp 1–12 digits, signature strict base64 of at most 96
   characters, ECDSA-SHA256 (DER) over the timestamp bytes ‖ the raw body with any configured key
   (401 `bad_signature`) → timestamp within ±300 s (401 `stale_timestamp`) → form parse (RFC 7578
   parser of ADR-0099; the unsigned Content-Type can only name the boundary the signed first line
   already fixes) (400 `malformed_form`) → exactly one `email` and one `envelope`
   (406 `misconfigured_route`) → `envelope` is a JSON object whose `to` is an array of at most 50
   strings (400 `malformed_form`) → routing → per company: receipt → MIME parse and ingest.
4. **Routing.** Every envelope `to` address of the form `bills-<token>@<inbound domain>`
   (case-insensitive) is looked up through `app.bill_inbox_route()`; other addresses are ignored.
   Each distinct company found receives the message once, each in its own tenant transaction. If
   none resolves: 406 `unknown_recipient`, the same answer for unknown, superseded, foreign-domain
   or malformed addresses, naming no tenant.
5. **Replay record.** `app.inbound_delivery_receipt (provider, replay_sha256, company_id)` is
   globally unique (the index holds across RLS) and is written in the ingest transaction **before**
   the MIME is parsed. `replay_sha256` = SHA-256(timestamp ‖ body). A conflict means this exact
   signed request was already accepted for that company: the answer is 200 `duplicate` and
   nothing is parsed or stored (SendGrid retries every non-2xx for 72 h, so an acknowledged
   delivery whose answer was lost must get a 2xx). A failed ingest rolls the receipt back, so the
   retry lands. Rows are never deleted; one row per accepted delivery and company, linked to its
   inbox item. Tenant-owned: RLS ENABLE + FORCE, `tenant_isolation`, `lf_app` SELECT, INSERT and
   UPDATE of `inbox_item_id` only.
6. **Statuses.** The fixed ADR-0099 reason codes and statuses are kept. SendGrid has no
   "never retry" status: terminal refusals (406) are retried for 72 h to no effect and then
   dropped by SendGrid — visible in its activity feed. 500 `internal_error` on an unexpected
   failure, logged with class and SQLSTATE only.
7. **Residual risk (accepted).** Whether SendGrid re-signs a retry with a fresh timestamp is not
   documented (RQ-0208 F4). If it does not, retries after 300 s are refused as stale and the
   message is lost after SendGrid's retry window. Because the replay record is permanent, the
   window could be widened later without weakening replay protection; that change waits for the
   live confirmation in **T-0287**. The ±300 s window matches ADR-0099 and the Stripe endpoint.
8. **Unchanged.** ADR-0099 addendum rules 3 (nothing inside the message — including SendGrid's
   `dkim`, `SPF`, `spam_*` fields — is trusted as evidence of origin), 5 (Message-ID reuse) and
   6 (no content in logs) apply to this route unchanged.

### Amendment after security review r16 (2026-12-06, T-0300, DL-1212, DL-1260)

- A receipt links its inbox item once: migration 0097 refuses any update of
  `app.inbound_delivery_receipt` except `inbox_item_id` from NULL to an item (m-1, SS-PLAT-261).
- Rule 2's shared reader has one limits source: with both routes configured, differing effective
  limits stop the API at startup (m-2, SS-PLAT-261).

### Consequences

- Good: stronger than the Mailgun transport (whole body signed, verified before any parse); no
  dependency; one receipt table usable by later transports (T-0224).
- Bad: the stale-retry residual risk above; one more permanent table row per delivery.

## Validation

- `packages/modules/ap/src/sendgrid-inbound.test.ts` — SendGrid's recorded test vector (RQ-0208
  S5/X1) verifies with `node:crypto`; tampered timestamp/body/signature, malleated signature,
  wrong key, wrong curve, malformed headers, stale/future timestamps; envelope parsing.
- `apps/api/src/ap/sendgrid-inbound.db.test.ts` — SS-PLAT-238 (delivery, redelivery adds
  nothing), SS-PLAT-239 (refusals before parse/storage), SS-PLAT-240 (multi-recipient routing,
  406 without tenant detail), SS-PLAT-241 (shared bounds, rate class, receipt table isolation).
- `packages/db/src/rls.db.test.ts` cross-tenant suite covers `app.inbound_delivery_receipt`.

## Links

RQ-0208, RQ-0181, ADR-0099 (+ addendum), ADR-0049, ADR-0054, DL-0691, DL-1160..DL-1165, T-0223,
T-0287, design §6, UC-05.
