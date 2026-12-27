# T-0500 bank-side review 2: PASS (0 major, 4 minor, 3 info)

Reviewed a62af06e against 927b8b0b. Reviewer: claude, independent of the builder. Access, grants and tenant isolation were left to the other reviewer.
F1, F2 and F4 to F9 of review 1 are closed. F3 is closed in substance; its new text needs R1 and R2.

## Minor (fix R1 and R2 before merge; text only, no re-review needed from the bank side)
**R1. The issue message is cut off for the new same-day case.** `StripePayoutLateMatchError` keeps 1,000 characters (also the database limit). For a same-day match raised by a zone change, the message is about 1,065 characters with the account name "Operating" and 1,083 with "Bankwest Operating". An ordinary late match raised by a change is also cut with a longer name (1,012 with "Harbour and Company Trading Account"). The part lost is the end: what to do under a completed reconciliation. The advice above the message on the issue page still says it, so the person is not left without it. Shorten the text and test the longest case.

**R2. "Record the correction in an open period" is unclear, and could lead to a double entry.** Where: `payout-late-match.ts`, `apps/web/src/sync/logic.ts`, ADR-0148 decision 4, T-0514.
- GP-061 already cancels GP-027, so the payout itself needs no correction. Only the deposit may be missing from the books.
- Say: "If the deposit's own entry is missing, record it in an open period. If it is already in the books, post nothing."
- Say what to do when the deposit IS this payout: leave the match and ignore the issue with a note. No text says this now, and the new same-day rule can raise such a match (see answer 2).
- Put the completed-reconciliation check before "have the period reopened". Otherwise two people reopen a period and the line still cannot be unmatched.
- The heading "matched to a later bank deposit" is wrong for a same-day line.

**R3. The stale-preview refusal is not in plain words.** `ZONE_CHANGED` has no text in `bankRefusal`, so by the code the screen says "LedgerForce did not accept this (ZONE_CHANGED). Try again, or ask the Owner." Say that the zone changed meanwhile and to check what changes again.

**R4. The notice on the reconciliation report is out of line at 1440:** it starts at the window edge, 24 px left of everything else (`.page-note` gets a margin only below 900 px). The match page uses the same class.

## Info
- I1. `matched_at` is set before the guard waits for the payout lock. A match that started before a failure was recorded, but committed after it, can count as "before". It would then not be raised on the same day after a zone change. Very narrow; from reading the code, not reproduced.
- I2. The Sydney text says banks "date their statements" in Sydney or Melbourne time, while the sources are mostly cut-off times. It is marked as an assumption, so acceptable.
- I3. The recheck runs only with the worker's outbox and only for the payout owner's company. ADR-0148 says so.

## Answers
1. **F1, F8: yes.** Bankwest keeps Perth; NAB and Commonwealth Bank keep Sydney; anyone unsure asks the bank. The web, module, ADR, DL-1805 and RQ-0263 agree. The old sentences stay in the RQ addendum and DL-1781, with later entries correcting them.
2. **F2, F9: right for money.** It raises for checking only; nothing is unmatched or posted. It matches the guard, which refuses the same match today.
   - Failure received late, payout matched before that: not raised on the same day (tested).
   - Line imported, or matched, after the failure was received and dated on the bank date: the guard refuses it, as before T-0500. If another zone allowed it, it is raised. That can be a correct match, where the money arrived and went back the same day. An extra flag is acceptable, but the person must be told to keep it (R2).
3. **F3: possible in the product.** A hard-locked period reopens with two approvers; an issue can be ignored with a note; an entry can be posted in an open period. The accounting is right once R2 is applied: the wrong link stays in the completed reconciliation and the ledger is not wrong because of it. **T-0514 need not be a release condition**: there is a workaround and no wrong balance. List it as a known limit in the release notes.
4. **F4: closed.** The notice shows once on each of the two screens. The query lists unconfirmed accounts, archived ones too, and an archived account can be corrected (tests passed).
5. **F5 to F7: closed.** At 390 the label no longer overprints. I also looked at People, Audit log, Chart of accounts, a manual journal, a payment batch and a bill at 390: no overlap or lost text. New blemish: R4.
6. **Locked matches in the preview: not needed for the first release.** Each issue is handled one by one and the text covers it. Add the count with T-0514.
7. **ADR-0148, DL-1781, DL-1782, DL-1803 to DL-1806: can be accepted from the bank side**, with the R2 wording corrected in ADR-0148. T-0500 is then complete as a release condition apart from AC-6, verify, cross-provider review, the security re-review, and the listed release steps (worker first, confirm Bankwest accounts, run both queries).

## Run
- db: 7 files, 71 tests passed. api-db: 3 files, 38. web: 10 files, 132. unit: 7 files, 43.
- e2e: 7 spec files, 73 passed (zone, notices, late-match issue, chart and journals, bills, people and audit, payment batch).
- Message lengths measured by calling the real message function.
- Not run: verify.sh, the real worker end to end, other admin screens at 390. The builder's mutations were not repeated. The two-session deadlock test ran as part of the db suite.
