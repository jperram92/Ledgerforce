---
adr: 0139
title: "Bills inbox SaaS transports: Postmark inbound (Basic credentials) and AWS SES via S3 + SNS (signed notification, least-privilege S3 fetch); inbound provider keys as optional compose secrets"
status: Accepted
date: 2026-12-13
author: claude
category: security
human_gate: yes (delegated, DL-0691) — accepted 2026-12-14 (DL-1524) after security review 1 of T-0224 and its follow-up T-0416
supersedes: none
superseded_by: none
---

# ADR-0139: Bills inbox SaaS transports — Postmark inbound and AWS SES via S3 + SNS

## Status

Proposed 2026-12-13 by the building agent under the product owner's standing delegation (DL-0691,
AGENTS.md §6): research RQ-0242, decisions DL-1490..DL-1494, tests below. A security ADR also
needs an independent security review; it moves to Accepted when T-0224's review passes (card
step 5).

**Accepted 2026-12-14** under DL-0691 (DL-1524). The independent security review
(`.agent/evidence/T-0224/security-review-1.md`, PASS, no critical or high) asked for two medium
items before acceptance; both are closed by T-0416 together with the low and info items
(amendment 1 below, DL-1521..DL-1523): M-1 the SNS topic access policy is now a stated install
requirement and a residual risk (rules 1 and 7); M-2 Postmark is authenticated from its headers
and source before the reader takes a slot or reads a byte (rule 3); L-1..L-5 and the 25/26 MiB
text (rule 4). Evidence: `.agent/evidence/T-0416/` (RED and GREEN runs, test reports in
`manifest.json`, mutation checks). Cross-provider review of T-0416 follows on its card.

The independent re-review of T-0416 (`.agent/evidence/T-0416/security-review-1.md`, FAIL on one
item) found that amendment 1's L-4 budget was global, so one client could stop SES intake (N-1),
and that transient certificate failures were cached for 60 s (N-2). The acceptance stayed,
conditional on the fix (DL-1525). T-0417 corrects rule 4 and amendment 1's L-4 row (DL-1511,
DL-1512; evidence `.agent/evidence/T-0417/`), which meets that condition.

## Context and problem statement

UC-05 on the hosted SaaS and on self-hosted installs that already use Postmark or AWS: supplier
bills reach a mail provider, which hands each message to LedgerForce. ADR-0099 (Mailgun) and
ADR-0126 (SendGrid) fixed the rules for such a transport: route-scoped bounded body reader,
authenticate before parsing, permanent per-company replay receipt written before the message is
parsed, routing only by the random per-company address through `app.bill_inbox_route()`, fixed
error codes, no content in logs, no tenant oracle. T-0224 adds Postmark (no signature at all —
HTTP Basic credentials only, RQ-0242 F2) and AWS SES (the message is stored in S3; SNS posts a
signed notification, RQ-0242 F4–F7). T-0356: the compose install passes no inbound provider key to
the `api`, so every inbound route answers 503 there.

## Decision drivers

- Same security model and bounds as ADR-0099/ADR-0126; nothing parsed or stored before the request
  is authenticated.
- No new runtime dependency: `node:crypto` verifies RSA SHA-1/SHA-256, parses X.509 and signs AWS
  SigV4 (RQ-0242 X1, X2); `fetch` is built in.
- A stranger must not be able to make the API fetch anything (certificate or S3 object) or learn
  which companies exist.
- The AWS credential reaches only the process that needs it, with only `s3:GetObject` on the one
  bucket prefix.
- A compose install without provider keys must start exactly as before, including an upgrade
  from an older checkout.

## Considered options

Postmark authenticity: (a) refuse to support Postmark (no signature) — rejected: Postmark is a
common inbound provider and RQ-0177 already chose to support it documented as weaker; (b) **Basic
credentials with a strength check, constant-time comparison, optional source-address allow-list,
checked before parsing (chosen)**; (c) a secret path segment — rejected: paths are logged by
proxies, the Authorization header is not.

