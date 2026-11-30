---
id: RQ-0208
title: SendGrid Inbound Parse signed webhook (security policy) - headers, signed bytes, replay id, retries, payload; Mailgun open points re-checked
status: answered
opened: 2026-11-30
resolved: 2026-11-30
opened_by: claude
linked_tasks: [T-0223, T-0215, T-0287]
linked_adrs: [ADR-0126, ADR-0099]
superseded_by:
---

# RQ-0208 — SendGrid Inbound Parse signed webhook; Mailgun open points re-checked

## Question

T-0223 adds SendGrid Inbound Parse as the second SaaS transport of the bills inbox. RQ-0181 F7
left these open because twilio.com was unreachable:

- **Q1** Which headers carry the Inbound Parse signature and timestamp once a security policy is
  attached to a Parse setting, and with which algorithm and key format?
- **Q2** What bytes are signed — the timestamp and the raw multipart request body as sent?
- **Q3** Inbound Parse has no token field: what is the replay identifier?
- **Q4** Retry semantics: which statuses are retried, for how long? Does a retry keep the
  original timestamp?
- **Q5** Payload of a raw (`send_raw`) Parse POST: where are the message and the recipients?
- **Q6** Mailgun (from T-0215): does a retry reuse token/timestamp; how is a multi-recipient
  match reported in `recipient`?

## Why it matters

Design §6: a public webhook's authenticity, replay guard, tenant routing and resource bounds are
its whole security model (ADR-0099). UC-05: a lost or duplicated bill email is a lost or
duplicated payable. AGENTS.md §4: no new runtime dependency without an ADR.

## Sources consulted

Network note (2026-11-30): the vendor documentation hosts were **not reachable** from this
session — `www.twilio.com`, `static0.twilio.com`, `docs.sendgrid.com`,
`documentation.mailgun.com` all answered curl `000` (proxy refused) and the web fetcher
"getaddrinfo ENOTFOUND". GitHub (pages and raw content) and web search were reachable. Vendor
facts therefore come from (a) SendGrid's own MIT-licensed SDK and its recorded test vector,
reproduced byte-exactly with `node:crypto` (X1), (b) open-source implementations, and (c) web
search extracts of the vendor pages, marked as such. Nothing below is claimed as read from the
vendor page itself.

