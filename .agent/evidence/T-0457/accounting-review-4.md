# Accounting re-review 4: T-0457

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

- Scope: `git diff b81847ff e870766c`, reviewed 2026-12-23. Builder: claude. Reviewer: a separate Claude agent, so the cross-provider gate stays pending.
- Fixture: a decrease of net 750.10, GST 75.01.
- Paths are relative to the repository root `/home/user/Ledgerforce` at e870766c.

## Verdict: FAIL, on one finding (T1)

S1, S2 and s1 to s4 are fixed. T1 is the case I called S3 in review 3. There I rated it major and left it to T-0464. I am changing that rating, because A7 now says the records cannot show it, and I found that they can when the lodgement days are entered truthfully. Your rule fails a wrong figure without a warning in a case the records can show.

This is a narrow FAIL. LedgerForce does show notices when the earlier BAS is prepared and when it is recorded. It shows none on the BAS whose figure is wrong. If you count those earlier notices as the warning, nothing else here blocks merging as pre-release code.

## Critical

### T1. A decrease is never claimed, silently, after BASs are recorded in a batch
`packages/modules/ar/src/single-supply-bas.ts:948-1030` (carry query), `:1266` onwards (`lodgedBasWarningsOf`); ADR-0140 A7 "What the records cannot show", point 2

| Step | LedgerForce shows | Warnings |
|---|---|---|
| July has the decrease and no note. July is lodged 21 Aug, not recorded. Note issued 25 Aug | 1B 0.00 | none needed |
| August is prepared and lodged 21 Sep, not recorded | 1B 0.00 | EARLIER_PERIOD_NOT_LODGED (correct) |
| On 23 Dec the preparer records July (lodged 21 Aug), then August (lodged 21 Sep) | August is stored as claiming 75.01 | LATER_PERIOD_NOT_RECORDED, which concerns another risk |
| September is prepared | 1B **0.00**; it should be 75.01 | **none** |
| December is prepared | 1B 0.00 | **none** |

GST is overpaid by 75.01. It is a credit error, so it can be recovered within the period of review, but nothing tells the preparer.

**The records show it.** August claims a decrease carried in from July. August's lodgement day is 21 Sep; July's lodgement was recorded on 23 Dec. LedgerForce could not have carried the decrease into August on 21 Sep, because July had no record then. I read both dates from the tables (`S3 RECORDS` in the probe log). Control: with July recorded before August was lodged, August claims 75.01 and September's 0.00 is correct.

The order of recording is the normal one (earliest first), so this is ordinary catch-up recording.

**What the preparer is told today:** the recording form asks them to check that the figures are the ones lodged, and August's page says the stored figures may differ. The form has no way to enter a difference (T-0464).

**Suggested fix.** On the next unlodged BAS, and on the claiming BAS's own page, warn when a stored `carried_in` claim depends on a lodgement record (or confirmation) made after the claiming BAS's lodgement day. Suggested text: "The BAS for August is stored as claiming this decrease, but July was recorded only after August was lodged. If August as lodged did not claim it, it has not been claimed (GST overpaid)." Limit it to the next BAS, as r3 does, to avoid repeating it. Same-day recording stays unknowable. Correct A7 point 2 to match. T-0464 is still needed to correct the record.

## Major

### T2. The model test hides T1
`packages/modules/ar/src/bas-history.model.prop.db.test.ts`
- Every lodgement is recorded with `lodgedOn = today`, never the simulated lodgement day. The notes are also stamped with the real clock.
- As a result many histories become `diverged` and stop being asserted: 50 of 250 with my seed 9091. In a copy where notes and lodgement days follow the simulated clock, only 9 of 350 diverged (seed 777), and the one silent case has the same cause as T1.
- Fix: use the simulated days, and assert (B) on diverged histories whose recorded dates show the difference.

## Minor

- **t1. LATER_PERIOD_NOT_RECORDED appears on BASs already lodged, with the wrong advice** (`single-supply-bas.ts:1566`). It says "record that lodgement before you lodge this BAS" and "leave it out here", but a lodged and recorded BAS cannot be changed that way. It appears during any catch-up recording until the later periods are recorded. Use different text for a lodged BAS.
- **t2. It is noisy for quarterly and annual companies** (see check 1).
- **t3. The assertions accept any warning that lists the decrease.** I made the S1 warning name January 2020 instead of the real days: the model test still passed. The hand-written test `bas-lodged-rereview3.db.test.ts` caught it. Require the warning to name the claiming BAS or its days, and not to say "Nothing to correct".

