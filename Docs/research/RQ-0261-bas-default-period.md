---
id: RQ-0261
title: Which period should the BAS screen open on, by which "today", and how is a frequency change handled?
status: answered
opened: 2026-12-24
resolved: 2026-12-24
opened_by: claude
linked_tasks: [T-0481]
linked_adrs: [ADR-0071, ADR-0140]
superseded_by:
---

# RQ-0261: The BAS screen's default period

## Question

T-0481 (release condition, DL-1676). The BAS screen opens on the previous calendar month whatever
the company's BAS frequency. A quarterly or annual company therefore easily prepares and records a
month.

- **Q1.** What is "the last full BAS period" for each frequency?
- **Q2.** Which "today" decides it: the browser's, the server's UTC date, or a stored time zone?
- **Q3.** What happens when the frequency changed recently, when none is set, and in the first days
  of a new period?
- **Q4.** Where should it be worked out, given that a BAS preparer may not hold the tax-settings
  read permission?

## Findings

1. **Frequencies and their periods (Q1).**
   - `app.tax_settings` (migration 0067, ADR-0071, RQ-0206 item 7) stores `bas_frequency`
     (monthly, quarterly or annual), effective-dated from the 1st of a month. The row with the
     latest `effective_from` on or before a day is in force.
   - The GST Act sets quarterly tax periods by default, ending 31 March, 30 June, 30 September and
     31 December (Division 27). Monthly periods are by election or turnover, and are calendar
     months. Annual GST is for voluntary registrants under the thresholds in `tax-settings.ts` (the
     header cites them) and runs with the income year, 1 July to 30 June for most entities.
   - So the natural periods are a calendar month, a calendar quarter, or 1 July to 30 June.
   - A substituted accounting period (a year not ending 30 June) is not modelled in
     `tax_settings`. The preparer then enters dates.
2. **Today (Q2).**
   - LedgerForce already has a tenant-wide report time zone: `sod_settings.report_timezone`,
     default Australia/Sydney, read through `app.sod_report_timezone()` (migration 0021).
   - Lodgement recording (`bas-lodgement.ts`, T-0457) takes today as
     `now() AT TIME ZONE app.sod_report_timezone()`.
   - The browser's date depends on where the preparer sits, and the server's UTC date is up to
     11 hours behind Sydney. At 15:00 UTC on 30 September it is 1 October in Sydney, and the
     September quarter has ended.
   - No per-company time zone is stored. The tenant's report time zone is the stored BAS time zone.
3. **Changes, none set, first days (Q3).**
   - A change takes effect on the 1st of a month (ADR-0071). The preparation (`basisForPeriod`)
     accepts a change of frequency inside a period and refuses only a change of basis.
   - For the screen default, the rule chosen is this: walk back from yesterday to the first period
     that has ended, under the setting in force on that period's last day. The period is cut at a
     setting change, giving a transitional period from the change to the natural end, or from the
     natural start to the day before the change.
   - Examples:
     - Monthly until September, then quarterly: on 5 November the default is September. After
       31 December it is October to December.
     - Quarterly until October, then monthly from 1 November: on 20 November the default is
       October, the stub of the quarter.
   - With no setting in force, there is no frequency. The screen opens on the last calendar month,
     says so, and the preparation answers NO_TAX_SETTINGS as before.
   - On the first day of a new period, the period that just ended is complete and is chosen.
     Before that day, the one before it is chosen.
   - The ATO's guidance on the timing of a reporting-cycle change could not be fetched in this
     session:
     - the ATO site returned 403;
     - legislation.gov.au is not reachable from the session network.
   - This is acceptable because the rule follows whatever dates are stored, and is only a screen
     default. The preparer can always enter other dates, and the preparation still checks the basis.
     If ATO practice requires a change only from a quarter's start, the stored settings will say so
     and the default follows them.
4. **Where (Q4).**
   - The card notes that the page cannot read the frequency without the tax-settings read
     permission.
   - A small read-only route, `GET /tax/bas/default-period` with `tax.read` (the preparation's
     permission), returns `{from, to, frequency, today, time_zone}`. The page asks it only when the
     address has no from or to, so explicit dates win.
   - If the route fails, the page falls back to the old last-month default by the browser's day.

## Conclusion

The rule is implemented in `packages/modules/tax/src/bas-default-period.ts`, served by
`BasController.defaultPeriod` and used by `BasPreparationPage`. The decisions are recorded in
DL-1744 (rule and today) and DL-1745 (route and permission). Tests:

- SS-PLAT-535: unit, db and api-db tests;
- SS-PLAT-536: web unit test and Playwright at 1440 and 390.

## Sources

- `packages/db/migrations/0067_tax_ar_wizard_settings.sql` and ADR-0071: effective-dated tax settings.
- `packages/db/migrations/0021_auth_sod.sql`: `report_timezone`, `app.sod_report_timezone()`.
- `packages/modules/tax/src/bas-lodgement.ts`: today in the report time zone.
- RQ-0206 item 7.
- A New Tax System (Goods and Services Tax) Act 1999, Division 27 (tax periods), cited from prior
  project research. It was not re-fetched in this session; the host is unreachable.

## Addendum 1 (2026-12-24, accounting review 1, DL-1759)

The review found three gaps in Finding 3:

- a first period that has not ended (P1);
- a settings row with the same values cutting a period (P2);
- a silent fallback when the route fails (P3).

All three are corrected. See DL-1759 and the review copy in `.agent/evidence/T-0481/accounting-review-1.md`.

The reviewer's search extract from the ATO page "Voluntarily changing your GST reporting" says
two things. A voluntary change to monthly reporting takes effect from the start of the next
quarter. A change made early in a quarter can generally start straight away. It was retrieved by
search on 2026-12-24 and the page itself was not opened. So a period cut inside a quarter is
probably not one the ATO issues, and the screen now asks the user to check the ATO's dates.

