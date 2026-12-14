# Security re-review: T-0416 (follow-ups to security review 1 of T-0224, ADR-0139 amendment 1)

- Reviewer: claude, acting as security-reviewer. This is an independent sub-agent that did not build T-0416.
- Range: `981d3449..596ed614` on `origin/feat/T-0416-inbound-hardening`, diffed against base `d37a6c39`.
- Date: 2026-12-14
- **Verdict: FAIL (changes requested, one blocking item).** M-1, M-2, L-1, L-2, L-3 and L-5 are closed correctly. I found no regressions for Mailgun, SendGrid or SES ordering, and the M-2 pre-auth could not be bypassed. The L-4 fix, however, introduces a new **Medium** availability regression (N-1 below). A single unauthenticated client that knows a configured topic ARN can stop every SES delivery whose certificate is not yet cached, for example after a restart or an SNS certificate rotation. The fix is small. Once it lands with a test, this review would be a PASS.

## Commands run

All commands ran in the scratch worktree `git worktree add /tmp/claude-0/s/154804194945/scratchpad/rr416 596ed614`, after `pnpm install --offline`. The main checkout was not touched, and no docker was used.

| Command | Result |
|---|---|
| `npx vitest run packages/modules/ap/src/{ses-inbound,aws-sigv4,postmark-inbound}.test.ts apps/api/src/config.inbound-providers.test.ts apps/api/src/security/{inbound-body,inbound-routes}.test.ts infra/test/install-contract.test.ts` | 7 files, 126/126 passed |
| `npx vitest run --project api-db apps/api/src/ap/{postmark,ses,sendgrid}-inbound.db.test.ts apps/api/src/ap/bills-inbound-webhook.db.test.ts apps/api/src/security/inbound-limits-env.db.test.ts` (local initdb harness) | 5 files, 74/74 passed. Mailgun and SendGrid regressions are green. |
| Probe A: a throw-away api-db test with raw TCP requests against `createApi({postmarkInbound})` (deleted afterwards) | See M-2 below |
| Probe B: a throw-away unit test against `snsCertificateFetcher` with a fake 404 `fetchFn` and a fixed clock (deleted afterwards) | Confirms N-1 |
| `pnpm audit --prod` | No known vulnerabilities found |
| `git diff --stat d37a6c39 596ed614 -- '**/package.json' pnpm-lock.yaml` | Empty. No dependency changes. |
| Diff grep for key material (AKIA…, PRIVATE KEY, inline secrets) | None |

## Per-finding verification

### M-2: Postmark pre-auth (`apps/api/src/security/inbound-body.ts:255-260`, `apps/api/src/ap/postmark-inbound.controller.ts:61-79`, `apps/api/src/app.ts:450-451`): **closed**

- The pre-auth runs after route matching and before the media-type, size, per-client, slot and byte checks, and before any `data` listener is attached. A refusal goes through `refuse()`, which pauses, answers `Connection: close` and destroys the socket after 1 s. `release()` is a no-op there because nothing was counted.
- The pre-auth uses the same `checkPostmarkAuthorization` and `postmarkAllowList`/`clientAddress` as the controller, so the two cannot disagree. The controller still re-checks.
- **Mailgun, SendGrid and SES are unchanged.** `preauth` is keyed only by `postmark`. `app.ts:451` passes it only when Postmark is configured. Apart from the SES `reservers` addition, the rest of the reader is the same, apart from the `closed` flag in the finish/close handlers. The db suites for all four routes pass.
- **Bypass attempts (Probe A, 20 MB Content-Length and no body, no credentials):**

  | Variant | Answer |
  |---|---|
  | `/webhooks/postmark/inbound`, `/WEBHOOKS/Postmark/INBOUND`, trailing `/`, `?x=1`, absolute-form `http://h/...` | 401 `missing_credentials` at once |
  | `Transfer-Encoding: chunked`, no Content-Type, `text/plain`, `Content-Encoding: gzip` | 401 at once. The pre-auth runs before the media/encoding checks. |
  | `AUTHORIZATION: BASIC <wrong>` (header and scheme casing) | 401 `bad_credentials`. Node lowercases header names, and the scheme regex is `/i`. |
  | Duplicate `Authorization`, wrong one first and right one second | 401. Node keeps the first `authorization` value, and the controller sees the same value. |
  | `AUTHORIZATION: basic <right>` | Passes to the reader (then 408 first-byte, as expected) |
  | `Expect: 100-continue` | Node auto-sends `100 Continue`, then 401 + close. No body is read. |
  | `/webhooks//postmark/inbound`, `//webhooks/…`, `%69nbound`, `inbound;x`, `/./inbound`, `inbound%2F` | 404 from the router. The controller is never reached, and even if it were, `inboundBodyOf` is undefined, which gives 415 (`postmark-inbound.controller.ts:100-101`). This fails closed. |

- Residual (Info): an *authenticated* Postmark client can still fill slots and budget. That is acceptable, because the client holds the credential.

### M-1: SNS topic policy (ADR-0139 rules 1 and 7, amendment 1; `Docs/ops/install.md` policy JSON; RQ-0242 F9/S13/S14): **closed**

