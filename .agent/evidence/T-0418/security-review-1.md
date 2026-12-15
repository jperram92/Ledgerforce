# Security re-review: T-0418 (fix for T-0417 re-review findings N-3 and N-4)

- Reviewer: claude, acting as security-reviewer (independent sub-agent; did not build T-0418)
- Range: `3aabbf67..3550a2d9` on `feat/T-0418-ses-cert-budget-ipv6`
- Date: 2026-12-15
- **Verdict: FAIL.** The fix introduces one new Medium finding (N-5). It is small to fix.
  - Address normalisation could not be bypassed.
  - N-4 is closed by documentation, with a test.
  - The N-3 residual is stated honestly, with one gap: IPv4 is not mentioned.
  - **N-5:** the new per-URL list of who asked for a URL ("askers") has no size cap. It is scanned in full on every request, so cost grows with the square of the request rate. An attacker who holds a /48 (free from tunnel brokers) and knows a topic ARN can stall Node's single thread. That takes down the whole API, not just SES intake.

## Commands run

Scratch worktree `/tmp/claude-0/s/154804194945/scratchpad/rr418` at `3550a2d9`, `pnpm install --offline`. It was removed afterwards with `git worktree remove`. No docker.

| Command | Result |
|---|---|
| `npx vitest run packages/modules/ap/src/{ses-inbound,aws-sigv4}.test.ts infra/test/install-contract.test.ts apps/api/src/security/inbound-body.test.ts` | 4 files, 105/105 passed |
| `npx vitest run --project api-db apps/api/src/ap/{ses,postmark}-inbound.db.test.ts` (local initdb) | 2 files, 29/29 passed |
| Probe E (unit, deleted): `certificateBudgetKey` on 24 address forms | See Q1 |
| Probe F (unit, deleted): 20 attacker keys try to promote forged URLs into the shared reserve, then SNS asks from 2 addresses | See Q2 |
| Probe G (unit, deleted): global budget fully used, then 60,000 distinct /64 keys ask for one uncached URL | See N-5 |
| `pnpm audit --prod` | No known vulnerabilities found |
| `git diff --stat 3aabbf67 3550a2d9 -- '**/package.json' pnpm-lock.yaml` | Empty (no dependency changes) |

## Answers

**Q1. Can normalisation be bypassed? No.** Probe E covered uppercase, leading zeros, brackets, zone ids (`%eth0`, `%25eth0`), embedded dotted IPv4 and `::ffff:`. Every alias of one /64 gives the same key (`2001:db8:1:2::/64`).
- `::ffff:` mapped IPv4, in any case, folds to the bare IPv4. The hex-form mapped address `::ffff:c633:6407`, IPv4-compatible `::a.b.c.d` and NAT64 `64:ff9b::a.b.c.d` all land in the /64 `0:0:0:0` or `64:ff9b:0:0`.
  - These forms *merge* clients rather than split them, so an attacker gains nothing.
  - Node gives socket addresses in canonical dotted form, so the hex form only arrives through a trusted XFF.
  - I-1 (Info): if the API were ever reached through SIIT/NAT46, every IPv4 client, SNS included, would share one key, like N-4. Mention it next to the proxy note if you like.
- A string that is not an address (`unknown`, or `198.051.100.7`, which Node does not accept as IPv4) is used as given. Such strings can only come from a spoofable XFF, which the hop rules already cover.

**Q2. Can two attacker keys promote forged URLs into the reserve? Yes, as the ADR expects. It raises the attack cost from about 15 keys to about 20.**
- A forged URL that is fetched gets a 404, and that failure is remembered for 60 s. Later asks for it stop at the failure cache and never reach `spend`, so a fetched URL cannot be "re-shared".
- An attacker can still promote a URL whose first ask was *refused*. Ten keys fill the 20 general slots. Then each of 10 pairs asks for one refused URL from key A (recorded, charged) and then from key B, which makes it shared and lets it use a reserve slot.
- Probe F: the attacker used 20 IPv4 keys and 30 outbound requests. SNS's real URL was then refused from two different addresses, with 0 outbound requests.
- So the reserve adds about 5 keys of cost. It does not stop a coordinated attacker. ADR-0139 amendment 3 and RQ-0242 F14 say this.
- One wording fix: the threshold is also about 20 **IPv4 addresses**, which are cheap in any cloud. The ADR only describes the residual as /64s.

**Q3. Are memory bounds held? Partly. The outer maps are bounded; the inner asker maps are not, and that is N-5.**
- These are bounded:
  - `perClient`: at most 1,024 keys, each holding at most 2 timestamps.
  - `askers` outer map: at most 512 URLs.
  - `failed`: at most 64 entries.