| # | Source (URL or command) | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | Web search "SendGrid Inbound Parse signed webhook security policy X-Twilio-Email-Event-Webhook-Signature public key" → extract of twilio.com/docs/sendgrid/for-developers/parsing-email/securing-your-parse-webhooks | 2026-11-30 | primary (search extract) | Inbound Parse supports ECDSA signature verification; "verifying Parse signatures is functionally similar to verifying SendGrid Event Webhook signatures"; once a **security policy** is attached to a Parse setting, requests carry `X-Twilio-Email-Event-Webhook-Signature` and `X-Twilio-Email-Event-Webhook-Timestamp`. |
| S2 | Web search "Inbound Parse security policy … /v3/user/webhooks/security/policies" → extracts of the same Twilio page, a NornWeave SendGrid setup guide, grav-plugin-email-sendgrid notes | 2026-11-30 | primary (search extract) + secondary | The policy is created with `POST /v3/user/webhooks/security/policies`, which returns a `public_key`; it is attached to the Parse setting (`security_policy` = policy id, PATCH of the parse setting for the hostname). Grav plugin: the signature is ECDSA over the timestamp and the **raw request body**; multipart bodies must be kept unread for verification to work. |
| S3 | https://github.com/owlery-lab/owlery-inbound-parse/pull/1 ("Verify SendGrid's signed Inbound Parse webhooks", by a SendGrid developer-experience maintainer) | 2026-11-30 | source code (open source, PR description and review) | ECDSA P-256, signature base64 DER, verified with `node:crypto`; signed bytes = timestamp bytes ‖ raw body bytes, no separator; public key = the security policy's key, base64 SPKI DER (or PEM); window 300 s by choice ("SendGrid publishes no window"); Content-Type is **not** signed, so the multipart boundary is taken from the signed body's first line; failures 401. Open in that PR: whether parsed mode (`send_raw: false`) is signed identically. |
| S4 | https://raw.githubusercontent.com/sendgrid/sendgrid-nodejs/main/packages/eventwebhook/src/eventwebhook.js | 2026-11-30 | source code (vendor SDK, MIT) | `verifySignature(publicKey, payload, signature, timestamp)`: verifies ECDSA (SHA-256) over `timestamp + payload`; signature from `X-Twilio-Email-Event-Webhook-Signature` (base64), timestamp from `X-Twilio-Email-Event-Webhook-Timestamp`; key parsed from the PEM/base64 the account shows. |
| S5 | https://raw.githubusercontent.com/sendgrid/sendgrid-nodejs/main/packages/eventwebhook/src/eventwebhook.spec.js | 2026-11-30 | vendor test vector (recorded) | `PUBLIC_KEY = MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE83T4O/n84iotIvIW4mdBgQ/7dAfSmpqIM8kF9mN1flpVKS3GRqe62gw+2fNNRaINXvVpiglSI8eNEc6wEA3F+g==`, `SIGNATURE = MEUCIGHQVtGj+Y3LkG9fLcxf3qfI10QysgDWmMOVmxG0u6ZUAiEAyBiXDWzM+uOe5W0JuG+luQAbPIqHh89M15TluLtEZtM=`, `TIMESTAMP = '1600112502'`, `PAYLOAD = JSON.stringify([{email:'hello@world.com', event:'dropped', reason:'Bounced Address', sg_event_id:'ZHJvcC0xMDk5NDkxOS1MUnpYbF9OSFN0T0doUTRrb2ZTbV9BLTA', sg_message_id:'LRzXl_NHStOGhQ4kofSm_A.filterdrecv-p3mdw1-756b745b58-kmzbl-18-5F5FC76C-9.0', 'smtp-id':'<LRzXl_NHStOGhQ4kofSm_A@ismtpd0039p1iad1.sendgrid.net>', timestamp:1600112492}]) + '\r\n'` ("be sure to include the trailing carriage return and newline"). Tests: bad payload, bad signature, bad timestamp, invalid key are all rejected. |
| S6 | https://raw.githubusercontent.com/rails/rails/main/actionmailbox/app/controllers/action_mailbox/ingresses/sendgrid/inbound_emails_controller.rb | 2026-11-30 | source code (production framework) | Raw mode ("Post the raw, full MIME message"): the full RFC 822 message is the `email` parameter; recipients come from the JSON `envelope` parameter, which must be an object with key `to` = array of strings. Rails authenticates by Basic credentials only. |
| S7 | https://raw.githubusercontent.com/sendgrid/sendgrid-go/main/helpers/inbound/inbound.go | 2026-11-30 | source code (vendor SDK) | Parse POST is `multipart/form-data`; raw message in field `email` (only when Raw is enabled); `envelope` is JSON `{ "from": string, "to": [string] }`; other fields (`dkim`, `SPF`, `to`, `from`, `subject`, `charsets`, `sender_ip`, `spam_score`, `spam_report`) are passed through. No signature verification in the helper. |
| S8 | Web search "SendGrid Inbound Parse webhook retry non-2xx 3 days" → extracts of support.sendgrid.com "Understanding Inbound Parse Webhook Retry Logic" and twilio.com …/parsing-email/inbound-email | 2026-11-30 | primary (search extract) | 2xx = processed, removed from the queue; **any non-2xx (3xx, 4xx, 5xx) or DNS error is retried** for 72 hours ("3 days"), then the message is dropped without notification; redirects are not followed. No statement on whether a retry is re-signed with a new timestamp. |
| S9 | Web search "SendGrid inbound parse send_raw email envelope charsets dkim SPF field names" → extracts of twilio.com …/setting-up-the-inbound-parse-webhook, AsyncAPI description | 2026-11-30 | primary (search extract) | `envelope` = JSON string of the SMTP envelope, `to` an array, `from` the return path; `charsets`, `dkim`, `SPF`, `spam_score`, `spam_report`; posted as multipart/form-data. |
| S10 | Web search "Mailgun route forward webhook multiple recipients … retry same token timestamp" → hookdeck.com Mailgun guide extracts; Mailgun forwards API reference extract | 2026-11-30 | secondary (search extract) | Mailgun retries any answer other than 200/406 for ~8 h; guides recommend dedup on the token because a retry can repeat a delivery already handled; no official statement found on whether a retried inbound POST keeps the original timestamp, nor on how a route match for several recipients fills `recipient`. |
| S11 | RQ-0181 (S1–S9), ADR-0099 + addendum, `packages/modules/ap/src/inbound-webhook.ts`, `apps/api/src/security/inbound-body.ts`, migrations 0079/0081, migration runner policy (`packages/db/AGENTS.md`: DROP refused; precedents 0054, 0062, 0091) | 2026-11-30 | repository | Mailgun transport, body reader, route function, single-use token design; a CHECK cannot be widened (the runner refuses DROP CONSTRAINT), so `inbound_webhook_receipt.provider IN ('mailgun')` and `inbound_webhook_token.provider IN ('mailgun')` cannot take `sendgrid`. |
| X1 | Spike: `node -e` — `crypto.createPublicKey({key: Buffer.from(S5.PUBLIC_KEY,'base64'), format:'der', type:'spki'})`; `crypto.verify('sha256', Buffer.from(TIMESTAMP + PAYLOAD), {key, dsaEncoding:'der'}, Buffer.from(SIGNATURE,'base64'))` | 2026-11-30 | experiment | Key details `{ namedCurve: 'prime256v1' }`; verify → **true**; with timestamp `1600112503` → false. Payload is 327 bytes, SHA-256 `ef3e4606385ea6adbc55fceb6117cf2784040cf145a010e5ef4afc2bc7c70452`. Algorithm and encodings confirmed byte-exactly with `node:crypto` alone; the vector becomes a unit test. |