- The Allow statement grants `Service: ses.amazonaws.com` with `StringEquals` on `aws:SourceAccount` and `aws:SourceArn` = the receipt-rule ARN. This matches AWS's SES receiving guidance.
- **The explicit Deny is sound.** It is `Principal: "*"`, `sns:Publish`, `StringNotEquals aws:SourceArn = <rule ARN>`. AWS's condition-operator documentation (web-search extract, 2026-12-14) says that a key missing from the request context makes negated operators such as `StringNotEquals` evaluate to **true**. That means every IAM user or role in the account is denied, since they carry no `aws:SourceArn`, and an explicit Deny overrides identity-policy Allows. SES acting for that rule carries the matching ARN and is not denied. `aws:SourceArn` is set only by AWS services acting as a principal, so a caller cannot forge it. Other SES notifications to the topic (bounce, complaint, other rules) are denied too, which is the intent ("topic used for nothing else"). RQ-0242 marks S14 as "recalled". My search extract confirms it, so the builder can cite the docs page in place of memory.
- The residual risk is stated: whoever can change the topic policy or write under the prefix is inside the trust boundary.
- I-a (Info, operational): it is unverified whether SES's `AMAZON_SES_SETUP_NOTIFICATION` test publish at rule creation carries the rule's `aws:SourceArn`. If it does not, the Deny makes rule creation fail. That fails closed, but it would confuse installers. Add it to T-0405's live checks next to S14.
- I-b (Info): the policy does not limit `sns:Subscribe`. Once the default statement is removed, only identity policies can grant it. A rogue subscriber would receive copies of supplier-email notifications, which hold headers and the object key but not the S3 object. Optionally add a deny for `sns:Subscribe` except for the LedgerForce endpoint, or a note in install.md.

### L-1: dedupe before the S3 GET (`packages/modules/ap/src/inbound-delivery.ts:54-74`, `ses-inbound.ts:483-486`): **closed, no tenant leak**

- `deliveredBefore` reads in each target's own `withTenant` transaction as lf_app, under FORCE RLS with the SELECT grant from migration 0093. It answers true only when *every* target has a *linked* receipt. An empty target list gives false. An unlinked (crashed) receipt still causes a fetch, and `deliverOnce`'s insert-before-parse stays authoritative.
- Enumeration: the call is reachable only after a valid SNS signature from a configured topic, plus routing. `routeRecipients` already gave `unknown_recipient` versus proceed. The new `duplicate` answer reveals only "this bucket/key was already delivered to these companies" to a party who must already be an authorised topic publisher, which M-1 places inside the trust boundary. The per-target query count was already visible through routing. There is no new leak to unauthenticated callers.

### L-2: S3 bytes in the shared budget (`inbound-body.ts:141-151,212-213,292-304,368`; `aws-sigv4.ts:174-186,207-219`): **closed**

- The declared Content-Length is reserved after the `maxBytes` check and before the read. Without a declared length, each chunk is reserved at 2×, which mirrors the reader. A failed reservation cancels the body and gives `inbound_busy` 503, which SNS retries. The bytes are released together with the request's own reservation on `finish`/`close`. The `closed` guard blocks reservations after release, for example when the client disconnects during the S3 GET. The `Number.isInteger(n) && n >= 0` guard blocks negative "reservations" that could shrink `reserved`.
- I-c (Info): if the client goes away mid-fetch, the budget is released while the in-progress S3 buffer lives on for up to 10 s. This is bounded by the fetch timeout, so no action is needed. A Mailgun/SendGrid flood, which must read before verifying, can now push SES to 503 earlier than before. Slots already gave the same outcome, so this is a marginal change.

### L-3: minimum SignatureVersion (`ses-inbound.ts:182-184`, `config.ts:520-523,543`, `compose.yaml:179`): **closed**

- With `2`, a v1 message is refused (`bad_signature`) before any certificate fetch. The setting accepts only `''`/`1`/`2`, and anything else is a start-up error. It is wired through compose and the env example, and covered by unit and db tests (SS-PLAT-384). The install.md order (switch the topic to v2 first, then set the minimum) is correct.

### L-5: prefix boundary (`config.ts:515-519`, `ses-inbound.ts:399-402`): **closed**

- Start-up refuses a non-empty prefix without a trailing `/`. `sesReceipt` also enforces a `/` boundary as defence in depth, and it refuses `prefix/` with nothing after it. An empty prefix still means the whole bucket, and the ADR and install.md now say the bucket must then be dedicated. The IAM `<prefix>*` scope is now tight.

### L-4: failed-certificate cache and fetch cap (`ses-inbound.ts:276-318`): **regression, see N-1 and N-2**

## Findings, ranked by severity

### Medium