SES delivery: (a) SNS action carrying the message — rejected: 150 KB ceiling (RQ-0177 S11), bills
carry PDFs; (b) Lambda in the customer's account — rejected: out of scope, code outside the
product; (c) **S3 action + SNS notification, fetched by the API in the request (chosen)**;
(d) fetched by a worker job — deferred to T-0404 (durability beyond SNS's one-hour retry window;
needs the AWS secret in the worker and a new job type).

S3 client: (a) AWS SDK — rejected: a large new runtime dependency for one signed GET; (b) **SigV4
with `node:crypto`, tested against AWS's published vector (chosen)**.

Optional compose secrets: (a) `init-secrets.sh` creates empty provider files — rejected: an
upgrade without re-running it fails `docker compose up` (missing secret file); (b) plain
environment variables — rejected: keys visible in `docker inspect` and the env file (DL-1469 for
SMTP); (c) **file secrets whose path defaults to a tracked empty file `secrets/none` (chosen)**.

## Decision outcome

1. **Routes and configuration.** Both public, both configured only together with the shared
   `LF_INBOUND_EMAIL_DOMAIN`; unconfigured: 503 `inbound_webhook_not_configured`, nothing read.
   - `POST /webhooks/postmark/inbound`: `LF_POSTMARK_INBOUND_CREDENTIALS[_FILE]` = `user:password`
     (user `[A-Za-z0-9._-]{1,64}`, password ≥ 32 characters of `[A-Za-z0-9._~-]`; several
     comma-separated during a roll; anything weaker is a start-up error); optional
     `LF_POSTMARK_INBOUND_ALLOWED_IPS` (comma-separated IPv4/IPv6 addresses or CIDRs). The Postmark
     server must have "Include raw email content in JSON payload" on; its webhook URL is
     `https://user:password@<host>/webhooks/postmark/inbound`.
   - `POST /webhooks/ses/inbound`: `LF_SES_INBOUND_TOPIC_ARNS` (one or more
     `arn:aws:sns:<region>:<account>:<topic>`), `LF_SES_INBOUND_S3_BUCKET` (DNS-style, no dots),
     optional `LF_SES_INBOUND_S3_PREFIX` and `LF_SES_INBOUND_S3_REGION` (default: the first
     topic's region), `LF_SES_INBOUND_AWS_ACCESS_KEY_ID` and
     `LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY[_FILE]`. The IAM user's only permission is
     `s3:GetObject` on `arn:aws:s3:::<bucket>/<prefix>*` (+ `kms:Decrypt` on the bucket key with
     SSE-KMS); the bucket should expire objects by a lifecycle rule; the topic should sign with
     `SignatureVersion` 2. A non-empty prefix must end in `/` (start-up error otherwise; the
     receipt rule's `ObjectKeyPrefix` is set the same) and an empty prefix means a bucket used
     only for this; optional `LF_SES_INBOUND_MIN_SIGNATURE_VERSION` = `2` refuses SignatureVersion
     1 (empty or `1`: both accepted) — T-0416, amendment 1.
   - **The SNS topic is a trust root (T-0416 M-1, amendment 1).** SNS signs whatever an
     authorised publisher sends, so the topic's access policy decides who can make LedgerForce
     fetch an object and route it to a company. **Install requirement:** the topic policy allows
     `sns:Publish` only to the service principal `ses.amazonaws.com`, conditioned on
     `aws:SourceAccount` = the account that owns the receipt rule and `aws:SourceArn` = the
     receipt rule's ARN (`arn:aws:ses:<region>:<account>:receipt-rule-set/<set>:receipt-rule/<rule>`);
     the default statement that lets the owner account's principals publish is removed, and an
     explicit `Deny` of `sns:Publish` to every principal whose request does not carry that
     `aws:SourceArn` stops IAM identity policies in the same account from granting it anyway
     (RQ-0242 F9). The topic is used for nothing else. `Docs/ops/install.md` carries the
     policy.
   - Inbound provider secrets are read by an optional reader: an empty `_FILE` means "not
     configured" (rule 8). `LF_INBOUND_EMAIL_DOMAIN` with no provider configured is still a
     start-up error, now decided on the values.
2. **Bounds.** The ADR-0099 addendum rule 1 reader serves all four inbound routes with one set of
   slots, per-client caps, byte budget and timeouts (`sharedInboundLimits` over every configured
   provider; differing limits stop start-up). Each route has its own media type — Mailgun and
   SendGrid `multipart/form-data`, Postmark `application/json`, SES `text/plain` (what SNS sends)
   or `application/json` — and SES a lower per-request ceiling of 1 MiB (an SNS message is at
   most 256 KiB). The `inbound_email` rate class covers `/webhooks/postmark/*` and
   `/webhooks/ses/*`.
3. **Postmark order of checks**, each refusing before the next runs: rate limit → configured
   (503) → source address in the allow-list when one is set (403 `forbidden_source`) →
   `Authorization: Basic` present (401 `missing_credentials`) → credentials equal one configured
   pair, compared as SHA-256 digests with `timingSafeEqual`, every pair tried (401
   `bad_credentials`) → media type (415) → size (413) → slot, per-client count and byte
   reservation (503 `inbound_busy`) → body read → JSON object (400 `malformed_payload`) → `RawEmail` a non-empty string
   (403 `misconfigured_route`) → `MessageID` `[A-Za-z0-9-]{1,128}` and `OriginalRecipient` a string
   (400 `malformed_payload`) → routing by `OriginalRecipient` only (403 `unknown_recipient`) →
   receipt `(postmark, SHA-256(MessageID), company)` (conflict → 200 `duplicate`) → ingest. Every
   terminal refusal (the 406 class elsewhere) answers **403** on this route because 403 stops
   Postmark's retries (RQ-0242 F3); the body carries the same fixed code. **Amendment 1 (T-0416
   M-2):** the source and credential checks are header facts, so the shared reader runs them
   (`postmarkPreauth`) before it reserves a slot, a per-client count or any bytes and before it
   attaches a data listener; a refusal answers with `Connection: close` and reads no body byte.
   A stranger can therefore no longer hold the shared slots or byte budget that the Mailgun,
   SendGrid and SES routes need. The controller repeats the checks for a request it receives.
   The other routes keep their order (they must read the body to verify it).
4. **SES order of checks:** rate limit → configured (503) → media type (415) → size (413) → JSON
   object of strings (400 `malformed_payload`) → `Type` one of Notification /
   SubscriptionConfirmation / UnsubscribeConfirmation and equal to `x-amz-sns-message-type` when
   sent (400 `malformed_payload`) → `TopicArn` one of the configured topics (401 `bad_signature`;
   nothing fetched for an unknown topic) → `SignatureVersion` 1 or 2 (only 2 with
   `LF_SES_INBOUND_MIN_SIGNATURE_VERSION=2`), `SigningCertURL` exactly
   `https://sns.<topic region>.amazonaws.com/SimpleNotificationService-<hex>.pem`, signable values
   free of CR/LF (401 `bad_signature`) → certificate fetched (≤ 64 KiB, 10 s, bounded cache;
   network failure 502 `upstream_unavailable`; uncached URLs are budgeted per client address —
   at most 2 per rolling minute per address under a global backstop of 30 — and a cached
   certificate is always served, so one client flooding forged certificate names spends only its
   own budget and SNS's real certificate is still fetched; a definitely failed URL (HTTP 403/404,
   or a body that is not a certificate) answers its failure again for 60 s without a request, a
   transient failure (network, timeout, any other status) for at most 5 s, shorter than SNS's
   20 s retry spacing; over a budget 502 without a request — amendment 1, L-4, as corrected by
   T-0417), currently valid, RSA → RSA-SHA1/SHA256 over the
   RQ-0242 F4 string to sign (401 `bad_signature`) → `Timestamp` at most 3,900 s old and at most
   300 s ahead (401 `stale_timestamp`) → by type:
   - SubscriptionConfirmation: `SubscribeURL` must be the ConfirmSubscription URL of the same
     region and topic (401 `bad_signature`); GET it (10 s; failure 502); 200
     `subscription_confirmed`.
   - UnsubscribeConfirmation: 200 `ignored`.
   - Notification: `Message` JSON (400); `AMAZON_SES_SETUP_NOTIFICATION` → 200 `ignored`;
     otherwise `notificationType` `Received`, `receipt.action` S3 with the message's topic, the
     configured bucket and a key inside the prefix, matched on a `/` boundary, of at most 1,024
     safe characters (406 `misconfigured_route`); `receipt.recipients` 1–50 strings (400) →
     routing, every distinct resolvable recipient (406 `unknown_recipient`) → every addressed
     company already holds a linked receipt for this object: 200 `duplicate` with no S3 request
     (amendment 1, L-1) → S3 GET signed with SigV4 (10 s; non-200 or network failure 502
     `upstream_unavailable`; larger than the 26 MiB ceiling `INBOUND_BODY_LIMIT` 406
     `message_refused`; its bytes are reserved from the reader's shared byte budget — the
     declared length, or each chunk at twice its size — and no room answers 503 `inbound_busy`,
     which SNS retries, amendment 1, L-2) — before any tenant transaction — → per company: receipt
     `(ses, SHA-256(bucket/key), company)` (conflict → `duplicate`) → ingest. SNS retries only 5xx
     and 429 (RQ-0242 F6), so 406 stays terminal and 502 is retried for up to an hour.
