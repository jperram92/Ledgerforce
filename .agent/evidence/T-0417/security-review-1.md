# Security re-review: T-0417 (fix for T-0416 re-review findings N-1 and N-2)

- Reviewer: claude, acting as security-reviewer. I am an independent sub-agent and did not build T-0417.
- Range: `efe57202..7f7f3907` on `feat/T-0417-ses-cert-budget`.
- Date: 2026-12-14
- **Verdict: PASS.**
  - N-1 is closed for the threat it described: one client can no longer stop SES intake.
  - N-2 is closed.
  - I found no regressions.
  - Two Low residuals remain (N-3, N-4). Neither blocks the merge. Both should be recorded as stated residual risks in ADR-0139, with a follow-up card.

## Commands run

All commands ran in the scratch worktree `/tmp/claude-0/s/154804194945/scratchpad/rr417` at `7f7f3907`, after `pnpm install --offline`. I did not use docker and did not touch the main checkout.

| Command | Result |
|---|---|
| `npx vitest run packages/modules/ap/src/{ses-inbound,aws-sigv4}.test.ts apps/api/src/security/inbound-body.test.ts apps/api/src/config.inbound-providers.test.ts` | 66/66 passed |
| `npx vitest run --project api-db apps/api/src/ap/{ses,postmark,sendgrid}-inbound.db.test.ts apps/api/src/ap/bills-inbound-webhook.db.test.ts` (local initdb), with probe C appended temporarily | 4 files, 73/73 passed, including SS-PLAT-390 and probe C |
| Probe C: on the default API (`trustProxyHops` 0), 20 forged notifications from one socket, each with a different `X-Forwarded-For` | All 502. The outbound certificate requests numbered 1, within the one client's budget of 2, so XFF is ignored. |
| Probe D (unit): 15 IPv6 addresses in `2001:db8::/64`, 2 forged names each, then SNS's real URL from a fresh address at +0 s and +30 s | Refused `upstream_unavailable` both times, with no request made. This confirms N-3. |
| Probes deleted, test file restored with `git checkout`; `git status` clean | ok |
| `pnpm audit --prod` | No known vulnerabilities found |
| `git diff --stat efe57202 7f7f3907 -- '**/package.json' pnpm-lock.yaml` | Empty |

## Answers

**1. Is N-1 closed? Yes, for the reported threat.**
- How the budget works (`packages/modules/ap/src/ses-inbound.ts`):
  - `spend()` checks the client's own budget first: 2 per rolling minute.
  - It then checks the global backstop of 30. It records a spend only when both checks pass.
  - A cached certificate is returned before any budget check, and so is a remembered failure. A forged URL already in the failure cache costs nothing.
  - The per-address map is capped at 1,024 entries. When full, it first prunes empty entries, then drops the oldest. Each entry holds at most 2 timestamps, so memory is bounded.
- How the client address reaches the budget: `clientAddress(req)` is passed from `ses-inbound.controller.ts:113-114` through `receiveSesInbound` and `verifySnsMessage` to the certificate source.
- What the evidence shows: one flooding address now gets at most 2 outbound requests a minute, and SNS's real URL from its own address still verifies (SS-PLAT-390 unit and db tests; probe C).

**2. Can the per-client key be spoofed? No, unless the operator over-counts proxy hops.**
- The key is `req.ip` under Express `trust proxy` = a numeric hop count (`security.ts:47-53`, default 0). That is the same key as the rate limiter and the upload reader.
- With hops 0, `X-Forwarded-For` is ignored (probe C). With hops n, only the n right-most entries, appended by trusted proxies, are used.
- The compose default is 1, which is the `web` nginx. That nginx appends `$proxy_add_x_forwarded_for` (`infra/docker/nginx/default.conf.template:22`), and the api is not published directly.
- A hop count that is too high lets a client choose its own key. This is already documented in `install.md:115`. Even then it only lets the client reach the global backstop sooner, which is the N-3 case.

**3. Is the residual acceptable (more than 15 addresses can exhaust the backstop)? Yes, as a stated Low, but see N-3.** The attacker now needs the topic ARN plus about 15 distinct addresses sending 30 requests a minute, held for as long as they want intake down. It bites only while the certificate cache is cold (after a restart or a rotation). Email stays in S3. That matches the documented "many addresses" residual of the Mailgun reader (`install.md:124-126`). However, full-address keys make 15 addresses nearly free over IPv6 (one /64), so record it and harden it cheaply (N-3).

