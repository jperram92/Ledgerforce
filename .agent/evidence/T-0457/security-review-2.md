# Security re-review T-0457: fixes for review 1

- Reviewed: f3a041bf against 7b798b36. Independent reviewer (claude), not the builder.
- **Verdict: PASS.** M1, L1 and L2 are fixed. L3 is halved, with the rest carded in T-0476. Nothing Medium or higher. Three Low findings remain.

## Findings

### L-A (Low): a replayed or slow recording blocks the company's postings
`packages/modules/tax/src/bas-lodgement.ts:137`, `packages/modules/ar/src/bas-lodged-snapshot.ts:116-123`.
With 2,000 synthetic open accrual contracts, recording took 4.0 s to 4.4 s and postings started during it waited 3.8 s to 4.2 s. A **replay**, which writes nothing, took about 3.4 s and blocked postings for about 3.3 s. A user with `tax.bas.prepare` who repeats the request can keep blocking postings of that company. Each blocked posting also holds a pooled connection (default pool 10, `apps/api/src/app.ts:375`), so about nine of them could delay other tenants on the same API process. I inferred the pool effect; I did not test it. I found no `lock_timeout` or `statement_timeout` in the db, api and infra sources I searched.
Fix: look for an identical stored lodgement before taking the exclusive lock, and do T-0476 before onboarding a company with many such contracts. Consider a `lock_timeout` on the recorder.

### L-B (Low): not every input to the BAS is behind the fence
`packages/ledger/src/bas-recording-fence.ts:9-11` says every writer of something the preparation reads holds the fence. Allocations do not (`packages/ledger/src/subledger.ts`; a standalone caller is `packages/modules/ar/src/receipts.ts:253`, `allocateReceipt`), and cash-basis labels read them (`packages/modules/tax/src/bas.ts:116`). Nor do changes to `account_system_role`, which the label query uses to recognise GST accounts. The raw labels and the excluded or carried labels are still separate queries, so such a commit between them could mix two states. I did not find or demonstrate a real decrease affected this way.
Fix: take the shared fence in the allocation writers, or correct the comment and card it.

### L-C (Low): 0117 marks its foreign keys valid without really checking existing rows
The migration runs as `lf_migrator`, which is subject to FORCE RLS and has no tenant set, so the validation query sees no rows. I put a cross-company snapshot into a 0116 database: 0117 applied, and the constraint shows `convalidated = true` over the bad row. Only direct SQL could have created such a row, and correct rows migrate properly.
Fix: before deploying to any database that has run 0116, run a superuser query for snapshots whose company differs from their lodgement's company (and the same for decreases). No migration change is needed if 0116 has never been deployed.

### Info
- "Writers never wait for each other" (fence comment, DL-1667) is true of the fence only. Posts of one company already serialise on the hash-chain tip until commit (`0009_ledger_hash_chain.sql:163`).
- A transaction that posts and then records can deadlock with another doing the same: one is aborted cleanly with 40P01. No product code does both; the only callers are the two BAS routes. Worth a sentence in the fence comment.
- Direct SQL as `lf_app` can still write a note or journal row without the fence, or store a snapshot whose declared counts are consistent but whose content is incomplete. These remain module rules, not database ones.

## 1. M1 and the fence
| Check | Result |
|---|---|
| Both original timing cases | Posting did not commit during recording. Snapshot 0/0 with no decrease; September then carries the $75.01. Correct |
| Posting starts before recording, commits after it starts | Recorder waited, then stored the decrease as `excluded`. Correct |
| Second post in one transaction while a recorder is queued | 16 ms, no self-block |
| Lock held before the fence, with a recorder queued | Fence alone: PostgreSQL resolved it in about 1 s, no error. With full posts one side got 40P01, and **the same happens with no recorder**, so the fence did not add it |
| Upgrade from shared to exclusive | One transaction alone: ok. Two at once: one 40P01 (see Info) |
| Starvation | Recorder got through 8 busy writers in under 0.2 s. A queued recorder makes new posts wait for a long open posting transaction, but they already wait for it without a recorder |
| Mixed load: 20 reversals, 20 posts, 3 notes, 5 recordings | 48 of 48 succeeded, no deadlock |

Lock order, by reading: the recorder takes the fence first and afterwards takes no period, numbering, hash-chain, bank-entry or payout lock. Its inserts take key-share locks on referenced rows; the only `FOR UPDATE` on `journal_entry` I found is in `journal_mark_reversed`, which runs after the reversal already holds the fence. I found no cycle with the T-0454 bank locks or the payout lock. I did not run those flows together with a recorder.

Other writers: reversals go through `postReversal`, which is fenced. Imports and connectors that post use the engine. `lf_app` cannot update contracts, and tax-code labels and rates are not updatable. The GST basis is read once at the start of the preparation, so a settings change cannot split the labels.

## 2. L1, migration 0117
- All three original cases are refused: another company's lodgement, a second claim under another company, and rows added to a stored snapshot.
- Also refused: fake source, too few or too many rows, `SET CONSTRAINTS ALL IMMEDIATE` before, between or after the rows, rolling back a savepoint after an immediate check, REPEATABLE READ and SERIALIZABLE, disabling triggers, and `session_replication_role`. Nothing was left stored.
- Both functions pin `search_path = pg_catalog, pg_temp` and are not SECURITY DEFINER.
- 0117 applies over 0116 rows. Old snapshots read 0 for both counts and accept no more rows. See L-C.

## 3. L2
Three equivalent concurrent confirmations (single item, duplicated item, upper-case id) gave 201, 200, 200. A concurrent request with a different list and the same key gave 409. A later retry with duplicates gave 200. One snapshot and one snapshot audit row were stored. An unknown `source_type` gives 400 without echoing it.

## 4. L3
One preparation per recording is confirmed: 2,043 queries instead of 4,053, and about 4 s instead of 12.5 s (different host load). T-0476 quotes review 1 correctly and describes the loop correctly. It should also mention that replays and confirmations hold the exclusive fence, and that `adjustable()` queries once per final invoice and the snapshot insert once per decrease, so AC-1 covers those too.

## 5. The changed test
Still a real test. With both one-claim indexes made non-unique, exactly that test failed (1 failed, 8 passed). With the fence disabled, the ledger fence test and one of the two timing tests failed; the other timing test is also protected by the held flag.

## What I ran (local initdb Postgres harness)
- Branch tests: BAS snapshot, BAS review, fence, RLS and search-path suites: 1172 passed. `bas.db.test.ts` (API): 12 passed.
- Probes, which record outcomes rather than assert them: `probe457b-module.db.test.ts.txt`, `probe457b-http.db.test.ts.txt`; output `probe457b.txt`, `probe457b-http.txt`. All in `/tmp/claude-0/s/154804194945/scratchpad/`.

## Not checked
Accounting correctness of the new warnings (DL-1663 to DL-1666); the web page changes and Playwright; full verify.sh; the other posting suites (bank, Stripe, AP) with the fence in place; pool exhaustion under load; `pnpm audit`.