5. **Replay record.** `app.inbound_delivery_receipt` (ADR-0126 rule 5, migrations 0093, 0097,
   0100) unchanged: inserted unlinked before the message is parsed, linked once, never deleted. Its
   provider is checked by format, so `postmark` and `ses` need no migration.
6. **Statuses and logs.** The fixed ADR-0099 reason codes plus `missing_credentials`,
   `bad_credentials`, `forbidden_source`, `malformed_payload`, `upstream_unavailable` and (SES S3
   fetch over the shared budget, amendment 1) `inbound_busy` 503.
   500 `internal_error` on an unexpected failure, logged with error class and SQLSTATE only; an S3
   or certificate failure is logged as a fixed line with the HTTP status at most — never a key,
   bucket key, address, credential or message content.
7. **Residual risks (accepted).**
   - Postmark: anyone holding the webhook URL can post any message to any inbound address of the
     deployment (there is no signature to bind the message to Postmark). The allow-list narrows
     this to Postmark's published webhook addresses; the credential should be rotated if the URL
     may have leaked; routing still needs a valid per-company token.
   - Postmark `RawEmail` is a JSON string; bytes that were not UTF-8 in an 8-bit body may not
     round-trip exactly (bills are normally 7-bit MIME). Confirmation in T-0405.
   - Postmark JSON carries the attachments twice (parsed `Attachments` and `RawEmail`), so a bill
     above about 9 MiB of attachments exceeds the 26 MiB body ceiling and is refused 413 (retried,
     then an inbound error in Postmark).
   - SES: the fetch runs in the request; if S3 is unavailable longer than the topic's retry policy
     (≤ 1 h) the message stays in the bucket and must be re-driven by hand (T-0404 for a durable
     worker fetch). SignatureVersion 1 (SHA-1) is accepted while topics default to it, unless the
     operator sets `LF_SES_INBOUND_MIN_SIGNATURE_VERSION=2` (amendment 1).
   - **SES: the SNS topic policy is a trust root (amendment 1, M-1).** Any principal allowed to
     `sns:Publish` on a configured topic can post a correctly signed `Received` notification that
     names any object under the prefix and any `bills-<token>@` recipients, and LedgerForce will
     fetch and ingest it for those companies: the object-to-recipient binding holds only because
     SES is the only publisher. LedgerForce cannot see the topic policy, so this rests on the
     install requirement in rule 1; an administrator of the AWS account can still change the
     policy (or write objects under the prefix) — that account is inside the trust boundary.
     Routing still needs a valid per-company token, and ingestion stays once per object and
     company.
   - SNS string-to-sign trailing newline follows AWS's validator code; confirmation in T-0405.
