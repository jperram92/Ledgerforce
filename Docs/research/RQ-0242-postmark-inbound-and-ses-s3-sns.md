---
id: RQ-0242
title: Postmark inbound (Basic credentials) and AWS SES receiving via S3 + SNS - payloads, authenticity, retries, S3 fetch with least privilege; optional compose secrets
status: answered
opened: 2026-12-13
resolved: 2026-12-13
opened_by: claude
linked_tasks: [T-0224, T-0356, T-0404, T-0405, T-0416, T-0417, T-0418, T-0421, T-0422, T-0429]
linked_adrs: [ADR-0139, ADR-0126, ADR-0099, ADR-0054]
superseded_by:
---

# RQ-0242 — Postmark inbound and AWS SES (S3 + SNS) as bills-inbox transports; optional compose secrets

## Question

T-0224 adds the third and fourth SaaS transports of the bills inbox; T-0356 makes the compose
install pass the inbound provider keys to the `api`. RQ-0177 (S9, S11) and RQ-0181 (S7) left the
vendor pages unread (hosts unreachable). Open points:

- **Q1 Postmark payload.** Field names of the inbound webhook JSON; where the raw message and the
  envelope recipient are; which id is stable across retries.
- **Q2 Postmark authenticity.** Is there any signature? How are Basic credentials sent?
- **Q3 Postmark retries.** Which answers are retried, for how long, and which stops retries?
- **Q4 SNS signature.** Exact string to sign per message type, SignatureVersion 1 vs 2, how the
  signing certificate is located and which URLs may be trusted.
- **Q5 SES S3 action notification.** Shape of the `Received` notification (bucket, key, topic,
  recipients); does it carry the message?
- **Q6 SNS retries and timing.** Which answers are retried, for how long — what timestamp window
  is safe? How is a subscription confirmed?
- **Q7 S3 fetch without a new dependency.** Can the raw message be fetched with AWS Signature
  Version 4 using `node:crypto` only, and what IAM policy is least privilege?
- **Q8 Optional compose secrets (T-0356).** What does Docker Compose do when a secret's file is
  missing, and how can a provider key be optional without breaking `docker compose up`?

## Why it matters

Design §6: a public webhook's authenticity, replay guard, routing and resource bounds are its
whole security model (ADR-0099, ADR-0126). UC-05: a lost or duplicated bill email is a lost or
duplicated payable. AGENTS.md §4: no new runtime dependency without an ADR (an AWS SDK would be
one).

## Sources consulted

Network note (2026-12-13): `postmarkapp.com`, `docs.aws.amazon.com` and `docs.amazonaws.cn` did
**not** resolve from this session (web fetcher "getaddrinfo ENOTFOUND"). GitHub raw content and
web search were reachable. Vendor facts therefore come from vendor-owned source code on GitHub,
open-source implementations, and web-search extracts of the vendor pages, marked as such. Nothing
below is claimed as read verbatim from a vendor page.