## Findings

1. **Q1 — headers, algorithm, key.** `X-Twilio-Email-Event-Webhook-Signature` (base64 of a DER
   ECDSA signature) and `X-Twilio-Email-Event-Webhook-Timestamp` (Unix seconds) (S1, S3, S4);
   ECDSA over P-256 with SHA-256 (S3, S4, X1); the public key is the security policy's key as
   base64 SPKI DER (S2, S3, S5, X1) — PEM is the same DER wrapped. `node:crypto` verifies it
   (X1): no dependency (the vendor SDK uses `starkbank-ecdsa`, not needed).
2. **Q2 — signed bytes.** timestamp header value ‖ raw request body bytes, no separator (S2, S3,
   S4 by the Parse ≈ Event Webhook statement of S1). Confidence medium-high: S3 is written by a
   SendGrid maintainer and S1/S2 agree, but the vendor page could not be read verbatim. The
   **Content-Type header is not signed** (S3): the multipart boundary must be bound to the
   signed body. Our parser already requires the body to start with `--<boundary>` followed by
   CRLF (or transport padding then CRLF), so the header can only name the boundary that the
   signed first line already fixes; any other value fails the parse (400).
3. **Q3 — replay id.** No token field. Because the signature covers the whole body (unlike
   Mailgun, RQ-0181 F1), a captured request can only be replayed **identically** — same
   timestamp, same body. ECDSA signatures are malleable ((r, s) and (r, n−s) both verify), so the
   signature bytes are not an identifier. *Decision:* replay key = SHA-256(timestamp ‖ body) —
   exactly the signed message — recorded permanently with a global unique index. A second
   request with the same key carries the same message for the same recipients: it is either the
   genuine retry of a delivery we did not acknowledge or a replay; either way it may not create
   anything again. No pre-routing "consume" step is needed: the Mailgun one (r11 F2) exists
   because Mailgun's token could be re-bound to another body; here the body is signed.
