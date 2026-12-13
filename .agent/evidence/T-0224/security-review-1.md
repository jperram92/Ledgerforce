# Security review: T-0224 + T-0356, ADR-0139 (security, Proposed)

- Reviewer: claude, acting as security-reviewer (an independent sub-agent; it did not build this work)
- Branch: `feat/T-0224-T-0356-inbound-transports` at `c9677346` (base `dcb64ab`)
- Date: 2026-12-13
- **Verdict: PASS.** There are no Critical or High findings. Track M-1 and M-2 before or with ADR-0139 acceptance, either as documentation or follow-up cards. The Low and Info items are optional hardening.

## Commands run

The commit was extracted read-only into a scratch tree with `git archive c9677346 | tar -x`, with node_modules linked in. The main checkout was not touched.

| Command | Result |
|---|---|
| `npx vitest run packages/modules/ap/src/{ses-inbound,postmark-inbound,aws-sigv4}.test.ts apps/api/src/config.inbound-providers.test.ts apps/api/src/security/inbound-routes.test.ts` | 5 files, 57/57 passed |
| `npx vitest run --project api-db apps/api/src/ap/{postmark,ses}-inbound.db.test.ts` (local initdb harness; no docker) | 2 files, 21/21 passed |
| `npx vitest run --project api-db apps/api/src/ap/sendgrid-inbound.db.test.ts` (regression after the routing/delivery refactor) | 21/21 passed |
| `npx vitest run infra/test/install-contract.test.ts` | 39/40 passed. The one failure is `git ls-files` on `secrets/none`, which is an artifact of the extract having no `.git`. `git ls-tree c9677346 infra/compose/secrets/` shows `none` tracked as an empty blob `e69de29`. |
| `pnpm audit --prod` | No known vulnerabilities found |
| `git diff dcb64ab c9677346 -- '**/package.json' pnpm-lock.yaml` | No new dependencies (only two `./testing/*` export entries) |
| Diff scan for key material | Only AWS's public documentation example key in `aws-sigv4.test.ts`. The test RSA keys are generated at run time. |