8. **Compose (T-0356).** The api gets `LF_MAILGUN_SIGNING_KEY_FILE`,
   `LF_SENDGRID_INBOUND_PUBLIC_KEY_FILE`, `LF_POSTMARK_INBOUND_CREDENTIALS_FILE` and
   `LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY_FILE` from compose secrets whose file is
   `${LF_<NAME>_SECRET:-./secrets/none}` (tracked empty file), plus `LF_INBOUND_EMAIL_DOMAIN` and
   the SES/Postmark plain settings, empty by default. Only `api` mounts them. `init-secrets.sh`
   creates no provider key.
9. **Unchanged.** ADR-0099 addendum rules 3 (nothing inside the message — including SES verdicts
   or Postmark's parsed fields — is evidence of origin), 5 (Message-ID reuse) and 6 (no content in
   logs).

### Consequences

- Good: four transports with one security model, one receipt table, one reader; no dependency;
  the AWS credential is read-only on one prefix; a compose install can enable any provider.
- Bad: Postmark is weaker than the signed transports (documented, rule 7); the SES fetch is
  bounded by SNS's retry window until T-0404.

## Amendment 1 (2026-12-14, T-0416) — security review 1 follow-ups

Security review 1 of T-0224 (`.agent/evidence/T-0224/security-review-1.md`) passed with two
medium, five low and five info items. T-0416 closes these (DL-1521..DL-1523, RQ-0242 addendum F9–F11):

