# T-0516 accounting re-review 2

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

Commit 30f531af (feat/T-0516-first-company), changes since 8a5d22cf without the merged working branch. Builder: Claude. Reviewer: Claude, a separate agent, so this does not satisfy the cross-provider gate. Date: 2026-12-28 (UTC).

## Verdict: FAIL (one major, M3)

M1, M2 and m1 to m7 are fixed as asked. One reader of a future settings row was missed, the Tax settings page, and it leads back to M1.

## M3 (major): Tax settings says "Not set yet." when the settings start later

- `GET /setup/tax` returns the settings in force today (`apps/api/src/settings/tax-settings.controller.ts:134`). For a company created with the next period that is null.
- `apps/web/src/settings/TaxSettingsPage.tsx:84` then shows "Not set yet." with an empty form: no basis, no frequency, no month. The BAS screen and wizard step 3 say the opposite. The set-up screen sends the owner to this page to correct the basis.
- Tried at module level. Company created 27 December 2026, quarterly, accruals, first period January to March:
  1. The settings for 28 December are null (so the page shows "Not set yet.").
  2. Opening balances at 30 November hold 4,000.00 of old-system sales and 400.00 GST. A sale of 1,000.00 plus 100.00 GST is posted on 5 December.
  3. The owner fills in the empty form from October 2026, accruals, quarterly. It is saved.
  4. The October to December BAS is now prepared: G1 1,100.00, 1A 100.00. GST of 500.00 is owed. Nothing warns. This is M1 again.
- Saving from December instead gives a "part of a quarter" BAS for 1 to 31 December. An added row cannot be removed: there is no such function and `lf_app` has no DELETE right.
- DL-1844 item 2 ("works until then") is therefore not true for this reader. My first review's reader list did not name this page either.

Smallest fix:
1. When no row is in force today but one starts later, the API also returns that row. The page says "Set from 1 Jan 2027: accrual basis, quarterly BAS." and the form is filled from it, including the month.
2. When the chosen month is before the first settings date, say before saving: "This makes LedgerForce prepare your BAS from <day>. Do this only if every sale and purchase from that day is entered here. It cannot be undone."
3. Tests: API and page with a future first row, and the note for an earlier month.

## Minors worth a change before merge

- **n1. Documents entered before the first period.** In the gap, an accruals invoice dated 28 December posts and reaches no LedgerForce BAS. That is right, because the old system lodges that quarter. But the BAS screen only says to lodge it "from your old system", which does not hold that invoice. Add to `basNotStarted`: "Include any sale or purchase dated before that day that you entered in LedgerForce." The set-up note needs the same sentence.
- **n2. T-0528 misses the worst case.** See check 6.
- **n3. Year end.** Add a known-limits row to the release notes and a card. See check 5.

## The seven checks

**1. M1 and a settings row that starts later.** The choice and wording are right. Results for a company created 27 December with January to March as its first period:

| Reader or document | Result | Right? |
|---|---|---|
| Opening balance at 31 December | Posts | Yes |
| Journal sale 28 December | Posts, in no BAS on either basis | Yes, with n1 |
| Invoice 28 December, paid 10 January, accruals | Not in January to March | Yes, with n1 |
| The same, cash | In January to March: G1 1,100.00, 1A 100.00 | Yes |
| BAS October to December | Refused (`NO_TAX_SETTINGS`); the screen text names both causes | Yes |
| Single-supply contract 28 December | Refused, "no GST basis is in force on 2026-12-28"; the `?? 'accrual'` fallback is never reached | Yes |
| Basis corrected from the first settings date | Accepted | Yes |
| Another basis from an earlier month | Refused, names 1 Jan 2027 | Yes |
| Credit-note coding (read in code only) | Net when no row is in force | Yes |
| Tax settings page | "Not set yet." | **No, M3** |

T-0503 after both merges (its module run against this branch's companies):

| Day | Default period | Oldest unrecorded |
|---|---|---|
| 28 December 2026 | None in force | None |
| 28 January 2027 | January to March, in progress | None |
| 2 April 2027 | January to March | January to March |

- The link still names the right period.
- The trial merge joins `bas-default-period.ts` cleanly. `BasPreparationPage.tsx` and `logic.test.ts` conflict. Keep both the `notStarted` branch and the `q.isError` branch with `oldestNote`.
- After M3's save from October, the link would offer October to December, so M3 matters there too.

**2. T-0158's changed expectation.** Right. The settings are chosen, and the step asks whether they are chosen. Rows are never removed, so the reason holds.

**3. M2.** Fixed. I made 150 companies: start months 1, 2, 4, 7 and 10; three frequencies; five creation days; both choices. I posted on the day before the period, its first, middle and last day, and the creation day. All 750 postings were accepted. Your February and January cases and the 500-run property test pass, and the property states the right rule.

**4. m1 to m7 and the end-to-end test.**
- m1 to m7 are done. `INV-` and `CN-` are refused in both directions. The refusals name Company settings and no internal id. The end-to-end figures and balances are the ones I worked out.
- Adding last month in Tax settings is safe in the test: BAS is monthly, the basis is the same, and that month is complete. For a user it is safe only if every sale and purchase from that day is entered and the month starts a BAS period. The page says neither. M3 fix item 2 covers it.

**5. Year end.** The refusal text is enough for the first release; I do not make it a condition. Nothing wrong is posted, the text says what to do, and the next year can be added at any time beforehand. But every posting stops on the first day of the new year, including those made without a user, and nothing warns. Add a known-limits row ("Add the next financial year in Company settings before the current one ends; until then nothing can be posted in it") and a card for a warning. I found neither.

**6. T-0528.** The right card and rightly a release condition, but its rule must change (also in SS-PLAT-584):
- AC-1 excludes an opening balance on the period's last day. That is the worst case: the whole period is then in the old system. Tried: first period October to December, opening balance at 31 December. The BAS is nil, 400.00 GST is missing, and by AC-1 nothing would warn.
- The same holds when the opening balance date is after the period, for example monthly BASs from October with an opening balance at 31 December.
- AC-2 contradicts AC-4: opening balance 31 December and first entry 5 January would warn although nothing is missing.
- Rule to use: warn for every BAS period that starts on or before the opening balance date. Only without an opening balance, warn for every period that starts before the first posted entry, in words that allow for a business that had no sales yet.

**7. Acceptance.**

| Record | From the accounting side |
|---|---|
| DL-1820 | Can be accepted |
| DL-1822 | Can be accepted; its amendment still says "nil BAS", so add that the test now checks figures (m7) |
| DL-1844 | After M3; its status already says accepted, and item 2 must name the Tax settings page |
| ADR-0150 | After M3, with item 7's list extended by that page |

## Run

- Targeted tests: 43 files, 305 tests, all passed (set-up, ledger series and periods, company limit, tax defaults and settings, chart, API companies, tax settings and end-to-end, web set-up, reports and settings).
- Two probe files plus the T-0503 module; copies are in `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/` (`zz-t516r2.db.test.ts`, `zz-t516r3.db.test.ts`).

## Not verified

- M3's page text comes from reading the code and from the null settings; I did not open the page in a browser.
- Credit notes, supplier bills and Salesforce records dated in the gap were not posted.
- GST Act and ATO pages were not opened (403 or not resolving here). No new legal point is relied on.
- No full verify.sh, no own browser run, no test of the merged T-0503 branch as a whole.
