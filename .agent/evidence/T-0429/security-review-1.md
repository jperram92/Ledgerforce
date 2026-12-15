# Security review: T-0429 and T-0421 (ADR-0139 amendment 5, Proposed)

- Reviewer: claude, acting as security-reviewer (independent sub-agent; I did not build this work)
- Range: `b991f55e..dd6ed2d8` on `feat/T-0429-T-0421-ses-followups`
- Date: 2026-12-15
- **Verdict: PASS.** There is one Low finding (L-A): the residual-risk wording should also name the case where an unrelated customer shares the provider's /64. Accepting amendment 5 is justified once that sentence is added. No code change is needed.

## Commands run

Scratch worktree `/tmp/claude-0/s/154804194945/scratchpad/rr429` at `dd6ed2d8`, prepared with `pnpm install --offline`, removed afterwards. No docker.

| Command | Result |
|---|---|
| `npx vitest run packages/modules/ap/src/ses-inbound.test.ts apps/api/src/security/{rate-limit,inbound-body,inbound-routes}.test.ts` | 4 files, 96/96 passed |
| `npx vitest run --project api-db apps/api/src/ap/{postmark,ses,sendgrid}-inbound.db.test.ts apps/api/src/ap/bills-inbound-webhook.db.test.ts` (local initdb) | 4 files, 72/72 passed |
| `npx tsc -p packages/shared/tsconfig.json --noEmit` | clean |
| `git grep workDone` outside tests | Only the interface, the counter declaration and the `workDone: () => work.n` getter |
| `git grep "@ledgerforce/shared"` in `apps/web/src` | Only `/rbac`, `/sod` and `/guards`; no `/net`, and no `@ledgerforce/ap` |
| `pnpm audit --prod` | No known vulnerabilities found. The lockfile is unchanged; `@ledgerforce/shared` was already a workspace dependency of `ap` and `api`. |

## Answers

**workDone(): no product decision reads it. Pass.** `work.n` only increases. It is read solely by `workDone()`, and nothing in `spend()`, `touch()`, `prune()` or `askAndShared()` branches on it. The rest of `certificateBudget` is unchanged apart from the added counting statements.

SS-PLAT-399 is now deterministic. It asserts at most 7 operations per ask over 40,000 asks with full maps, and that late batches do no more work than early ones. The 10x wall-clock test remains as a benchmark only.

Info: the per-ask ceiling is measured at one fixed `t`, so the expiry path is not part of the ceiling. After a quiet minute, one ask may prune a backlog in a burst. That cost is amortised and bounded, as noted in the T-0422 review.

**Q1. Can the /64 fold be used to deny a legitimate provider? Only from inside the provider's own /64.**

What changed:
- `inbound_email` (60 per minute) and the reader's per-client upload slot (1 in flight by default) now key an IPv6 client on its /64, through `inboundClientKey` → `clientNetworkKey`.
- `auth`, `mutating` and `webhook` still key on the full address (`rate-limit.ts:131-134`).
- The Postmark allow-list still uses `clientAddress` (unchanged).

How the attack works:
- The rate limiter runs before Postmark's pre-auth and before any signature check. So any request in the class, authenticated or not, counts against the /64's bucket.
- An attacker inside the same /64 as a provider's sender can therefore spend that /64's 60 requests per minute with tiny junk requests.
- The attacker can also hold its one upload slot by sending real-rate bodies of up to 26 MiB. Postmark's pre-auth refuses an unauthenticated stranger before the slot is taken. Mailgun, SendGrid and SES are not protected this way.
- The provider's deliveries then get 429 or 503 and are retried. With SNS's default policy (3 retries over about 1 minute), a sustained attack drops the SES notification. The email stays in S3.

Who can actually do this:
- Large clouds give each customer subnet its own /64 (AWS VPC subnets are /64 per customer), so this needs a provider whose senders share a /64 with unrelated customers.
- Some VPS hosts carve small blocks from a regional /64 shared across customers. One well-known example gives /124s from a shared /64.