## Your checks

**1. S1 and S2: fixed.**
- S1: August prepared on 15 October now warns and names September. S2: July to September prepared after July was recorded now warns and names July; preparing August does not.
- Monthly: quiet when prepared in the following month.

| Company | Prepared | S1 warning |
|---|---|---|
| Monthly, August | 21 Sep | none |
| Quarterly, October to December | 20 Jan | none |
| Quarterly, October to December | 10 Feb (normally due 28 Feb) | names 1 to 31 January |
| Annual, to 30 June | 20 Oct | names July to September |

- The calendar-month rule is needed for the builder's M1 case, so I would keep it. The noise arises only when a decrease is carried in, and the text is conditional. For days inside a nominal period that has not ended, a softer sentence would help: "only if you lodged a monthly BAS for these days".

**2. Model test: sound idea, incomplete.**
- Independence: it does not reuse the warning or day-coverage logic, apart from the `addDays` helper. But "what was lodged" is LedgerForce's own preparation, so it cannot detect a wrong figure that is claimed consistently, or a preparer who lodged different figures.
- Builder's test with my seeds 31337 and 8675, 250 histories each: passed.
- My stricter copy (the warning must name the claiming BAS): seed 9091, 250 histories, and seed 777, 350 histories with truthful days, gave no violations among asserted histories.
- My copy with snapshot-less and confirmed lodgements added: seed 778, 300 histories, no violations.
- Histories it cannot generate: true lodgement days; lodgements without a snapshot and confirmations; notes dated other than the decrease date; decreases of $75.00 or less; more than two decreases; decreases other than variations; revised BASs; cash basis and `ato_adjustment`; periods after November; part-month periods. It also never checks the page of an already lodged BAS.
- Mutations: removing the overlap warning fails the model test. The s3 boundary mutant and one that ignores later records both fail `bas-coverage.test.ts`.

**3. The three "cannot show" cases.**

| A7 case | True? | Clear to users? |
|---|---|---|
| 1. Unrecorded lodgement over the same days | Yes | No. Only the ADR says it. Add a sentence to the preparation page: LedgerForce knows only the lodgements recorded here |
| 2. Record differs from what was lodged | Only partly. False for T1 | On the recorded BAS, yes. On the next BAS, no |
| 3. Order within one day | Yes | Partly. The form says to record on the day you lodge, but not why the order matters |

**4. s1 to s4: fixed.** An empty confirmation now gives the cautious text. The r3 warning appears when the next lodgement is also snapshot-less. The boundary mutant fails 4 tests. The shorter correction text is accurate against the ATO extracts from review 1 and does not overstate the right to correct a debit error later.

**5. ADR-0140 A7: do not accept as written.** R14, R15 and R16 are acceptable. Correct point 2 and add the T1 rule first.

## Release conditions (separate from the merge verdict)

`Docs/process/release-conditions.md` lists every BAS card I expected: T-0464, T-0465, T-0475, T-0481, T-0428, T-0456 and T-0460, plus the check by a registered agent. I would add:
- the user-facing sentence for case 1 above;
- until T-0464 is done, a statement on the recording form of what to do when the figures differ from the lodged BAS. It now asks the preparer to check but gives no next step.

T-0456 and T-0475 together must cover the cash-basis notice. The cards say so, and the T-0475 row mentions it.

## What I ran

- Probes: 8 passed. They print figures and warnings; I judged them by reading, not by assertions.
- `bas-lodged*`, `bas-lodgement` and related database tests: 5 files, 41 tests passed. `bas-coverage.test.ts`: 12 passed. API BAS tests: 12 passed.
- In the test database only, I moved note timestamps as superuser to simulate notes recorded on earlier days.
- `Docs/accounting` and `packages/db/migrations` are unchanged in this diff.
- Kept in `/tmp/claude-0/s/154804194945/scratchpad/`: `rr457d-probe.db.test.ts.txt`, `rr457d-strict-model.db.test.ts.txt`, `rr457d-honest-model.db.test.ts.txt`, `rr457d-model-own-seeds.txt`, and the logs `rr457d-*.log`.

## Not verified

- GST Act text. Tax rules rest on ATO search extracts from reviews 1 to 3 (www.ato.gov.au returns 403); no new sources this round. The quarterly due date of 28 February is from general knowledge.
- The web pages: I read the source but ran neither Playwright nor the web unit tests. Full `verify.sh` was not run.
- Cash basis, `ato_adjustment`, and decreases other than variations.