4. **Q4 — retries.** Every non-2xx answer is retried for 72 h (S8) — there is **no** "never retry"
   status like Mailgun's 406. So a delivery that was already accepted and arrives again (our 2xx
   was lost) must be answered 2xx (`duplicate`), or SendGrid keeps retrying for three days.
   Terminal refusals (unknown recipient, refused message, misconfigured route) keep the fixed
   ADR-0099 codes and statuses (406 etc.); SendGrid will retry them for 72 h to no effect and then
   drop the message (visible in SendGrid's activity). Whether a retry is re-signed with a fresh
   timestamp is **not documented** (S8, S3). If it is not, a retry later than 300 s after
   signing is refused as stale. *Residual risk* recorded in ADR-0126 with follow-up card
   **T-0287** (confirm with a live security-policy test; widen the window only with evidence —
   safe to do because the replay record is permanent, F3).
5. **Q5 — payload.** `multipart/form-data`; raw message in `email` (S6, S7); recipients in the JSON
   `envelope` field, `{"to": [..], "from": ".."}` (S6, S7, S9). With raw off there is no `email`
   field (parsed `text`/`html`/attachments) → misconfigured route (406), like Mailgun's `store()`.
   The `to`/`dkim`/`SPF` fields are SendGrid's own verdicts and are never trusted for origin
   (ADR-0099 addendum rule 3 applies unchanged). Several envelope recipients are possible (one
   message, several RCPT TO at the parse hostname).
6. **Q6 — Mailgun open points.** Still not answerable from a primary source (documentation.
   mailgun.com unreachable again). Secondary sources (S10) say a retry can repeat a delivery
   already handled and recommend token dedup — consistent with ADR-0099 addendum rule 2 (an
   identical retry is `duplicate`). Timestamp reuse on retries and multi-recipient `recipient`
   remain open; ADR-0099's residual-risk statement stands; carried to **T-0287**.
7. **Bounds.** Same reader and limits as Mailgun (ADR-0099 addendum rule 1): 26 MiB per body (the
   25 MiB message ceiling of RQ-0177 F5 plus form overhead; SendGrid accepts up to ~30 MB, so an
   over-ceiling message is refused 413 and dropped after SendGrid's retries — same ceiling for
   every transport, by design), shared in-flight cap, per-client cap, byte budget, first-byte,
   minimum-rate and total timeouts, own `inbound_email` rate class. The signature is verified
   over the raw bytes **before** the form is parsed (better than Mailgun, whose signature fields
   are inside the form): an unsigned caller costs one SHA-256 pass over at most 26 MiB.

## Conclusion / decision

- `POST /webhooks/sendgrid/inbound`, configured by `LF_SENDGRID_INBOUND_PUBLIC_KEY[_FILE]` (one or
  more base64 SPKI DER or PEM P-256 keys, comma-separated during a roll) and the shared
  `LF_INBOUND_EMAIL_DOMAIN`.
- Order: rate class `inbound_email` → configured (503) → media type (415) → size (413) → both
  headers present (401 `missing_signature`) → well-formed timestamp/signature and ECDSA verify
  with any configured key over timestamp ‖ raw body (401 `bad_signature`) → ±300 s (401
  `stale_timestamp`) → form parse (400) → route shape: exactly one `email`, exactly one
  `envelope` (406 `misconfigured_route`; unparseable envelope 400) → recipients: the envelope
  `to` addresses at the inbound domain with a well-formed token that `app.bill_inbox_route()`
  resolves (none → 406 `unknown_recipient`) → per company, in its tenant transaction: receipt
  `(sendgrid, SHA-256(timestamp ‖ body), company)` (conflict → `duplicate`, nothing parsed) →
  `ingestBillEmail` → link.
- New tenant-owned table `app.inbound_delivery_receipt` (migration 0093 — reserved 0094, renumbered at merge, DL-1180) because the 0079/0081
  provider CHECKs cannot be widened (S11). Provider is checked by format, not by a list, so a
  later transport (T-0224) needs no new table.
- No new dependency (`node:crypto`).

## Confidence

`high` for algorithm, encodings and key format (vendor SDK + reproduced vendor vector X1);
`medium-high` for signed bytes = timestamp ‖ raw multipart body (maintainer-authored code + search
extracts, page not read verbatim); `high` for payload fields (two implementations); `medium` for
retry semantics (support-article extract); `low` for whether retries are re-signed (no source).

## Follow-ups

- **T-0287** — live confirmation with a SendGrid security policy (parse setting with `send_raw`):
  signed bytes, retry timestamp behaviour, multi-recipient envelope; Mailgun timestamp reuse and
  multi-recipient `recipient`; re-read both vendor pages when reachable.

**Affects:** packages/modules/ap (sendgrid-inbound.ts), apps/api (route, body reader, rate class,
config), packages/db migration 0093 (reserved 0094; DL-1180), ADR-0126, design §6, UC-05.