Severity: before this change, an IPv6 attacker could not touch a provider's bucket, but also got 2^64 buckets of its own, so the rate class meant nothing over IPv6. On balance the fold is the right trade-off. The co-tenant case is a narrow Low residual: it needs a provider sending over IPv6 from shared hosting.

Mitigations available: the slot is adjustable with `LF_INBOUND_MAX_PER_CLIENT`. The 60-per-minute class is not adjustable from env; it comes from `DEFAULT_RATE_LIMITS` via `config.ts:98`.

**Q2. Is the residual stated honestly? Mostly. Pass with L-A.**

Correct as written:
- Amendment 5 says that a provider delivering over IPv6 from one /64 shares 60 per minute and one slot, with 429/503 and retries.
- It replaces amendment 3's "keeps the full-address key".
- It records the eviction note from the T-0422 review (I-1).
- install.md and the ADR-0054 note match the code.

Missing:
- (a) A co-tenant in a shared /64 can exhaust the provider's bucket on purpose. The amendment only describes the provider's own parallel deliveries.
- (b) The 60-per-minute class cannot be raised by the operator; only the slot can, so the install note's remedy covers half the problem.
- (c) With SNS's default delivery policy, a sustained 429 drops the notification, and the email stays in S3 for manual re-drive.

**Q3. Does the `./net` subpath leak `node:net` to the browser? No.** The root index of `packages/shared` does not re-export `net`. `apps/web/src` imports only `/rbac`, `/sod` and `/guards`, and does not import `@ledgerforce/ap`. The file's header says it is not for browser use.

`ses-inbound.ts` already imported `node:net` and `node:crypto` before this change, so the move adds no Node built-in to any bundle. Optionally, a lint rule or an import-boundary test that bans `@ledgerforce/shared/net` from `apps/web` would make this permanent.

**Q4. Is accepting amendment 5 justified? Yes, once L-A's sentence is added.** The DL-0691 conditions are met:
- research: RQ-0242 F16 and F17;
- decisions: DL-1552..DL-1555;
- tests: SS-PLAT-399 deterministic, SS-PLAT-401, with the RED runs and mutations recorded;
- this independent review.

The change narrows a real gap: the IPv6 rate class used to be meaningless. Its new residual is narrow, and the providers' retries soften it. Releases and merges to `main` remain with the product owner.

## Findings

### Low

**L-A: the co-tenant residual is not stated.** Amendment 5's rule 2/4 bullet (`Docs/adr/0139-…md`, amendment 5) and the install.md note should say three things:
1. An unauthenticated client sharing a provider's /64 (shared-/64 hosting) can spend that /64's `inbound_email` budget and hold its upload slot, because rate limiting runs before authentication.
2. The 60-per-minute class is fixed and only the slot is configurable.
3. If an operator sees 429s for a provider, the remedy is to allow-list the provider at the proxy or ask the provider for dedicated IPv4 delivery.

A small code option, not required: exempt a Postmark request that passes the allow-list from the per-/64 bucket, or add an env override for the `inbound_email` limit.

### Info

- I-A: the operation-count ceiling covers the steady state only (fixed `t`). Expiry bursts are amortised, not capped per ask.
- I-B: optionally add an import-boundary test that keeps `@ledgerforce/shared/net` out of `apps/web`.

## Checklist (security-reviewer role)

| # | Check | Verdict | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | No data-path change |
| 2 | Roles | pass | Unchanged |
| 3 | Money movement | n/a | |
| 4 | Secrets | pass | None in the diff |
| 5 | Input/transport | pass (Low L-A) | /64 key only for `inbound_email` and the upload slot; other classes and the Postmark allow-list unchanged |
| 6 | Ledger | pass | No ledger writes |
| 7 | Dependencies | pass | No new runtime dependency; lockfile unchanged; audit clean |
| 8 | Logs | pass | No new log lines |