| # | Source (URL or command) | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | https://raw.githubusercontent.com/ActiveCampaign/postmark.js/main/src/client/models/webhooks/payload/InboundWebhook.ts | 2026-12-13 | source code (vendor SDK) | `InboundWebhook` fields: `From`, `To`, `ToFull[]`, `Cc`, `CcFull[]`, `Bcc`, `BccFull[]`, `OriginalRecipient`, `Subject`, `MailboxHash`, `MessageID`, `MessageStream`, `RawEmail?` (optional), `TextBody`, `HtmlBody`, `Headers[]`, `Attachments[]`. |
| S2 | https://raw.githubusercontent.com/rails/rails/main/actionmailbox/app/controllers/action_mailbox/ingresses/postmark/inbound_emails_controller.rb | 2026-12-13 | source code (production framework) | Postmark ingress authenticated **only by HTTP Basic credentials** put in the webhook URL (`https://user:PASSWORD@host/path`), "insecure over unencrypted HTTP … only use over HTTPS"; requires `RawEmail` ("check the box labeled *Include raw email content in JSON payload*"); reads `RawEmail` as bytes (ASCII-8BIT) and `OriginalRecipient` as the envelope recipient; answers 422 without `RawEmail`. |
| S3 | Web search "Postmark inbound webhook retry 403 stop retrying …" → extracts of postmarkapp.com/support/article/understanding-inbound-webhook-retries-in-postmark and postmarkapp.com/developer/webhooks/inbound-webhook | 2026-12-13 | primary (search extract) | "If we receive a 403 Forbidden response, retries stop immediately"; otherwise up to 10 retries over about 10.5 hours (an older post: 12 hours); schedule not configurable; after retries the message is an inbound error that can be retried by `PUT /messages/inbound/{messageid}/retry`. |
| S4 | RQ-0177 S9 (search extract of postmarkapp.com support "attachment and email size limits" and the Rails docs) | 2026-11-16 | primary (extract) | No HMAC signature on Postmark inbound; Basic credentials over HTTPS and optional IP allowlisting; inbound messages up to 35 MB. |
| S5 | https://raw.githubusercontent.com/aws/aws-js-sns-message-validator/master/index.js (npm `sns-validator` 0.3.6, AWS-owned repository) | 2026-12-13 | source code (vendor) | Supported types `Notification`, `SubscriptionConfirmation`, `UnsubscribeConfirmation`; required keys `Message, MessageId, Timestamp, TopicArn, Type, Signature, SigningCertURL, SignatureVersion`; signable keys — Notification: `Message, MessageId, Subject (if present), Timestamp, TopicArn, Type`; (Un)SubscriptionConfirmation: `Message, MessageId, SubscribeURL, Timestamp, Token, TopicArn, Type`; each appended as `key + "\n" + value + "\n"`; SignatureVersion `1` → RSA-SHA1, `2` → RSA-SHA256; signed values other than Message/Subject must not contain CR/LF; certificate URL must be `https:`, no userinfo, no query, no fragment, path ending `.pem`, host matching `^sns\.[a-zA-Z0-9\-]{3,}\.amazonaws\.com(\.cn)?$`; certificate at most 64 KiB, fetched with a 10 s timeout and cached by URL. |
| S6 | Web search "Amazon SNS verify message signature SignatureVersion 2 …" and "SNS signature string to sign order …" → extracts of docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html (+ translations) | 2026-12-13 | primary (search extract) | Same field lists as S5, byte-sorted by key; SignatureVersion selects SHA1 (1) or SHA256 (2); public key from the certificate at `SigningCertURL`; URLs not from an AWS domain must be rejected; confirmation messages must be verified too. One extract says "no newline at the end of the string" — contradicted by AWS's own validator (S5), which appends `\n` after every value; S5 is code that verifies real messages, so it wins (see F4). |
| S7 | Web search "SES receiving notification S3 action objectKey bucketName …" → extracts of docs.aws.amazon.com/ses/latest/dg/receiving-email-notifications-contents.html, …-examples, API_S3Action | 2026-12-13 | primary (search extract) | All receiving notifications are SNS JSON; `notificationType` `Received`; `receipt.action` = `{type: "S3", topicArn, bucketName, objectKey}` (bucketName only for S3); the S3 notification **does not contain the message**; the S3 action takes BucketName, optional ObjectKeyPrefix, TopicArn, KmsKeyArn; default maximum message size for S3 is 40 MB; objectKey is the prefix plus the SES message id. |
| S8 | RQ-0177 S11 (search extract of SES "Publish to Amazon SNS topic action") | 2026-11-16 | primary (extract) | The SNS action carries the MIME only up to 150 KB; larger mail needs the S3 action; SNS messages signed with X.509, SignatureVersion 1/2; receipt notifications carry SPF, DKIM, spam and virus verdicts. |
| S9 | Web search "Amazon SNS HTTP/S delivery retry policy which status codes are retried …" → extracts of docs.aws.amazon.com/sns/latest/dg/sns-message-delivery-retries.html and SendMessageToHttp.retry | 2026-12-13 | primary (search extract) | SNS retries **5xx and 429**; "all other errors are considered as permanent failures and retries will not be attempted"; default HTTP/S policy 3 retries, 20 s apart; numRetries 0–100; total retry time for an HTTP/S endpoint **cannot exceed 3,600 s**; afterwards the message is dropped unless a dead-letter queue is attached. |
| S10 | AWS Signature Version 4 header example for S3 GET Object (bucket `examplebucket`, key `/test.txt`, `Range: bytes=0-9`, date `20130524T000000Z`, AWS's documentation example credentials) — reproduced in X1 | 2026-12-13 | vendor test vector (from the S3 API reference "Signature Calculations for the Authorization Header", recalled and reproduced) | Canonical request hash `7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972`, signature `f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41`. |
| S11 | Repository: ADR-0099 (+ addendum), ADR-0126, `packages/modules/ap/src/{inbound-webhook,sendgrid-inbound}.ts`, `apps/api/src/security/inbound-body.ts`, migrations 0093/0097/0100, `packages/db/src/env.ts` (`readSecret` refuses an empty `_FILE`), `infra/compose/compose.yaml` | 2026-12-13 | repository | Receipt table checks provider by format (`^[a-z][a-z0-9_]{1,31}$`), so `postmark` and `ses` need no migration; shared reader accepts only multipart; compose secrets are files under `./secrets/`. |
| S12 | Docker documentation on compose secrets (`secrets: <name>: file:`), as known from the Compose specification: a file secret is bind-mounted read-only at `/run/secrets/<name>`; compose variables are interpolated in the file path (`${VAR:-default}`); a relative path resolves against the compose file's directory | 2026-12-13 | specification (recalled; docs.docker.com not fetched) | A file-based secret whose source file does not exist fails container creation (bind source path does not exist), so a provider key cannot simply be "a secret file the operator may leave out". |
| X1 | Spike: `node -e` building the S10 canonical request and string to sign with `node:crypto` (HMAC-SHA256 key derivation `AWS4`+secret → date → region → service → `aws4_request`) | 2026-12-13 | experiment | Canonical request hash and signature equal S10 byte for byte. SigV4 needs no SDK; the vector becomes a unit test (credentials assembled from parts, gate 7). |
| X2 | Spike (unit test `ses-inbound.test.ts`): an RSA-2048 key pair, a self-signed X.509 certificate built as DER with a small ASN.1 writer, parsed by `node:crypto` `X509Certificate`; SNS messages signed per S5 with SHA1 and SHA256 | 2026-12-13 | experiment | `X509Certificate` parses the DER, exposes the RSA public key and validity dates; `verify('RSA-SHA256'/'RSA-SHA1')` accepts the S5 string to sign and refuses any changed field. No certificate or private key needs to be committed. |

## Findings

1. **Q1 — Postmark payload.** JSON (`application/json`) with `MessageID` (Postmark's id of the
   inbound message), `OriginalRecipient` (the envelope recipient Postmark received for), `To` /
   `ToFull` (header recipients), and `RawEmail` only when the server's "Include raw email content
   in JSON payload" option is on (S1, S2). `RawEmail` is the full RFC 822 message as a JSON
   string; Rails reads it as bytes (S2). *Decision:* route by `OriginalRecipient` only (header
   `To`/`Cc` are sender-controlled); require `RawEmail` (absent → `misconfigured_route`); the
   replay key is SHA-256 of `MessageID` (the id Postmark's own retry API uses, S3, so it is stable
   across retries). `RawEmail` is turned back into bytes as UTF-8; MIME bodies of bills are 7-bit
   (base64 attachments), so the bytes are exact; an 8-bit body whose bytes were not UTF-8 may not
   round-trip exactly (recorded in ADR-0139 as a limitation).
2. **Q2 — Postmark authenticity.** There is **no signature** (S2, S4). The only credential is HTTP
   Basic in the webhook URL, sent by Postmark as `Authorization: Basic …` over TLS. This is weaker
   than Mailgun/SendGrid: anyone holding the URL can post any message and any recipient. Mitigations
   chosen: a long random password (≥ 32 characters from an unambiguous alphabet, checked at
   start-up), constant-time comparison of SHA-256 digests (no length oracle), several credentials
   during a roll, optional source-address allow-list (`LF_POSTMARK_INBOUND_ALLOWED_IPS`, CIDRs,
   checked against the same client address as the rate limiter), credentials checked before the
   JSON is parsed, routing only by a random per-company token (a credential holder still cannot
   learn which tokens exist: unknown answers are uniform).
3. **Q3 — Postmark retries.** Non-2xx is retried up to 10 times over about 10.5 h, except **403**,
   which stops retries at once (S3). *Decision:* every terminal refusal (the ADR-0099 406 class:
   unknown recipient, refused message, misconfigured route, replayed) answers **403** on the
   Postmark route with the same fixed error code, so Postmark stops; credential failures answer
   401 (retried — a credential fixed within the window still delivers); transient failures 5xx.
   An accepted message that arrives again (our 2xx was lost) answers 200 `duplicate`.
4. **Q4 — SNS signature.** String to sign: for each signable key in the order of S5 (byte order of
   the key names), present in the message, `key\nvalue\n`; Notification: Message, MessageId,
   Subject (only if present), Timestamp, TopicArn, Type; (Un)SubscriptionConfirmation: Message,
   MessageId, SubscribeURL, Timestamp, Token, TopicArn, Type. SignatureVersion `1` = RSA-SHA1,
   `2` = RSA-SHA256 (S5, S6). The trailing `\n` follows AWS's own validator (S5) against one search
   extract (S6); a live check is carded (**T-0405**). Signed values other than Message/Subject with
   CR/LF are refused (S5: prevents shifting text between fields). *Decision:* stricter than S5 —
   the topic must be one of the configured topic ARNs (checked **before** any certificate fetch, so
   a stranger cannot make the API fetch anything), and the certificate URL host must be exactly
   `sns.<region>.amazonaws.com` where `<region>` is the region of that configured topic ARN, with
   path `/SimpleNotificationService-<hex>.pem`, https, default port, no userinfo, query or fragment.
   The certificate is fetched over TLS (the host's own certificate authenticates it), at most
   64 KiB, 10 s timeout, cached by URL (bounded), and must be currently valid with an RSA key.
   SignatureVersion 1 (SHA-1) is accepted because SNS topics sign with version 1 unless the topic
   owner sets `SignatureVersion=2` (S6 search extract of the AWS security blog); ADR-0139 tells the
   operator to set version 2, and `LF_SES_INBOUND_SIGNATURE_V1=refuse` is not added — the topic is
   pinned, and a SHA-1 second-preimage forgery of an AWS signature is not a practical attack today.
5. **Q5 — SES notification.** `Message` is a JSON string `{notificationType: "Received", mail:
   {messageId, …}, receipt: {recipients: [...], action: {type: "S3", topicArn, bucketName,
   objectKey}, spfVerdict, dkimVerdict, spamVerdict, virusVerdict, …}}` without the message (S7).
   SES also publishes a one-off `AMAZON_SES_SETUP_NOTIFICATION` when the rule is created
   (recalled; answered 200 `ignored`). *Decision:* `receipt.recipients` (the envelope recipients the
   rule matched) are the only routing input; action must be S3, its topic equal to the message's
   (pinned) TopicArn, its bucket equal to the configured bucket and its key inside the configured
   prefix; the replay key is SHA-256 of `bucket/objectKey` — the object that is fetched. SES's
   verdicts are not trusted for origin (ADR-0099 addendum rule 3).
6. **Q6 — SNS retries and timing.** SNS retries only 5xx and 429; any other 4xx is permanent (S9),
   so terminal refusals keep 406 and transient failures (certificate or S3 unreachable) answer 502
   `upstream_unavailable`. The longest retry policy is 3,600 s (S9) and a retry repeats the
   originally signed message (same Timestamp), so a ±300 s window would refuse legitimate late
   retries. *Decision:* accept a Timestamp up to 3,900 s old (policy maximum plus 300 s skew) and at
   most 300 s in the future; the permanent receipt is the replay guard, so the wider window adds no
   replay. SubscriptionConfirmation is verified like a notification, then confirmed by a GET of its
   `SubscribeURL`, which must be `https://sns.<region>.amazonaws.com/?Action=ConfirmSubscription&
   TopicArn=<the same topic>&Token=…` (anything else is refused, so the confirmation cannot be used
   to make the API request another URL). UnsubscribeConfirmation is verified and answered 200
   `ignored`.
7. **Q7 — S3 fetch.** SigV4 (S10, X1) with `node:crypto` signs `GET https://<bucket>.s3.<region>.
   amazonaws.com/<key>` (virtual-hosted style; bucket names with dots are refused at start-up
   because the S3 wildcard certificate does not cover them). Least privilege: a dedicated IAM user
   (or later a role, T-0404) with exactly `s3:GetObject` on `arn:aws:s3:::<bucket>/<prefix>*`, no
   list, no write, no other bucket; the bucket should expire objects by a lifecycle rule (they hold
   supplier mail); SSE-KMS needs `kms:Decrypt` on that key only. The fetch is bounded: 10 s
   timeout, size ≤ the 25 MiB message ceiling (`INBOUND_BODY_LIMIT`; SES allows 40 MB, a bigger
   message is refused 406 `message_refused` and stays in the bucket), and it runs before any tenant
   transaction is opened. The card asked for a worker fetch ("enqueues the S3 fetch"); fetching in
   the request keeps the AWS secret in the `api` only and needs no new job type, while SNS's own
   retries (5xx, up to an hour) cover a transient S3 failure and the object stays in the bucket for a
   manual re-drive. A durable worker fetch with longer retries is carded (**T-0404**) rather than
   built now.
8. **Q8 — optional compose secrets.** A missing secret file fails `docker compose up` (S12), and the
   API's `readSecret` refuses an empty `_FILE` (S11). *Decision:* every provider secret is declared
   with `file: ${LF_<NAME>_SECRET:-./secrets/none}` where `infra/compose/secrets/none` is a
   tracked, empty file: with nothing set the stack starts as today (an upgrade from an older
   checkout needs no new files), the `api` sees an empty secret file and treats that provider as
   not configured (503). To enable a provider the operator writes the key into a file under
   `infra/compose/secrets/` and names it in `ledgerforce.env`. The API reads these inbound provider
   secrets with an "optional" reader (empty file = unset); `LF_INBOUND_EMAIL_DOMAIN` set while every
   provider secret is empty remains a start-up error (checked on the values, not the variable
   names). `init-secrets.sh` does not create provider keys.

## Conclusion / decision

- `POST /webhooks/postmark/inbound` (Basic credentials `LF_POSTMARK_INBOUND_CREDENTIALS[_FILE]`,
  `user:password`, comma-separated during a roll; optional `LF_POSTMARK_INBOUND_ALLOWED_IPS`) and
  `POST /webhooks/ses/inbound` (`LF_SES_INBOUND_TOPIC_ARNS`, `LF_SES_INBOUND_S3_BUCKET`, optional
  `LF_SES_INBOUND_S3_PREFIX` and `LF_SES_INBOUND_S3_REGION`, `LF_SES_INBOUND_AWS_ACCESS_KEY_ID` and
  `LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY[_FILE]`), both with the shared `LF_INBOUND_EMAIL_DOMAIN`,
  the shared body reader and limits, the `inbound_email` rate class, `app.inbound_delivery_receipt`
  (insert unlinked, link once) and `app.bill_inbox_route()`; no migration; no new dependency.
- Security ADR-0139 (independent review follows, DL-0691).
- Compose: optional file secrets defaulting to the tracked empty `secrets/none` (T-0356).

## Confidence

`high`: SNS string to sign, algorithms, URL rules (AWS's own validator code), SigV4 (reproduced
vector), Postmark field names (vendor SDK). `medium-high`: Postmark Basic-only authenticity and 403
semantics (framework code + search extracts). `medium`: SNS retry statuses and the 3,600 s cap
(search extracts), SES notification shape (search extracts), compose missing-file behaviour
(recalled specification). `low`: whether SNS still defaults topics to SignatureVersion 1.

## Addendum 2026-12-14 (T-0416) — security review 1 follow-ups

Security review 1 of T-0224 (`.agent/evidence/T-0224/security-review-1.md`) asked three new
questions. `docs.aws.amazon.com` still did not resolve from this session (getaddrinfo ENOTFOUND,
2026-12-14); facts below come from web-search extracts of the AWS pages and from recalled IAM
semantics, marked as such.

| # | Source (URL or command) | Accessed | Kind | What it says |
|---|---|---|---|---|
| S13 | Web search "SES email receiving SNS topic policy ses.amazonaws.com AWS:SourceAccount AWS:SourceArn receipt-rule-set" → extracts of docs.aws.amazon.com/ses/latest/DeveloperGuide/receiving-email-permissions.html and …/receiving-email-action-sns.html | 2026-12-14 | primary (search extract) | The topic policy statement for SES receiving is `Effect: Allow`, `Principal: {Service: ses.amazonaws.com}`, `Action: sns:Publish`, `Resource: <topic ARN>` with a condition on `AWS:SourceAccount` and `AWS:SourceArn` = `arn:aws:ses:<region>:<account>:receipt-rule-set/<rule set>:receipt-rule/<rule>`; a topic in the same account needs no policy change ("if you own the topic you don't need to do anything") because the default policy already lets the owner account publish; a cross-account topic needs the policy; the topic must be in the receipt rule's region; an SSE-KMS topic needs the key policy to allow SES. |
| S14 | AWS IAM policy evaluation logic (recalled; docs.aws.amazon.com not fetched) | 2026-12-14 | specification (recalled) | Within one account a request is allowed if an identity policy **or** the resource policy allows it and no policy denies it; an explicit `Deny` in the resource policy overrides any `Allow`; a negated condition operator (`StringNotEquals`) on a key absent from the request evaluates to true, so a `Deny` with `StringNotEquals aws:SourceArn` applies to every caller that is not a service acting for that ARN. |
| S15 | `.agent/evidence/T-0224/security-review-1.md` and AWS's `aws-js-sns-message-validator` (S5) | 2026-12-14 | repository (independent review) | M-1 topic policy as an unstated trust root; M-2 Postmark body read before the header-only credential is checked; L-1..L-5; I-1 25 vs 26 MiB. |

### Findings

9. **F9 — Who may publish to the topic (M-1).** SNS signs every message an authorised publisher
   posts (S5, S13), so the signature proves "this topic", not "SES". The default topic policy lets
   any principal of the owner account publish (S13: no change needed for an own topic), and an
   IAM identity policy in that account can grant `sns:Publish` regardless of the topic policy
   (S14). *Decision:* an install requirement in ADR-0139 rule 1 and `Docs/ops/install.md`: replace
   the topic policy with (a) `Allow` `sns:Publish` to `Service: ses.amazonaws.com` with
   `StringEquals` `aws:SourceAccount` = the account and `aws:SourceArn` = the receipt rule ARN
   (S13), and (b) `Deny` `sns:Publish` to `Principal: *` with `StringNotEquals` `aws:SourceArn` =
   that rule ARN (S14), so no identity policy can grant it either; the topic serves nothing else.
   LedgerForce cannot check the policy, so the remainder is a stated residual risk (ADR-0139 rule
   7): an administrator of that account is inside the trust boundary. Comparable systems: AWS's
   own validator (S5) checks only the signature and the certificate host and leaves topic access
   to the operator, as SES's own guide does (S13); stating it as a requirement is stricter. The
   `StringNotEquals` deny semantics (S14) are recalled and join the live checks of **T-0405**.
10. **F10 — Authenticate Postmark before reading (M-2).** Postmark's credential and source are
    headers (F2), so nothing about them needs the body. *Decision:* the shared reader runs a
    per-route pre-check for Postmark (allow-list, then Basic) before it reserves a slot, a
    per-client count or bytes and before it attaches a data listener; a refusal answers
    `Connection: close`. Mailgun, SendGrid and SES must read the body to verify it and keep their
    order. This matches how reverse proxies apply `auth_basic` before proxying a request body.
11. **F11 — The low items.** L-1: a cheap read of the linked receipt per company before the S3
    GET (the insert-before-parse stays authoritative). L-2: the S3 object is reserved from the
    reader's byte budget (declared length, or 2× per chunk as the reader does), no room → 503
    `inbound_busy` (SNS retries 5xx, F6). L-3: `LF_SES_INBOUND_MIN_SIGNATURE_VERSION` (1 or 2,
    default 1 because SNS topics default to version 1 — F4); this reverses F4's "not added" now
    that the review asked for it. L-4: a 60 s negative cache per failed certificate URL and at
    most 10 uncached URLs per rolling minute (SNS uses one certificate at a time, so a real
    rotation is at most one new URL). L-5: a non-empty prefix must end in `/` (S7: the object key
    is prefix + message id, so `inbound` would also match `inbound-other/…`); the receipt check
    matches on a `/` boundary as well. I-1: F7's "25 MiB" should read 26 MiB, the code's
    `INBOUND_BODY_LIMIT`; ADR-0139 rule 4 is corrected.

Confidence: `medium-high` for S13 (consistent extracts of the AWS page in several languages),
`medium` for the S14 negated-condition rule (recalled; T-0405 confirms on a live topic).

## Addendum 2026-12-14 (T-0417) — re-review of T-0416

| # | Source (URL or command) | Accessed | Kind | What it says |
|---|---|---|---|---|
| S16 | https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_condition_operators.html ("IAM JSON policy elements: Condition operators"), via web-search extract (the host still does not resolve from this session); also cited by the independent re-review `.agent/evidence/T-0416/security-review-1.md` | 2026-12-14 | primary (search extract) | When a key in a negated matching operator (`StringNotEquals`, `StringNotLike`, `ArnNotLike` …) is not present in the request context, the condition evaluates to **true**; for positive operators a missing key does not match; `Null` checks presence. This is the rule S14 recalled: S16 replaces S14 as the citation for F9's explicit `Deny`. |
| S17 | `.agent/evidence/T-0416/security-review-1.md` (independent re-review), probe B | 2026-12-14 | repository (independent review) | N-1: a global budget of 10 new certificate URLs per minute lets one client with a known topic ARN make every uncached real URL answer 502 without a request; N-2: transient failures cached 60 s span SNS's default retries (3 × 20 s, S9). |

12. **F12 — The certificate budget (N-1, N-2).** F11's L-4 is corrected. Anyone who knows a
    configured topic ARN can name forged certificates freely (S17), so a shared budget is a
    denial-of-service lever, while SNS needs one new URL per process start or rotation and posts
    from its own addresses. *Decision:* budget per client address — the rate limiter's key — at
    2 new URLs per rolling minute, with a global backstop of 30 so many addresses still cannot
    make the API fetch without bound; a cached certificate is always served. Failures: only
    definite ones (403/404 — what a made-up object name gets — or a body that is not a
    certificate) are remembered for 60 s; transient ones (network, timeout, 5xx and other
    statuses) at most 5 s, well inside SNS's 20 s retry spacing (S9). Compared: AWS's validator
    (S5) caches successes only and has no budget; a per-source budget is the usual rate-limit
    shape (the same key as the `inbound_email` class). Residual: an attacker with more than 15
    addresses can still spend the global backstop for the minutes it keeps sending, delaying a
    cold-cache SNS delivery until SNS's retries or a custom delivery policy reach a quiet minute;
    the operator mitigations are a custom SNS delivery policy (up to an hour, F6) and allowing
    only SNS's published ranges at the proxy.
13. **F13 — Live checks added to T-0405.** Whether SES's `AMAZON_SES_SETUP_NOTIFICATION` (sent
    when the rule is created) carries the rule's `aws:SourceArn` and so passes F9's `Deny`, and an
    optional `Deny` of `sns:Subscribe` to every endpoint but LedgerForce's (a rogue subscriber
    would see notification headers and object keys, not the object).