| Item | Change | Where |
|---|---|---|
| M-1 | SNS topic access policy: only `ses.amazonaws.com` with `aws:SourceAccount` and `aws:SourceArn`, default statement removed, explicit deny for every other publisher; residual risk stated | rules 1, 7; `Docs/ops/install.md` |
| M-2 | Postmark source and credentials checked by the reader before any slot, count, byte reservation or body byte | rule 3; `apps/api/src/security/inbound-body.ts` (`preauth`), `postmarkPreauth` |
| L-1 | A fully delivered SES notification answers `duplicate` without an S3 GET | rule 4; `deliveredBefore` |
| L-2 | S3 bytes reserved from the shared byte budget; no room 503 `inbound_busy` | rules 4, 6; `inboundReserveOf`, `s3ObjectFetcher` |
| L-3 | `LF_SES_INBOUND_MIN_SIGNATURE_VERSION=2` refuses SignatureVersion 1 | rules 1, 4, 7; compose, env example |
| L-4 | New certificate URLs budgeted per client address (2 per minute) under a global backstop (30); cached certificates always served; definite failures (403/404, not a certificate) remembered 60 s, transient ones at most 5 s. *Corrected by T-0417 (re-review N-1, N-2; DL-1511, DL-1512): the first version had one global budget of 10 per minute, which one client could exhaust, and cached every failure for 60 s.* | rule 4; `snsCertificateFetcher` |
| L-5 | Prefix must end in `/`; keys matched on a `/` boundary | rules 1, 4; config, `sesReceipt` |
| Info I-1 | 25 MiB in rule 4 corrected to the code's 26 MiB (`INBOUND_BODY_LIMIT`) | rule 4 |

I-2..I-5 (placeholder secret file check, certificate subject, STS credentials, `MessageAttributes`)
stay as optional hardening: I-4 is T-0404's scope; the others change no trust decision.