**N-1: The global new-URL cap lets one unauthenticated client stop legitimate SES deliveries (a regression introduced by the L-4 fix).**
- Where: `packages/modules/ap/src/ses-inbound.ts:303-305`. The `recent` window is per process and shared by all callers. `recent.push(t)` counts every uncached URL, forged or real.
- How: the certificate URL is checked only for host and pattern (`SimpleNotificationService-<hex>.pem`) before the fetch, and the signature cannot be checked without the certificate. Anyone who knows one configured `TopicArn`, which is in every notification and in the operator's config, can send 10 forged notifications a minute with random hex names. That is well under the `inbound_email` rate class of 60 per minute per client, and needs a single address. From then on, every *uncached* certificate URL, including SNS's real one, answers `upstream_unavailable` without a request.
- Probe B: after 10 random 404 URLs, the real URL is refused with `upstream_unavailable` and `fetchFn` is never called, and this still holds at +59 s.
- Impact: the cache is empty after every API restart, deploy or scale-out, and it misses after each SNS certificate rotation. While the attack runs, every SES notification answers 502. The default SNS HTTP/S policy retries 3 times, 20 s apart (RQ-0242 S9), and then drops the notification. The email stays in S3 and needs manual re-drive (no tooling until T-0404), so SES bill intake is completely denied. Before T-0416, forged URLs cost outbound fetches but real deliveries still worked.
- Fix (any one, with a test that a legitimate URL still verifies during a flood of forged names):
  - (a) make the new-URL budget **per client address** (for example 2 per minute per `clientAddress`), keeping a higher global ceiling as a backstop. SNS posts from many AWS addresses, so real deliveries are not affected.
  - (b) also, or instead, persist or pre-warm the last good certificate URL(s) so a restart does not reopen the window.
  - (c) optionally, an operator allow-list of SNS source ranges for the SES route, like Postmark's.
- Update ADR-0139 rule 4 and amendment 1's L-4 row to match.

### Low

**N-2: The negative cache stores transient failures for 60 s, which matches SNS's default retry span, so one network blip can lose a delivery.**
- Where: `ses-inbound.ts:310-316`, the `failureTtlMs` default of 60 s at `:282`. `upstream_unavailable` covers timeouts, network errors and 5xx as well as 404.
- Impact: if the first fetch of the real certificate fails transiently (after a restart or rotation), the SNS retries at about +20 s and +40 s hit the cached failure. With the default policy of 3 retries 20 s apart, the notification can be dropped even though the next real fetch would have worked. Before T-0416, each retry fetched again.
- Fix: negative-cache only definitive answers (HTTP 403/404, or a body that is not a certificate). For network errors, timeouts and 5xx, use no cache or a short one (5 s or less). Alternatively, document a custom delivery policy as required, not just "up to an hour".

### Info

- I-a: verify that the setup-notification publish passes the Deny (T-0405 live check). See M-1.
- I-b: optionally restrict `sns:Subscribe` on the topic. See M-1.
- I-c: on client disconnect, the budget is released while the S3 buffer is still alive. This is bounded by the 10 s timeout. See L-2.
- I-d: in RQ-0242 S14, the negated-operator rule is "recalled". The AWS IAM condition-operators page states it, so cite that page.
- I-e (outside this diff, not attributed): a POST of 20 MB `Content-Length` to an *unmatched* path variant (such as `/webhooks//postmark/inbound`) logs `PayloadTooLargeError` from the general body parser, and did not answer within 1.5 s in Probe A (with a 2-byte body it answers 404 at once). It does not touch the inbound slots or budget. I did not check this against the base commit. It may be worth a look by whoever owns the global parser.

## ADR-0139 acceptance under DL-0691

On the trust model, acceptance is justified. The research record (RQ-0242 plus addendum F9–F11), the decision-log entries (DL-1520..DL-1524) and the tests (SS-PLAT-368..371, 382..385) all exist. Review 1 had no Critical or High findings, and its two Mediums are closed correctly. The explicit-Deny semantics hold according to the AWS documentation.

The ordering is premature, though. DL-1524 accepted the amendment in `d0f47b80`, before T-0416 itself had an independent security review. DL-0691 asks for an independent security review of the security ADR, and this review is that check. Amendment 1 also writes the flawed L-4 mechanism into rule 4.

Recommendation: keep ADR-0139 Accepted only once N-1 is fixed in this branch and rule 4 and amendment 1 describe the fixed mechanism, with a decision-log entry that links this report. Until then, treat the acceptance as conditional and do not merge T-0416. N-1 is an availability issue, not a trust-decision flaw, so the ADR does not need to return to Proposed if the fix lands before merge.

## Checklist (security-reviewer role)

| # | Check | Verdict | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | No new tables. `deliveredBefore` reads inside `withTenant` as lf_app under FORCE RLS (`inbound-delivery.ts:60-70`). The db tests run as lf_app (74/74). |
| 2 | Roles | pass | Unchanged |
| 3 | Money-movement controls | n/a | This is bills-inbox intake only |
| 4 | Secrets | pass | No key material in the diff. Errors are fixed codes. The SigV4 header carries the key id only. |
| 5 | Input/transport | **fail (N-1)**, pass otherwise | M-2 pre-auth verified against path, casing, framing and Expect variants. Signature version floor, prefix boundary and byte budget verified. |
| 6 | Ledger | pass | No ledger writes |
| 7 | Dependencies | pass | No changes. `pnpm audit --prod`: no known vulnerabilities. |
| 8 | Logs | pass | No new log lines carrying content. `failureLine` is unchanged. |