## Addendum 2026-12-15 (T-0418) — re-review of T-0417, N-3 and N-4

| # | Source (URL or command) | Accessed | Kind | What it says |
|---|---|---|---|---|
| S18 | `.agent/evidence/T-0417/security-review-1.md` (independent re-review), probe D and N-3/N-4 | 2026-12-15 | repository (independent review) | 15 IPv6 addresses in one /64, 2 forged names each, exhaust the global backstop of 30 and the real certificate URL answers 502 with no request; a TLS proxy that does not append `X-Forwarded-For` with hops 1 merges every caller into one key. Suggested fixes: key on the /64 (or /56); reserve part of the backstop for URLs requested by at least 2 distinct clients in the minute. |
| S19 | RFC 4291 §2.5.1 (IPv6 addressing architecture: unicast addresses use 64-bit interface identifiers) — https://www.rfc-editor.org/rfc/rfc4291 | recalled, not fetched this session | primary (standard) | The low 64 bits identify an interface within a subnet; the subnet prefix is /64, so one host or LAN chooses freely among 2^64 addresses. |
| S20 | RFC 6177 (IPv6 address assignment to end sites) and RIPE-690 (best current operational practice for IPv6 prefix assignment) | recalled, not fetched this session | primary (BCP) | End sites receive between a /48 and a /64 (commonly a /56; RIPE-690 recommends /48 or /56 for business, /56 or /48 for residential); a /64 is the smallest assignment and the usual one per mobile device. |
| S21 | `express-rate-limit` documentation, `ipv6Subnet` option (v8) | recalled, not fetched this session | comparable OSS | Keys IPv6 clients by a subnet mask (default /56) rather than the full address, for the same reason. |
| S22 | Cloudflare rate limiting rules documentation (counting characteristics) | recalled, not fetched this session | comparable commercial | Counts IPv6 clients by their /64 prefix. |