## Amendment 2 (2026-12-14, T-0417 re-review) — residual risks N-3 and N-4

The independent re-review of T-0417 (`.agent/evidence/T-0417/security-review-1.md`) passed; the acceptance
conditioned by DL-1525 is now unconditional (DL-1530). Rule 7 (residual risks) additionally lists:

- **N-3 (Low):** about 15 client addresses can still exhaust the global backstop of 30 new certificate URLs a
  minute, and over IPv6 one subscriber can hold many addresses in one /64. It matters only while the certificate
  cache is cold (restart, SNS certificate rotation); the email stays in S3. Hardening is carded as T-0418.
- **N-4 (Low):** if the TLS proxy in front of the bundled nginx does not append `X-Forwarded-For` while
  `LF_TRUST_PROXY_HOPS` stays at 1, every caller shares one address and SNS shares the per-client budget with any
  attacker. Such a setup must append the header and set `LF_TRUST_PROXY_HOPS=2` (install note in T-0418).

## Amendment 3 (2026-12-15, T-0418) — certificate budget keyed on the IPv6 /64, shared-URL reserve, front-proxy note

This amendment adds to rules 4 and 7; their accepted text above is unchanged and is read with
these additions (DL-1531..DL-1533, RQ-0242 F14). It closes the hardening that amendment 2 carded.

- **Rule 4, certificate budget (N-3).** The per-client budget of 2 new certificate URLs per rolling
  minute is keyed on the client's **IPv4 address** (an `::ffff:`-mapped IPv4 address counts as that
  IPv4 address) or its **IPv6 /64** (`certificateBudgetKey`), so all addresses of one IPv6
  subscriber share one budget. Of the global backstop of 30, **10 are reserved** for certificate
  URLs that at least 2 distinct budget keys asked for within the minute (`sharedReservePerMinute`,
  default a third of the backstop); URLs asked for by one key alone may use the other 20. Every
  new-URL attempt that passes the client's own check is charged to that client even when the
  backstop refuses it, and the askers of at most 512 uncached URLs are remembered (oldest dropped),
  so memory stays bounded. A cached certificate and a remembered failure still answer before any
  budget. Effect: forged names from any number of addresses in one /64 cost 2 requests a minute,
  and when many /64s flood made-up names, SNS's retry from a second address of its own makes the
  real URL shared and it is fetched from the reserve (SS-PLAT-392, SS-PLAT-393).
- **Rule 7, residual risks — N-3 restated.** An attacker holding about 20 distinct /64s (a single
  /56 holds 256) who knows a configured topic ARN and coordinates repeated forged names across
  them can still spend the reserve while the certificate cache is cold (restart or SNS certificate
  rotation); if SNS keeps retrying from one address only, it waits for a quiet minute. The email
  stays in S3 and SNS retries for up to an hour with a custom delivery policy; allowing only SNS's
  published ranges at the proxy closes it. The `inbound_email` rate class keeps the full-address
  key (T-0421).
- **Rule 7, residual risks — N-4 addressed by documentation.** `Docs/ops/install.md` now states
  that a TLS proxy in front of the bundled nginx must append `X-Forwarded-For` and that
  `LF_TRUST_PROXY_HOPS` must then be 2, and the SES section says why (SS-PLAT-394). A deployment
  that ignores it still collapses every caller into one key; that remains an operator
  misconfiguration.
- Validation: `packages/modules/ap/src/ses-inbound.test.ts` (SS-PLAT-392, SS-PLAT-393),
  `infra/test/install-contract.test.ts` (SS-PLAT-394); evidence `.agent/evidence/T-0418/`.
  Links: T-0418, T-0421, DL-1531..DL-1533, `.agent/evidence/T-0417/security-review-1.md`.

## Amendment 4 (2026-12-15, T-0422) — bounded asker state (N-5); amendment 3 wording corrected