Sources compared:
- AWS `aws-js-sns-message-validator` `index.js` (vendor code, fetched 2026-12-13).
- RQ-0242 S1–S3 for Postmark: the postmark.js SDK `InboundWebhook` model, Rails ActionMailbox Postmark ingress, and the Postmark retry docs. `postmarkapp.com` could not be reached from this session (DNS blocked by the session's network allow-list).

## Answers to the specific questions

| Question | Answer |
|---|---|
| Can the cert or confirm fetch become SSRF or a redirect? | **No.** Nothing is fetched unless `TopicArn` is a configured topic (`ses-inbound.ts:135`). The cert URL must be exactly `https://sns.<configured topic's region>.amazonaws.com/SimpleNotificationService-<hex16-64>.pem`: no userinfo, port, query or fragment, and `raw === href` so no normalisation tricks get through (`ses-inbound.ts:144-155`). A trailing-dot host, IDN, `@` or `%2e` cannot match. The SubscribeURL is only checked after the signature verifies, and must have the same host, path `/`, `Action=ConfirmSubscription`, the same `TopicArn` and a Token (`:221-233`). Both fetches use `redirect: 'error'` (`:267`, `:423`), and S3 uses it too (`aws-sigv4.ts:142`). The S3 host is `<bucket>.s3.<region>.amazonaws.com` from validated config (`config.ts` bucket `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`, no dots; region regex). This is stricter than AWS's validator, which accepts any `sns.*.amazonaws.com(.cn)` host and any path ending `.pem`. |
| Is the cert cached? Is the chain checked? | **Cached**: a per-process Map keyed by the pinned URL, at most 16 entries, oldest dropped first, successes only (`:253-296`). It never expires, but `validFrom`/`validTo` is checked on every use (`:187-191`). **The chain is not checked.** Trust rests on TLS to the pinned AWS host, the same model as AWS's own validator, which checks neither chain nor validity dates. The key type must be RSA. Acceptable. |
| Is RSA-SHA1 acceptable for SNS v1? | **Acceptable, as residual risk.** v1 is still the SNS default and AWS's validator accepts it. Forging one needs a chosen-prefix SHA-1 collision over content that SES generates and SNS signs, which is not practical here. See L-3 for an opt-in to refuse v1. |
| Are replays possible inside the time window? Does dedupe stop them? | **Dedupe stops duplicate ingestion**, inside and outside the window. The receipt `(ses, SHA-256(bucket/key), company)` and `(postmark, SHA-256(MessageID), company)` is permanent and inserted before parsing (`inbound-delivery.ts:64-71`). The 3,900 s / +300 s window only limits how long a captured message is useful. A replay inside the window still costs one S3 GET before the duplicate is detected (L-1). A replayed SubscriptionConfirmation re-GETs an idempotent ConfirmSubscription, which is harmless. |
| Is timing safe across credentials of different lengths? | **Yes.** The presented token is decoded, and both it and each configured `user:password` are reduced to SHA-256 before `timingSafeEqual`. Every pair is compared, with no early exit (`postmark-inbound.ts:63-71`). The only length-dependent branches depend on the attacker's own input (≤ 1024 chars, base64 shape), never on the secret. |
| Does any log or error carry email content or secrets? | **No.** Errors are fixed reason codes (`{error: e.reason}`). The only log line is `failureLine`: error class name plus SQLSTATE (`mailgun-inbound.controller.ts:44-49`). The S3 and cert fetchers catch and map every failure to a fixed code. `ConfigError` messages name variables, never values (`config.ts` postmark/ses sections). The SigV4 `Authorization` header carries the access key id only. |
| Do tenant enumeration or the RLS paths leak anything? | **No new leak.** Routing goes through the existing SECURITY DEFINER `app.bill_inbox_route()`, and every miss gives the same `unknown_recipient` (`inbound-delivery.ts:26-47`). That answer is only reachable after authentication: Postmark Basic, or a valid SNS signature for a configured topic. Receipts are written inside `withTenant`. The table is FORCE RLS with lf_app grants SELECT/INSERT/UPDATE(inbox_item_id), link-once and insert-unlinked triggers (migrations 0093/0097/0100). There are no new tables. The db tests run as lf_app. |
| Does the in-request S3 fetch open a DoS path (size and time)? | **Bounded.** One 10 s AbortController covers both headers and body (`aws-sigv4.ts:130-161`). Content-Length is pre-checked, and `readBounded` stops reading past 26 MiB (`:152-158`, `:166-187`). The fetch only happens after a valid signature, routing and recipient resolution. Remaining issues: S3 bytes are outside the shared `maxBufferedBytes` budget (L-2), the shared slot is held during the fetch, and forged messages with random cert names trigger uncached outbound fetches (L-4). |
| Do the empty default secret files fail closed? | **Yes.** An empty or whitespace `_FILE` gives `''`, the provider is not configured, and the route answers 503 without reading a body (`config.ts` `inboundSecrets`; controllers check config first). An unreadable `_FILE` or both forms at once is a start-up error. Leftover SES or Postmark plain settings without the secret are a start-up error. `LF_INBOUND_EMAIL_DOMAIN` with no provider secret is a start-up error. See I-2 for the one misuse case. |

## Findings, ranked by severity

### Medium

**M-1: SNS topic publish policy is an unstated trust root. Anyone allowed to `sns:Publish` on a configured topic can inject a bill into any tenant.**
- Where: `packages/modules/ap/src/ses-inbound.ts:311-354` (`sesReceipt` trusts `receipt.recipients` and `action.objectKey` from the signed `Message`) and `:402-411`. ADR-0139 rule 1 (`Docs/adr/0139-…md:79-86`) and RQ-0242 cover the IAM policy for S3 but say nothing about the topic policy.
- Why it matters: SNS signs whatever any authorised publisher sends. A principal with `sns:Publish` on the topic can post a well-formed `Received` notification. Examples are another service or role in the customer's AWS account, or a topic policy that is too broad. The notification can name any existing object under the prefix and any `bills-<token>@` recipients, and LedgerForce will fetch and ingest it for those companies. The object-to-recipient binding exists only because SES is assumed to be the sole publisher.
- Fix: make it a documented install requirement in ADR rule 1, `Docs/ops/install.md` and RQ-0242. The topic access policy should allow `sns:Publish` only to `Service: ses.amazonaws.com`, conditioned on `aws:SourceAccount` (and, if possible, `aws:SourceArn` = the receipt rule set). No other principal may publish. The ADR's residual-risk list (rule 7) should also say this. Optional defence in depth: verify that the S3 object was written by SES, for example through the object metadata/`x-amz-meta` SES sets or a `receipt.action.objectKeyPrefix` cross-check, though that is weak.

**M-2: Postmark refuses unauthenticated requests only after buffering the whole body (up to 26 MiB) in a shared slot.**
- Where: `apps/api/src/security/inbound-body.ts:222-326` reads the full body for `/webhooks/postmark/inbound`. The allow-list and Basic checks run afterwards in `postmark-inbound.ts:157-160`.
- Why it matters: unlike Mailgun and SendGrid, which must read the body to verify it, Postmark's only credential is a header. Today an unauthenticated client can reserve one of the four global slots and up to 26 MiB of the 64 MiB budget for a full upload per request. The per-client cap of 1 limits each address, but four addresses sending fast 26 MiB bodies keep all four bills-inbox routes busy (503 `inbound_busy`) for Mailgun, SendGrid and SES too. The min-rate and timeout rules stop slow trickles, not fast floods. The rate class limits the number of requests, not the bytes.
- Fix: in the reader, for the Postmark route, run the source allow-list and `checkPostmarkAuthorization` before reserving or reading (refuse 401/403 with `Connection: close`). The same reasoning lets the SES route refuse an unknown `x-amz-sns-message-type` early, but its 1 MiB cap already makes that minor.

### Low

**L-1: A replayed or duplicate SES notification is fetched from S3 before dedupe.**
- Where: `ses-inbound.ts:408-411` (`fetchObject` runs before `deliverOnce`'s receipt check).
- Impact: each SNS retry of an already-delivered message, and each replay of a captured signed message inside the 3,900 s window, costs a signed S3 GET of up to 26 MiB, 10 s in a shared slot, and S3 egress cost. Ingestion is still once only.
- Fix: before the fetch, for each target, run a cheap `SELECT 1` on the receipt inside `withTenant`, and skip the fetch when every target already has a linked receipt. The authoritative insert-before-parse stays as it is.

**L-2: The S3 object bytes are not counted against the shared `maxBufferedBytes` budget.**
- Where: `aws-sigv4.ts:114`, `:158`, `:166-187`, versus the reservation in `inbound-body.ts:199-204`, which covers only the ≤ 1 MiB SNS body.
- Impact: four concurrent SES deliveries can hold about 4 × 26 MiB (plus a `Buffer.concat` copy) above the 64 MiB budget the other routes respect. This needs validly signed messages, so it is not reachable by strangers.
- Fix: reserve the declared Content-Length, or reserve per chunk, from the same budget, or document the extra ceiling.

**L-3: No way to refuse SignatureVersion 1, even when the topic is configured for v2.**
- Where: `ses-inbound.ts:176`, `:195`.
- Impact: if SHA-1 chosen-prefix attacks against this format ever become practical, an operator who switched the topic to v2 is still exposed to v1 forgeries.
- Fix: add an optional setting such as `LF_SES_INBOUND_MIN_SIGNATURE_VERSION=2` (default 1), and recommend it in install.md next to "the topic should sign with SignatureVersion 2".

**L-4: No negative cache for certificate URLs, so each forged message can make the API fetch a new URL.**
- Where: `ses-inbound.ts:253-296`; only successes are cached.
- Impact: anyone who knows a configured topic ARN (not secret, though not public either) can send forged messages with random `SimpleNotificationService-<hex>.pem` names. Each one causes an outbound HTTPS GET to the AWS host, up to 10 s, holding one shared slot. This is bounded by the rate class and per-client cap, and AWS answers 404 quickly.
- Fix: keep a short-lived negative cache, or a limit on how many distinct cert URLs are fetched per minute.

**L-5: The prefix match is a plain `startsWith`, so `prefix=inbound` also accepts `inbound-other/...`.**
- Where: `ses-inbound.ts:337`. Also, an empty prefix means the whole bucket.
- Impact: this only matters together with M-1, because notifications are AWS-signed. The IAM `s3:GetObject` scope (`<prefix>*`) has the same looseness.
- Fix: document that the prefix should end in `/`, or warn at start-up when it does not.

### Info

- **I-1: Wrong size in the ADR.** `Docs/adr/0139-…md:126` says "the 25 MiB ceiling", but the code uses `INBOUND_BODY_LIMIT = 26 * 1024 * 1024` (`inbound-webhook.ts:22`). Align them.
- **I-2: One placeholder file for all four providers.** If an operator ever writes a key into the tracked `infra/compose/secrets/none`, all four providers read it. Most likely the API then refuses to start because the value cannot parse as every format. That fails closed, but `git status` would show a secret in a tracked file. Optional: a start-up check or install test that refuses a non-empty `/run/secrets/*` whose host source is `none`, or a short "must be empty" check in `init-secrets.sh`/upgrade docs.
- **I-3: The certificate subject or issuer is not checked.** AWS's validator does not check it either. Optional: require the subject CN `sns.amazonaws.com`.
- **I-4: Static AWS keys only.** SigV4 supports only long-term IAM user keys (no `x-amz-security-token`). This is acceptable given least privilege on one prefix. Note key rotation (two keys) in the runbook, and STS/role support with T-0404.
- **I-5: `MessageAttributes` would be rejected.** `parseSnsMessage` requires every top-level value to be a string (`ses-inbound.ts:104`), so an SNS envelope carrying `MessageAttributes` (an object) would get 400. SES receipt notifications do not carry attributes, so this fails closed and is not a security issue.

## Checklist (security-reviewer role)

| # | Check | Verdict | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | No new tables. Receipts are written in `withTenant` against the FORCE-RLS table (0093:38-44). Routing goes through the SECURITY DEFINER route function. The db tests run as lf_app (21/21). |
| 2 | Roles | pass | Unchanged. The app runs as lf_app, and `withTenant` sets the tenant locally. |
| 3 | Money-movement controls | n/a | This is the bills-inbox intake only. Bills still go through the existing review and approval flow. |
| 4 | Secrets | pass | Only AWS's public example key in tests. Provider keys are file secrets mounted only into `api` (install-contract SS-PLAT-371). Nothing logged. |
| 5 | Input/transport | pass with M-1, M-2 | Media types per route, a 1 MiB SNS cap, the rate class, signature plus timestamp window plus permanent replay receipt, and Postmark Basic with a constant-time compare. |
| 6 | Ledger | pass | No ledger writes. |
| 7 | Dependencies | pass | None added (`node:crypto` and the built-in `fetch`). `pnpm audit --prod`: no known vulnerabilities. |
| 8 | Logs | pass | `failureLine` gives the error class and SQLSTATE only, with fixed reason codes. |
