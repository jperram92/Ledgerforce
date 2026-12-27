# T-0500 bank-side review: FAIL (1 major, 8 minor, 3 info)

Reviewed 927b8b0b against eaa81e1d. Reviewer: claude, independent of the builder. Access, grants and tenant isolation were left to the other reviewer.
The code does what it says. The FAIL is for the instruction on the screen (F1): text only, no logic change.

## Major
**F1. The check shown to the user gives the wrong answer for Bankwest.**
- Where: `packages/modules/bank/src/statement-timezone.ts` (`suggestedStatementTimezone`), `apps/web/src/settings/bank-timezone-logic.ts` (`suggestZone`); also ADR-0148, DL-1781, RQ-0263 F6.
- The screen says: "Check a late-evening transaction on a statement: if it carries that evening's date in Perth, keep Perth."
- The addendum's own source S8 says a Bankwest transaction after 8 pm AWST shows on the NEXT business day. My search result for the same Bankwest page says the same.
- So a careful user sees the next day's date, concludes the bank is not on Perth time, and confirms Sydney. That restores the T-0496 F1 weakness, and confirming removes the notice for good.
- The Sydney text has the same fault. RQ-0263 S3 says NAB dates 9 pm to midnight as the next business day. The text also does not say what result means what.
- Statement lines usually show no time, so many users cannot do the check at all.
- Fix: remove this check. Say to keep the suggested zone unless the bank says otherwise, and to ask the bank which time zone its statement cut-off is in. Perth is also the stricter choice: its failure date is never later than Sydney's, so it flags and refuses at least as much. Correct the ADR, DL and RQ.
- Also record in RQ-0263 that a cut-off before midnight means a line can be dated after its real day. The effect is an extra flag, not a miss.

## Minor
**F2. A match the new zone would refuse is not reported.** Reproduced: Sydney, failure 14:30 UTC on 06/11 recorded first, then a match to the 06/11 line is allowed. Changing to Perth reports nothing for it, and the release query does not list it. This is the reviewer's own case 2, already made. The same-day rule (DL-1640) was written for a match made BEFORE the failure. "A change hides nothing" (ADR-0148) and "earlier cases now appear" (release-conditions.md) are therefore too strong. List matches made after the failure was recorded whose line is on the new bank date, or state the limit in both places. The unmatched GP-061 entry still shows on the reconciliation, so it is not wholly silent.

**F3. Late match under a completed reconciliation or in a hard-locked period: the instruction cannot be followed.** Reproduced: the change raises the issue, but unmatching is refused (`PERIOD_LOCKED` in the module; the database refuses under the completed reconciliation). The issue says "reopen a completed reconciliation first", but I found no app code that reopens a bank reconciliation. This predates T-0500, but a zone change can now raise many old ones at once. Say what to do (check, then ignore with a note), and show in the preview how many are locked.

**F4. Unconfirmed accounts are easy to miss.** The notice is only on Settings > Bank accounts. The release step says to confirm each account but gives no query to list unconfirmed ones. An archived account's zone cannot change, so the release query keeps judging its old matches on Sydney. Add a query that includes archived accounts.

**F5. At 390 the label "Statement time zone" wraps and overprints "Status"** when the value fits one line. Visible in the preview-390 and saved-390 screenshots. Cause: absolutely positioned label in `admin.css` (`.admin-table td::before`).

**F6. "1 Sync issue was raised" is said before it exists.** The save writes an outbox event; the worker raises the issue later. Say "will be raised".

**F7. Repetition.** With a Bankwest account selected, the reason and the check appear in both the notice and the zone form, and `ZONE_WHY` appears in both forms. Keep the reason in one place.

**F8. "Australian banks other than Bankwest state their statement cut-offs in Sydney or Melbourne time" is not established.** Sources cover NAB, ANZ and Macquarie. My search found Bank of Queensland cut-offs in AEST, one hour earlier in NSW daylight saving, which fits. I found nothing usable for P&N Bank (Perth hours), Suncorp or BankSA. Say "most".

**F9. Test gap.** `impact()` repeats the date formula instead of calling `app.payout_failure_bank_date`. I removed its arrival-date floor and all 35 tests in the two files still passed. Add a test with a failure before arrival, or share the formula.

## Info
- I1. A second duplicate case is not in ADR-0148: changing away and back while the first issue is open raises another late-match issue. Never a miss. Add it to the ADR.
- I2. A late match whose handler has not run yet is not counted by the preview when the new zone stops calling it late. The handler then uses the confirmed zone and stays silent. Correct, but worth a line.
- I3. The preview takes no lock, so its count can differ from the save if a match or failure lands between. The saved message uses the save's own count.

## Answers
1. **Dates: right.** 1,386 instants, 7 zones, 9 days around midnight and both daylight-saving changes, compared with an independent calculation: 0 differences. Lord Howe is not offered (refused). For 42 zone pairs and 20 failures, preview, handler, release query and guard agreed every time. Guard refuses on or after the bank date; the handler flags only after it. That difference is deliberate, but see F2. Failures without a stored instant do not move with the zone (from the code).
2. **Suggestion: sound. Check: not good enough (F1).** Using the bank, not the branch or business location, is right: a Perth business with a national bank gets Sydney.
3. **Nothing changes by itself.** With 8 matches becoming late under a completed reconciliation and a hard-locked November, matches, lines, reconciliations, entries, journal lines, balances and failures were identical before and after. The preview said 8; 8 events were written. Exceptions: F2, F3.
4. **Commit orders: agree.** The builder's tests cover match and handler in both orders; I ran them. I ran a second change against a change in flight: it waited and read the committed zone. An old "became late" event read after a change back stays silent, correctly. Duplicates over misses is the right choice.
5. **Unconfirmed: not told often enough (F4).** Safe to release for unconfirmed accounts at banks that date in Sydney time. Not safe for an unconfirmed Bankwest account; those must be confirmed first.
6. **Screens:** plain words overall; fix F1, F5, F6, F7.
7. **ADR-0148, DL-1781, DL-1782: not yet.** The design is acceptable. Accept after F1 is corrected and F2 is fixed or stated as a limit. T-0500 is not complete as a release condition until F1 is fixed; then only AC-6, verify and cross-provider review remain, plus the F4 query for the release step.

## Run
- db: 5 files, 51 tests passed. api-db: 2 files, 20. web settings and sync: 9 files, 123. unit: 2 files, 7. No timeouts.
- Own probe: 5 groups, removed afterwards. The completed reconciliation was inserted directly as admin, not through the completion flow.
- Mutations: late test `>` to `>=` gave 2 failures; arrival floor removed gave 0 failures (F9). Both restored.
- Not run: e2e (read the builder's output and 4 of the 9 screenshots), verify.sh, the real worker end to end. The builder's lock mutations were read, not repeated.

## Sources
- [Bankwest cut-off times](https://bankwest.com.au/support/payments/cut-off-times) (search result; page not opened)
- [Bank of Queensland BPAY](https://www.boq.com.au/help-and-support/online-banking/ob-faqs-and-support/faq-bpay), [BPAY cut-off](https://www.boq.com.au/fragment/terms-and-conditions/help-and-support/faqs/cut-off-time-for-bpay-payments) (search results)
- [P&N Bank contact](https://pnbank.com.au/contact/) (search result)