The security review of T-0418 (`.agent/evidence/T-0418/security-review-1.md`, FAIL on N-5,
Medium) found that amendment 3's asker record kept every client that asked for an uncached URL and
walked them all on each ask, so many /64s asking for one URL that stays refused made each request
O(n) and could stall the API's event loop (about 800 requests a second). This amendment adds to
rule 4 and corrects amendment 3's text by addition; amendment 3 itself is unchanged (DL-1549,
DL-1550, RQ-0242 F15).

- **Rule 4, bounded state (N-5).** The certificate budget (`certificateBudget`) keeps, per uncached
  URL, only its **4 most recent distinct askers** inside the minute ("shared" needs 2), and it
  keeps the URL map (512) and the client map (1,024) in least-recently-touched order. Entries
  untouched for a minute are dropped from the front and, when a map is still full, its oldest
  entry is dropped: no ask scans a whole map. Every ask therefore costs O(1) amortised, and the
  whole state is bounded at 1,024 clients × 2 timestamps plus 512 URLs × 4 askers
  (SS-PLAT-399, SS-PLAT-400).
- **Correction to amendment 3, "memory stays bounded".** That sentence held per client, not in
  total: the per-URL asker record had no cap (N-5, fixed above). The 1,024-client cap also means
  an attacker cycling more than 1,024 keys a minute pushes out older keys and so restarts their
  per-client budgets; the global backstop of 30 still bounds outbound requests.
- **Correction to amendment 3's residual (rule 7, N-3).** The threshold is about **20 distinct
  budget keys: about 20 IPv4 addresses, or about 20 IPv6 /64s** (a single /56 holds 256, a /48
  65,536, and tunnel brokers hand out /48s free). With them, an attacker who knows a configured
  topic ARN can fill the backstop and the shared reserve while the certificate cache is cold.
  A NAT46/SIIT front end that presents all IPv4 clients from one IPv6 /64 would merge them into one
  key (review I-1); such a proxy must pass the IPv4 client address in `X-Forwarded-For`.
- **Correction to amendment 3, "allowing only SNS's published ranges at the proxy closes it".** That
  claim is withdrawn. AWS's published `ip-ranges.json` lists no separate SNS service; SNS
  deliveries come from the region's general `AMAZON` ranges, which any AWS customer can also send
  from. A proxy allow-list of those ranges narrows the attacker to AWS-hosted sources but does not
  close the residual. The remaining mitigations are SNS's retries (a custom delivery policy retries
  for up to an hour; the email stays in S3) and manual re-drive. T-0405 confirms the SNS source
  addresses live.
- Validation: `packages/modules/ap/src/ses-inbound.test.ts` (SS-PLAT-399, SS-PLAT-400); evidence
  `.agent/evidence/T-0422/` (RED, mutations, reports). Links: T-0422, DL-1549, DL-1550.

## Amendment 5 (2026-12-15, T-0429, T-0421) — note on evicting SNS's URL entry; inbound rate class on the IPv6 /64

Status of this amendment: **proposed** until its independent security review (DL-0691); the
accepted text above is unchanged (DL-1553, DL-1554, RQ-0242 F16, F17).

**Review outcome (2026-12-15, DL-1556).** The independent review
(`.agent/evidence/T-0429/security-review-1.md`) passed with one Low finding, L-A, closed by this
paragraph, and this amendment is **accepted**. Added residual (rule 7): a co-tenant inside a provider's
IPv6 /64 can deliberately exhaust that /64's `inbound_email` budget (60 a minute, checked before
credentials and signatures) and, on the Mailgun, SendGrid and SES routes, hold its upload slot; the
provider then sees 429/503 and retries, and under SNS's default policy a sustained attack drops the
notification (the email stays in S3 and needs a manual re-drive). Only the slot is configurable
(`LF_INBOUND_MAX_PER_CLIENT`); the 60-a-minute rate is not. Remedy: allow-list the provider at the
proxy, or have it deliver over IPv4. An environment override for the rate is a possible follow-up.