14. **F14 — The certificate budget key and the shared reserve (N-3, N-4).** One IPv6 subscriber
    holds at least a /64 (S19, S20), so a full-address key makes "about 15 addresses" free (S18).
    *Decision:* the per-client certificate budget is keyed on the IPv6 /64; IPv4 (and
    `::ffff:`-mapped IPv4) stays per address, since one IPv4 address is already scarce and AWS
    posts from many. /64 rather than /56 or /48 (S21 uses /56): a /64 is the only prefix every
    end site and every mobile device is guaranteed to own alone, so it never merges two
    customers of an ISP that assigns /64s; wider attackers are left to the backstop below. In
    addition, 10 of the backstop's 30 new URLs a minute are reserved for URLs that at least 2
    distinct budget keys asked for within the minute: SNS's real certificate URL arrives from
    several AWS addresses on its retries, a forger's made-up names do not repeat — and a forged
    name repeated after a fetch hits the 60 s failure memory without a request. Every new-URL
    attempt that passes the client's own check is charged to the client even when the backstop
    refuses it, so each key records at most 2 asks a minute and the ask memory stays bounded.
    Compared: S21 and S22 key IPv6 by prefix; AWS's validator (S5) has no budget. Residual: an
    attacker with about 20 /64s (one /56 or /48 holds 256 or 65,536) who coordinates repeated
    names can still spend the reserve while the cache is cold; the operator mitigations of F12
    still apply. N-4 is an install note: a TLS proxy in front of the bundled nginx must append
    `X-Forwarded-For` and `LF_TRUST_PROXY_HOPS` must be 2; the "otherwise leave `1`" wording is
    replaced. The `inbound_email` rate class keeps the full-address key (follow-up T-0421).