**4. Is N-2 closed? Yes.** Definite failures are 403, 404, an oversized body or a body that is not a certificate. They are remembered for 60 s. Network errors, timeouts, other statuses and broken reads are remembered for `min(transientFailureTtlMs, 5 s)`, and the 5 s cap is enforced in code. That is shorter than SNS's 20 s retry spacing, so a blip no longer eats a delivery's retries (SS-PLAT-391). A forger cannot poison the real URL, because its entry comes from a real fetch of that URL.

**5. Regressions? None found.**
- The `SnsCertificateSource` signature change is additive (an optional second argument). There are no other production callers.
- The Postmark, SendGrid and Mailgun db suites are green.
- The old global cap rose from 10 to 30. That still bounds outbound fetches to at most 30 a minute.

**6. Is ADR-0139's acceptance now unconditional? Yes.** DL-1525 made acceptance conditional on fixing N-1 and N-2 and on this review passing. Both are met.
- Recommendation: before merge, add N-3 and N-4 to rule 7 (residual risks) and open a follow-up card for N-3. This is a documentation step, not a new condition.
- The other DL-0691 conditions are in place: the RQ-0242 addendum (now citing the IAM docs, S16), DL-1511/1512, tests, and independent review.

## Findings, ranked by severity

### Low

**N-3: The global backstop can still be exhausted by about 15 addresses, which costs almost nothing over IPv6.**
- Where: `ses-inbound.ts` `spend()`, keyed on the full `clientAddress`. `rate-limit.ts:109-110` folds only `::ffff:`.
- Impact: while the cache is cold, the real certificate URL gets 502 with no request until the attack stops. Probe D shows this. SNS's default retries (3 × 20 s) then drop the notification, which needs manual re-drive (T-0404).
- Fix:
  - (a) Key the certificate budget, and ideally the inbound rate class too, on the IPv6 /64 (or /56) rather than the full address.
  - (b) Reserve part of the global budget for URLs requested by at least 2 distinct clients within the minute. SNS's real URL arrives from many AWS addresses; a forger's random names do not repeat.
  - (c) Optionally, pre-warm the last good URL at start-up. This was rejected in DL-1511, which is acceptable if (a) or (b) lands.
- Record this as a residual in ADR-0139 rule 7.

**N-4: A hop count that is too low collapses everyone into one key, so the per-client budget of 2 is shared with SNS.**
- Where: `install.md:113-116` says "otherwise leave `1`". The install also tells operators to put a TLS proxy in front (`install.md:108-109`). If that proxy does not append `X-Forwarded-For` and hops stays 1, `req.ip` is the TLS proxy's address for every caller.
- Impact: in that setup, one attacker sending 2 forged notifications a minute blocks SNS's cold-cache fetch, which is the original N-1 again. This is an operator misconfiguration, and the general "too low" warning exists. But the SES consequence is new.
- Fix: in install.md's SES bullet, state that the per-client certificate budget needs correct `LF_TRUST_PROXY_HOPS` (the TLS proxy must append XFF and hops must be 2). Optionally, log a start-up warning when SES is configured and every request arrives from one private address.

### Info

- I-1: the decision-log ids DL-1511 and DL-1512 sit after DL-1525. I found no collision in local refs, but out-of-order numbering invites one. Consider confirming with the scribe's id allocator.
- I-2: under probe C, 20 forged names from one address led to 1 outbound request, not 2. The fake AWS in the db harness may be counting only some requests. This does not affect the verdict, since both are within budget.

## Checklist (security-reviewer role)

| # | Check | Verdict | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | No data-path change. The db tests run as lf_app. |
| 2 | Roles | pass | Unchanged |
| 3 | Money movement | n/a | Bills intake only |
| 4 | Secrets | pass | No key material. No dependency changes. |
| 5 | Input/transport | pass (Low N-3, N-4) | Per-client and global certificate budget; short transient cache; XFF not spoofable at the default hop count (probe C) |
| 6 | Ledger | pass | No ledger writes |
| 7 | Dependencies | pass | `pnpm audit --prod`: no known vulnerabilities |
| 8 | Logs | pass | No new log lines |