- **Note to amendment 4, rule 7 residual (T-0422 re-review I-1).** "Shared" detection can also be
  defeated by evicting SNS's refused URL entry from the 512-URL map: about 256 keys asking for
  512 new URLs within SNS's 20 s retry gap do it, which is costlier than the existing ~20-key
  residual and covered by it.
- **SS-PLAT-399 is deterministic (T-0429, I-2).** The constant per-ask cost of amendment 4 is
  proven by an operation count (`certificateBudget().workDone()`, test-only): at most 7
  operations per ask with full maps, over 40,000 asks. The wall-clock ratio stays as a benchmark
  under 10x (DL-1552).
- **Rule 2 / rule 4, inbound rate class (T-0421).** The `inbound_email` rate class (60 a minute)
  and the inbound reader's per-client upload slot now count an IPv6 client as its /64, with the
  certificate budget's key (`inboundClientKey` → `clientNetworkKey` in `@ledgerforce/shared/net`);
  IPv4 stays per address. This replaces amendment 3's "The `inbound_email` rate class keeps the
  full-address key (T-0421)". The `auth`, `mutating` and `webhook` classes are unchanged
  (ADR-0054 note of the same date). Residual: a provider delivering over IPv6 from one /64
  shares 60 requests a minute and one upload in flight there; it is answered 429/503 and retries,
  and `LF_INBOUND_MAX_PER_CLIENT` raises the slot (install note).
- Validation: `packages/modules/ap/src/ses-inbound.test.ts` (SS-PLAT-399),
  `apps/api/src/security/rate-limit.test.ts` and `inbound-body.test.ts` (SS-PLAT-401); evidence
  `.agent/evidence/T-0429/`, `.agent/evidence/T-0421/` (RED, mutations). Links: T-0429, T-0421,
  DL-1552..DL-1555.

## Validation

- `packages/modules/ap/src/postmark-inbound.test.ts` — credentials parsing and strength,
  constant-time match over several pairs, allow-list, payload checks, 403 mapping.
- `packages/modules/ap/src/ses-inbound.test.ts` — SNS string to sign (both types, Subject
  present/absent), SignatureVersion 1 and 2 with a run-time RSA certificate, every refused
  certificate URL, CR/LF injection, unknown topic fetches nothing, stale/future timestamps,
  SubscribeURL pinning, notification shape checks.
- `packages/modules/ap/src/aws-sigv4.test.ts` — AWS's S3 GET Object SigV4 vector (RQ-0242 S10/X1);
  key encoding; bounded fetch.
- `apps/api/src/ap/postmark-inbound.db.test.ts`, `apps/api/src/ap/ses-inbound.db.test.ts` —
  SS-PLAT-368..370 end to end on real PostgreSQL as lf_app.
- `infra/test/install-contract.test.ts` — SS-PLAT-371 (T-0356).
- Amendment 1 (T-0416): `apps/api/src/security/inbound-body.test.ts` and
  `apps/api/src/ap/postmark-inbound.db.test.ts` (SS-PLAT-382: no body byte, no slot for an
  unauthenticated Postmark request), `apps/api/src/ap/ses-inbound.db.test.ts` and
  `packages/modules/ap/src/aws-sigv4.test.ts` (SS-PLAT-383), `packages/modules/ap/src/ses-inbound.test.ts`
  and `apps/api/src/config.inbound-providers.test.ts` (SS-PLAT-384, SS-PLAT-385).

## Links

RQ-0242, RQ-0177, RQ-0181, ADR-0099 (+ addendum), ADR-0126, ADR-0054, DL-0691, DL-1490..DL-1494,
DL-1520..DL-1525, DL-1511, DL-1512, T-0224, T-0356, T-0404, T-0405, T-0416, T-0417, design §6,
UC-05.