## Addendum 2026-12-15 (T-0422) — security review of T-0418 (N-5); F14 corrected

| # | Source (URL or command) | Accessed | Kind | What it says |
|---|---|---|---|---|
| S23 | `.agent/evidence/T-0418/security-review-1.md` (independent review), probes F and G, Q2–Q4 | 2026-12-15 | repository (independent review) | N-5: the per-URL asker map was unbounded and scanned on every ask (60,000 asks in 50 s, about 28 ns per entry; saturation near 800 requests a second). About 20 keys fill backstop and reserve (probe F). The "SNS published ranges" claim is unverified. |
| S24 | AWS "AWS IP address ranges" documentation and `https://ip-ranges.amazonaws.com/ip-ranges.json` | recalled, not fetched this session | primary (vendor) | The file lists ranges by `service` (for example `AMAZON`, `EC2`, `S3`, `CLOUDFRONT`, `ROUTE53_HEALTHCHECKS`); there is no `SNS` service value. Live confirmation of the SNS source addresses is T-0405's. |

15. **F15 — Corrections to F14 (and F12's mitigation wording).** (a) F14's "the ask memory stays
    bounded" held per key only: the per-URL asker record had no cap (S23). *Decision:* keep each
    URL's 4 most recent distinct askers inside the minute and keep the URL (512) and client
    (1,024) maps in least-recently-touched order, pruned from the front and evicting the oldest
    when full, never scanned whole, so each ask is O(1) amortised (ADR-0139 amendment 4). Beyond
    1,024 keys a minute, older keys' per-client budgets restart; the backstop still bounds
    outbound requests. (b) F14's residual threshold is about 20 distinct keys, that is about 20
    IPv4 addresses or about 20 IPv6 /64s. (c) "Allowing only SNS's published ranges at the proxy"
    (F12, F14) is withdrawn: AWS publishes no separate SNS range (S24), and the general `AMAZON`
    ranges are shared with every AWS customer, so an allow-list narrows the attacker to AWS-hosted
    sources but does not close the residual.

## Addendum 2026-12-15 (T-0421, T-0429) — the inbound rate class on the /64; a deterministic cost gate

| # | Source (URL or command) | Accessed | Kind | What it says |
|---|---|---|---|---|
| S25 | `.agent/evidence/T-0417/security-review-1.md` N-3 ("ideally the inbound rate class too") and `.agent/backlog/T-0421.md` | 2026-12-15 | repository (independent review) | The `inbound_email` rate class and the per-client upload slot still key on the full address, so one IPv6 subscriber holds 2^64 buckets. |
| S26 | `.agent/evidence/T-0422/security-review-1.md` Q3 (probe J), Q4, I-1, I-2 | 2026-12-15 | repository (independent review) | About 256 keys asking for 512 new URLs inside SNS's 20 s retry gap evict SNS's refused URL entry, so its retry is not "shared"; the wall-clock ratio gate is not deterministic; suggested a test-only operation counter with a fixed per-ask ceiling. |
| S27 | nginx `ngx_http_limit_req_module` documentation (`limit_req_zone $binary_remote_addr`) | recalled, not fetched this session | comparable OSS | The usual nginx key is the full client address; any prefix grouping needs a `map`/`geo` key built by the operator. |
| S28 | `apps/api/src/security/rate-limit.ts`, ADR-0054 (Consequences: "users behind one NAT share a bucket") | 2026-12-15 | repository | auth (30), mutating (300) and webhook (600) classes protect routes people and Stripe use; offices commonly give all staff one /64 (S20), so a /64 key there would merge colleagues the way one NAT does on IPv4. |

16. **F16 — The `inbound_email` class and the per-client upload slot key on the /64; the other
    classes keep the full address (T-0421).** The inbound routes are anonymous until their body
    is verified and are called only by four providers' delivery fleets, never by people, so the
    reasoning of F14 applies unchanged: one subscriber's /64 is one client (S19, S20), as S21 and
    S22 do. *Decision:* `inboundClientKey(req)` = the certificate budget's key
    (`clientNetworkKey`, moved to `@ledgerforce/shared/net`) of `clientAddress(req)`; the rate
    limiter uses it for `inbound_email` only and the inbound reader for its per-client upload
    slot, so the two still cannot key differently. The `auth`, `mutating` and `webhook` classes
    keep the full address: they serve people and Stripe, an office /64 would put every colleague
    in one bucket (S28), and nginx-style limiters key per address by default (S27); S21 groups
    every route, which this design declines for the reason above. IPv4 is unchanged. Residual:
    a provider that delivers over IPv6 from one /64 now shares 60 requests a minute and one upload
    in flight across that /64; over either it is answered 429 or 503 and retries (Mailgun,
    SendGrid, Postmark and SNS retry both), and `LF_INBOUND_MAX_PER_CLIENT` raises the slot.
    Wider attackers (a /56 or /48) are still bounded only by the global slots and budgets.
17. **F17 — SS-PLAT-399 is gated by an operation count (T-0429).** `certificateBudget` counts
    every map entry `touch()` visits or evicts, every asker entry `askAndShared` handles and every
    timestamp pruned (`workDone()`, read by tests only). With the maps full, each ask does at most
    7 operations; the gate asserts that ceiling over 40,000 asks and that the last 2,000 cost no
    more than asks 2,000–4,000 (S26). The wall-clock ratio stays as a benchmark, loosened from 4x
    to 10x. Also recorded (S26, I-1): about 256 keys can evict SNS's refused URL entry within its
    20 s retry gap, a costlier route to the same residual as the ~20-key one (ADR-0139 amendment 5).

## Follow-ups

- **T-0404** durable SES fetch by the worker (longer retries than SNS's hour) and AWS role
  credentials (instance profile / IRSA) instead of a static IAM user key.
- **T-0405** live confirmation with a Postmark server and an SES receipt rule (string-to-sign
  trailing newline, setup notification, 403 stop, SNS default signature version, Postmark
  `RawEmail` byte fidelity).
