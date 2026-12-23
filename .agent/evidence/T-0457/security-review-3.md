# Security re-review 3, T-0457: fixes for L-A, L-B and L-C

- Reviewed: 1f8b968a against 514cd7d4, security parts only. Independent reviewer (claude), not the builder.
- **Verdict: PASS.** L-A is fixed. The allocation part of L-B is fixed and the rest carded. L-C is only partly answered: the third query in DL-1674 misses a case (Low 1).

## Findings

### Low 1: the third DL-1674 query misses rows whose entry does not exist, and nothing checks the source
`Docs/decisions/decision-log.md`, DL-1674. Migration 0116 had no foreign key on `entry_id` and no check on `source_id`. Query 3 uses an inner join, so a decrease naming a nonexistent journal entry is not returned. I planted one under 0116: 0117 applied, and queries 1 to 3 did not report it. Such a row can hold a claim, so the real decrease of that source could not be claimed or carried. Only direct SQL could create it, and the log says no deployed database has run 0116.

Fix: record a superseding decision-log entry with this query 3, plus a source query using the same four-table check as the 0117 trigger. I ran both, and both found the planted row.

    SELECT x.id FROM app.bas_lodgement_snapshot_decrease x
      LEFT JOIN app.journal_entry e ON e.tenant_id = x.tenant_id AND e.company_id = x.company_id AND e.id = x.entry_id
     WHERE e.id IS NULL;

    SELECT x.id FROM app.bas_lodgement_snapshot_decrease x WHERE NOT EXISTS (
      SELECT 1 FROM app.single_supply_cancellation c WHERE x.source_type = 'single_supply_cancellation' AND c.tenant_id = x.tenant_id AND c.company_id = x.company_id AND c.contract_id = x.source_id AND c.entry_id = x.entry_id
      UNION ALL SELECT 1 FROM app.single_supply_refund r WHERE x.source_type = 'single_supply_refund' AND r.tenant_id = x.tenant_id AND r.company_id = x.company_id AND r.contract_id = x.source_id AND r.entry_id = x.entry_id
      UNION ALL SELECT 1 FROM app.single_supply_finalisation z WHERE x.source_type = 'single_supply_final_invoice' AND z.tenant_id = x.tenant_id AND z.company_id = x.company_id AND z.contract_id = x.source_id AND z.entry_id = x.entry_id
      UNION ALL SELECT 1 FROM app.single_supply_variation w WHERE x.source_type = 'single_supply_variation' AND w.tenant_id = x.tenant_id AND w.company_id = x.company_id AND w.id = x.source_id AND w.entry_id = x.entry_id);

Queries 1 and 2 are correct and each found its planted row. DL-1674 also says bad rows are "removed": a superuser DELETE is refused by the immutability trigger, and AGENTS.md forbids deletion, so the repair needs its own design. No query can detect rows added to a 0116 snapshot after it was stored.

### Info
- **A refused confirmation still holds the exclusive lock.** A NOT_A_CANDIDATE request takes the lock and runs the full preparation before it is refused, and can be repeated. It needs `tax.bas.prepare` and a lodgement without a snapshot. T-0476 covers the cost; it could name this case.
- **A recording replay ignores a different `reference`.** The same period and day with another reference returns 200 with the stored reference. This was already so before the change.

## 1. L-A: early replay check
| Case | Result |
|---|---|
| Identical recording while the first is uncommitted | Waited, then returned the stored lodgement and snapshot as a replay |
| Different lodgement day | ALREADY_LODGED |
| Same body, other company | Not treated as a replay |
| Three concurrent confirmations, one with a different list | One stored, one replay, one ALREADY_CONFIRMED |
| Confirmation replay while a posting holds the fence | Answered at once |
| Confirmation: different list, or other company | ALREADY_CONFIRMED, UNKNOWN_LODGEMENT |

A stale answer is not possible for the stored part: lodgements and snapshots are immutable and commit together, so a match is final, and a miss is checked again under the lock. The warnings in a replayed recording are now computed without the fence, so a posting at that moment could make them slightly inconsistent. They are only returned, never stored, as with the ordinary preparation page.

## 2. L-B: allocations take the fence
By reading: every allocation goes through `lockKey`, so the fence comes before the idempotency and open-item locks. Callers may already hold a party, bank-line, batch or payout lock. That is safe, because a recorder never waits for those locks, and the row locks its inserts take do not conflict with what I found those callers holding. Shared holders do not block each other. A wait that involves only the queue behind a recorder is resolved by PostgreSQL in about 1 s without an error (tested in re-review 2).

**Bank, payment and payout flows beside a recorder.** I patched the test fixture to run a loop beside each suite that takes the exclusive fence and the same kinds of row lock a recording takes, holds them for about 20 ms, and rolls back.
- Suites: bank matching, locks, reconciliation and payout pairing; AP payment batches, confirmation and refunds; AR receipts, refunds, credit notes, prepayments and write-offs; all Stripe connector suites; ledger allocation and reversal; BAS; and the API bank, Stripe webhook and BAS suites.
- **Result: no deadlock was recorded in any database whose fixture reported, and no recorder error.**
- One test failed under the loop: SS-PLAT-479 in `subledger.allocation.db.test.ts` counts waiting locks and saw my extra recorder. It passes without the loop. Three files also timed out in cleanup in the first run, because my loop used up the fixture's connection pool. After I limited the loop to one per database, those three had no timeout.
- Limits: the loop stands in for a recorder and is not `recordLodgedBas` itself. Most suites run one flow at a time, so this is good evidence against a two-party deadlock and weaker evidence for three or more parties.

## 3. L-C
See Low 1.

## 4. Cards
- **T-0476: accurate.** Its extra loops and the note that replays now skip the lock are correct.
- **T-0482: accurate but incomplete.** The known writer to name is the GL role rebind (`packages/modules/gl/src/rebind.ts`), which updates the binding. `app.sod_settings.report_timezone` is another unfenced input: it decides which day a note counts as held, and several statements read it. I found no wrong snapshot from it. Add it to the card, and to the "not fenced" list in `bas-recording-fence.ts`.

## What I ran (local initdb Postgres harness)
- Without the loop: 47 database test files, 323 tests, all passed. This includes the branch's own BAS, fence and allocation tests.
- With the loop: 46 of those 47 files passed after the rerun described above; the other is the SS-PLAT-479 file. The API bank, Stripe webhook and BAS suites also passed (38 tests).
- Probe source `probe457c-module.db.test.ts.txt`, output `probe457c.txt`, loop `probe457c-recorder-loop.patch`, loop logs `storm1.log` and `storm2.log`. All in `/tmp/claude-0/s/154804194945/scratchpad/`.

## Not checked
The accounting changes (coverage rule, warnings, `claimed_before_note_held`); the web page and Playwright; full verify.sh; replay timing with 2,000 contracts; several real recordings running against parallel bank and payout traffic; `pnpm audit`.
