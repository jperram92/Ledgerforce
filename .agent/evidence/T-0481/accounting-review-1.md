> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0481 accounting review (234ab4a6, base dbf56a3d, 2026-12-24)

Reviewer: Claude, the same provider as the builder. This does not replace the cross-provider review.

## Verdict: FAIL (P1, P2, P3)

The rule is right for a company with one settings row that covers the whole period. In the three cases below the screen still opens on a month, or part of a quarter, with a wrong note or no note. That is the fault this card exists to remove.

## Critical

### P1. A new company's first quarter, or first year, opens on a month
`lastFullBasPeriod` returns null when no period has ended since the first setting; `basDefaultPeriod` then falls back to last month.

| Setting | As at | Opens on | Result |
|---|---|---|---|
| quarterly from 1 Oct 2026 | 15 Nov 2026 | October | prepared with no warning, and **recorded** |
| annual from 1 Jul 2026 | 15 Nov 2026 | October | prepared with no warning, and **recorded** |
| quarterly from 1 Nov 2026 | 15 Nov 2026 | October | refused, NO_TAX_SETTINGS |

- In the first two rows the note says "No BAS frequency is in force". That is false: the setting is quarterly or annual.
- Once October is recorded, the real quarter overlaps it and cannot be recorded, and a lodgement record is immutable.
- For an annual company this lasts from August until the end of its first year.
- The unit test "none in force yet: null" fixes the wrong behaviour in place for a setting that has started.

**Fix.** If a setting is in force today and no period has ended under any setting, return the period in progress (1 October to 31 December), marked as not ended. Recording it is refused until it ends, so it cannot do harm. Note: "Your first BAS period in LedgerForce, 1 Oct 2026 to 31 Dec 2026, has not ended yet." Keep last month with a null frequency only when no setting is in force today.

### P2. Any new settings row cuts the period, even when nothing changed
The cut uses the next row's date and never compares the rows. Quarterly from 1 Jul 2024, and quarterly again from 1 Nov 2026 on the same basis:

| As at | Opens on | Should be |
|---|---|---|
| 15 Nov 2026 | 1 to 31 October, prepared without a warning and recorded | July to September |
| 5 Jan 2027 | November to December | October to December |

The settings route adds a row when the same values are saved from another month. It also happens when a change is made from 1 November and then corrected back, because a row can only be corrected, not removed. For an annual company saved again from 1 January, the year becomes two halves.

The note then says "Opened on the last full quarter", which is not true. It also says this for every real transitional period.

**Fix.**
- Join consecutive rows that have the same frequency **and** the same GST basis before cutting. Keep the cut when the basis differs, because the preparation refuses a period across it.
- When the period is not a whole month, quarter or year, say so: "Opened on 1 Nov 2026 to 31 Dec 2026, part of a quarter, because the BAS settings change on 1 Nov 2026. Check that the ATO gave you a BAS for these dates." Return a flag for this from the API.

### P3. When the route fails, a quarterly company silently gets last month
`BasPreparationPage.tsx`: on `dq.isError` the page prepares the browser's last month and shows no note. This is the old fault with nothing to tell the user. I read this in the code; I did not run it.

**Fix.** Show a note: "LedgerForce could not read your BAS frequency, so this opened on last month. Check the dates before you record a lodgement." Alternatively show the error with a retry and prepare nothing until dates are chosen.

## Your checks

1. **The rule**

   | Case | Result |
   |---|---|
   | Monthly, quarterly, annual with one long-standing row; first day of a period; time zone | right |
   | Annual, first year | P1 |
   | Monthly, then quarterly from 1 November | November to December is the only period the settings leave, and it can be recorded. The note must say it is part of a quarter (P2) |
   | Change in the middle of a month | cannot be stored: settings start on the 1st |
   | Two changes close together (quarterly 1 Nov, monthly 1 Dec) | consistent, no gap or overlap; November is called a "full quarter" (P2) |
   | GST registration in the middle of a period | the setting starts on the 1st, so the first period is slightly too long at the start. Harmless if nothing was posted under GST before registration. P1 applies until that period ends |

   On the transitional period: the ATO, by search extract, says a voluntary change to monthly takes effect from the start of the next quarter, and one made early in a quarter can generally start straight away. So a November to December BAS is probably not one the ATO issues, and a setting dated inside a quarter is more likely an entry mistake. Following the stored settings is defensible only with the note.
2. **Agreement with recording**
   - The default has always ended, so its lodgement day is acceptable.
   - If a month inside the quarter was recorded before, the quarter opens with the PERIOD_OVERLAPS_LODGEMENT warning and recording is refused. That is warned, so acceptable.
   - After a basis change the default stays on one basis, so it can be prepared.
   - The exceptions are P1 and P2.
   - **Oldest unrecorded period:** useful, but a new card. "Not recorded" does not mean "not lodged": a company that starts using LedgerForce has older BASs lodged elsewhere. A link such as "July to September is not recorded as lodged" is better than changing the default. It is not a release condition.
3. **Route: right.** `tax.read`, the same as the preparation. A bad id gives 400, no permission 403, another tenant's company 404, and the settings query is limited to the company.
4. **Screen.** Explicit from/to win and the default is then not asked for. The note is wrong in P1 and P2 and missing in P3.
5. **Release condition: not complete.** It is complete once P1 to P3 are fixed and tested, with `verify.sh` and the cross-provider review.

## Optional
- An address with only `from` or only `to` still opens the month that holds it, also for a quarterly company. Older than this card.
- While the default loads, From and To already show last month. Leave them empty until the answer arrives.

## Tests to add
Quarterly from 1 October as at 15 November; annual in its first year; the same settings saved again mid-quarter, as at both dates; a basis change mid-quarter; the part-period note; a failed route.

## What I ran
- 7 probe tests (`rr481-unit.test.ts.txt`, `rr481-probe.db.test.ts.txt`, output `rr481-probe.log`), including preparing and recording the default period.
- Targeted tests: 6 files, 34 passed (`rr481-tests.log`).
- Not run: Playwright, `verify.sh`, the web page itself.
- www.ato.gov.au was not opened. The statement on changing the cycle is a **search extract**, retrieved 2026-12-24, from [Voluntarily changing your GST reporting](https://www.ato.gov.au/businesses-and-organisations/preparing-lodging-and-paying/business-activity-statements-bas/changing-to-monthly-gst-reporting/voluntarily-changing-your-gst-reporting) or a related ATO page in the same results; the extract did not say which. The GST Act (Division 27) was not read.
