# Security re-review: T-0422 (fix for T-0418 review finding N-5)

- Reviewer: claude, acting as security-reviewer (independent sub-agent; did not build T-0422)
- Range: `51e6bc5f..eab714c0` on `feat/T-0422-ses-asker-bound`
- Date: 2026-12-15
- **Verdict: PASS.** N-5 is closed: every ask now costs a fixed amount and the whole state has a fixed size. The LRU eviction opens no bypass that is cheaper than the residual already stated (about 20 keys). Amendment 4 states the remaining risks honestly. Remaining items are Info only:
  - SS-PLAT-399 should become deterministic.
  - Add one sentence on evicting SNS's own entry.

## Commands run

All in a scratch worktree, `/tmp/claude-0/s/154804194945/scratchpad/rr422` at `eab714c0`, after `pnpm install --offline`. I removed it afterwards with `git worktree remove`. No docker.

| Command | Result |
|---|---|
| `npx vitest run packages/modules/ap/src/{ses-inbound,aws-sigv4}.test.ts infra/test/install-contract.test.ts` | 3 files, 92/92 passed |
| SS-PLAT-399 timing test (`-t "SS-PLAT-399 the cost"`), 15 runs idle and 15 runs with every core (4) busy-looping | 30/30 passed |
| Probe H (unit test, deleted afterwards): backstop full, then 60,000 distinct /64s ask for one hot URL | 870 ms in total (about 14 µs per ask, flat). The same probe took 50 s before the fix. |
| Probe I: 1,100 IPv4 keys, 5 rounds of 2 asks each, backstop disabled | 11,000 asks granted, against 2,200 without churn: budgets restart (see Q3) |
| Probe J: SNS asks for its real URL (refused), 256 keys ask for 512 new URLs, SNS retries from a second address 20 s later | Retry refused (not shared). Without the eviction step, the retry is shared and granted. |
| `pnpm audit --prod` | No known vulnerabilities found |
| `git diff --stat 51e6bc5f eab714c0 -- '**/package.json' pnpm-lock.yaml` | Empty |

## Answers

**Q1. Is N-5 closed? Yes.**
- Each URL keeps at most `MAX_ASKERS_PER_URL = 4` askers. `askAndShared` filters and splices that list, so it handles at most 5 entries per ask.
- The URL map (512) and the client map (1,024) are both maintained by `touch()`. On a hit it deletes the key and re-inserts it, which is O(1). On a miss it drops expired entries from the front, stops at the first fresh one, then evicts the single oldest entry if the map is still full.
- `recent` holds at most 30 entries, and each client's list at most 2.
- Probe H matches: 60,000 hot asks with a full backstop took 870 ms, against 50 s before. SS-PLAT-399's state assertions hold.

**Q2. Is the cost per ask really constant? Yes, amortised.**
- Each map entry is inserted once and removed at most once. The front-prune loop therefore does O(1) work per insertion on average.
- One call can drop a backlog of expired entries in a burst, up to about 1,536 deletions after a quiet minute. That is bounded and trivial.
- If the clock steps backwards (`Date.now`), the prune loop stops early. The size caps still hold, so nothing becomes unbounded.
- `certificateBudgetKey` is fixed-size string work.
- No path is O(n) in the number of clients or URLs.

**Q3. Does LRU eviction open a new bypass?**
- **Resetting a client's budget by churning more than 1,024 keys: yes, but it gains nothing new.** Probe I shows budgets restart once a key is pushed out. However:
  - the global backstop of 30 per minute still bounds outbound requests;
  - churning needs more than 1,024 keys, far more than the roughly 20 that already fill the backstop and reserve (the stated N-3 residual);
  - asks no longer cost O(n), so churning cannot burn CPU either.
  - This existed before T-0422. Amendment 4 and F15(a) now state it.
- **Evicting SNS's real URL entry: possible, also dominated.** Pushing SNS's refused first ask out of the URL map before its retry about 20 s later takes 512 new URL asks. At 2 per key that is about 256 keys inside the gap (probe J). An attacker with that many keys can drain the reserve with 20 anyway, so this is not a cheaper attack.
  - I-1 (Info): add one sentence to amendment 4 that "shared" detection can also be defeated by evicting the URL entry with about 256 keys. It is covered by the same residual.
- **Hijacking the asker list itself: no.** Each client is de-duplicated (`a.client !== client`). An attacker who asks for SNS's real URL only makes it shared, which helps SNS. Keeping only the 4 most recent askers cannot hide 2 distinct askers inside the minute.

**Q4. Is SS-PLAT-399's timing ratio too flaky for CI? Low risk, but not deterministic.**
- The test compares two batches of 2,000 async asks and requires `last < 4 × first`.
- In practice JIT warm-up makes the first batch slower, which gives extra margin. It passed 30/30, including with all 4 cores saturated.
- It can still fail on a long garbage-collection pause or a scheduler stall during the last, roughly 10 ms batch, which is plausible on a shared CI runner.
- Suggested deterministic replacement:
  - Add a work counter to `certificateBudget`. For example, a test-only `workDone()` that counts loop iterations in `touch()` (front prune plus eviction) and entries handled in `askAndShared`.
  - Assert that the counter's increase over asks 38,000 to 40,000 equals, or is at most, its increase over asks 0 to 2,000. Alternatively, assert a fixed ceiling per ask, such as at most 8 operations.
  - This catches the N-5 mutation exactly, with no timing involved.
  - The `askersOf` / `trackedUrls` / `trackedClients` caps, already asserted in the first SS-PLAT-399 test, are the other deterministic half.
  - Keep the timing ratio, if wanted, as a non-gating benchmark, or loosen it to 10×.

## Findings

No Critical, High, Medium or Low findings.

### Info

- I-1: state that the URL entry can be evicted with about 256 keys (Q3); it falls under the same residual.
- I-2: make SS-PLAT-399 deterministic with an operation counter (Q4).
- I-3: amendment 4 and RQ-0242 F15 are honest:
  - the memory claim is corrected, including the budget restart after 1,024 keys;
  - the IPv4 threshold (about 20 addresses) is stated;
  - the NAT46 note is added;
  - the SNS-ranges claim is withdrawn, with a reason. S24 is recalled, not fetched, and is marked as such; T-0405 confirms it live.

## Checklist (security-reviewer role)

| # | Check | Verdict | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | No data-path change |
| 2 | Roles | pass | Unchanged |
| 3 | Money movement | n/a | Bills intake |
| 4 | Secrets | pass | None in the diff |
| 5 | Input/transport | pass | Bounded state, constant per-ask cost (probes H, I, J) |
| 6 | Ledger | pass | No ledger writes |
| 7 | Dependencies | pass | None added; audit clean |
| 8 | Logs | pass | No new log lines |

## ADR-0139

With N-5 fixed, amendments 3 and 4 together are sound and their residuals are stated honestly. Accepting them under DL-0691 is justified once T-0422 merges with T-0418. Releases and merges to `main` remain with the product owner.