- The per-URL inner map `askers.get(url)` has no cap. It loses entries only when they are older than a minute, so it holds one entry per distinct key that asked for that URL in the last minute.
- The claim in ADR amendment 3 and RQ F14 that "each key records at most 2 asks a minute and the ask memory stays bounded" holds per key, not in total. A /48 has 65,536 keys, and after 1,024 keys the `perClient` eviction resets old keys' budgets anyway.

**Q4. Is the residual stated honestly? Mostly.**
- Correct as written:
  - the threshold of about 20 /64s;
  - the cold-cache window;
  - the assumption that SNS retries from a different address, including what happens when it does not;
  - email staying in S3;
  - N-4 being an operator misconfiguration.
- Gaps:
  - (a) The ADR does not say the same threshold is about 20 IPv4 addresses.
  - (b) The memory claim is overstated (Q3).
  - (c) "Allowing only SNS's published ranges at the proxy closes it" is unverified. AWS's `ip-ranges.json` does not, as far as I know, publish a separate SNS service range. Cite a source or soften the wording; T-0405 could check this.

## Findings, ranked by severity

### Medium

**N-5: The asker map per URL is unbounded and scanned in full on every ask. The cost is quadratic, and it can stall the whole API's event loop.**
- Where: `packages/modules/ap/src/ses-inbound.ts`, `askAndShared`: `who.set(client, t)` followed by `for (const [c, at] of who)` on every call, with no size cap. The same applies to the full `askers` scan when the outer map is full.
- How:
  1. Fill the 30-slot budget, reserve included, using about 20 keys (Q2).
  2. While it stays full, every further ask is refused before any fetch. Refused URLs never enter the failure cache, so a single "hot" uncached URL keeps reaching `spend`.
  3. Each ask from a new key adds an entry to that URL's map and then walks the whole map.
- Requirements: a configured topic ARN, plus many distinct budget keys. A /48 gives 65,536 /64s, and tunnel brokers hand them out free. Above 1,024 keys, the `perClient` eviction resets budgets anyway.
- Nothing upstream stops it per /64:
  - the `inbound_email` rate class keys on the full /128 (T-0421);
  - requests are small (≤ 1 MiB) and quick;
  - signature checking comes *after* `spend`.
- Probe G: 60,000 asks took 50.3 s in total, an average of 0.84 ms per ask, rising to about 1.7 ms at the end (about 28 ns per map entry). At a steady rate R requests per second the map holds about 60·R entries, so CPU use grows with R². The single Node thread saturates at about 800 requests a second. That stalls every route for every tenant, not just SES.
- The 4-slot inbound limit does not help: every request that is in flight is CPU-bound.
- Fix (any one, with a test that asks from many keys stay O(1) each):
  - Cap each URL's asker map at a small number (for example 4, keeping the most recent). The shared test only needs "2 or more distinct".
  - Or store just `{firstKey, firstAt, shared}` per URL.
  - Also make the full scan when the outer map is full amortised, or remove it (drop the oldest entry without scanning).
- Correct the ADR and RQ memory claim to match.

### Low

**N-3 (residual, unchanged in kind):** about 20 keys exhaust the backstop and the reserve while the cache is cold (probe F). The ADR states this. Add "about 20 IPv4 addresses" next to the /64 wording, and soften or cite the SNS-ranges claim (Q4).

### Info

- I-1: NAT46/SIIT would collapse all IPv4 clients into one /64 key (Q1).
- I-2: `certificateBudgetKey` writes zero groups as `0` (`2001:db8:0:0::/64`). Keys are consistent with each other; this is cosmetic.
- I-3: N-4 is closed. install.md now requires a front TLS proxy to append XFF with `LF_TRUST_PROXY_HOPS=2`, and explains the SES consequence. The install-contract test SS-PLAT-394 checks the wording.

## Checklist (security-reviewer role)

| # | Check | Verdict | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | No data-path change |
| 2 | Roles | pass | Unchanged |
| 3 | Money movement | n/a | Bills intake |
| 4 | Secrets | pass | None in the diff |
| 5 | Input/transport | **fail (N-5)** | Normalisation sound (probe E); reserve behaves as documented (probe F); unbounded asker scan (probe G) |
| 6 | Ledger | pass | No ledger writes |
| 7 | Dependencies | pass | None added; `pnpm audit --prod` clean |
| 8 | Logs | pass | No new log lines |

## ADR-0139

Amendment 3 should not be relied on until N-5 is fixed and the memory claim in rule 4 and RQ-0242 F14 is corrected. The earlier acceptance, conditional under DL-1525 and met by T-0417, is not affected: T-0418 is extra hardening. But T-0418 itself must not merge as it is, because it would add a whole-API DoS.
