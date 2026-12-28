# T-0516 the first company: accounting review 1

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

- Reviewed: `origin/feat/T-0516-first-company` at `8a5d22cf`, merge base `fffc55f1`. Date: 2026-12-27.
- Author: Claude. Reviewer: a separate Claude agent, so this is **not** the cross-provider review.
- Scope: accounting, GST, periods, wording. Security is reviewed separately.

## Verdict: FAIL (2 majors, 7 minors, no blocker)

The seeded chart, roles, tax codes, profiles and number series are right. Every posting kind works on a
company made only by `createFirstCompany`. What fails is the question about the first BAS period: it can
lead to an understated BAS (M1), and it can offer a period the company cannot post into (M2).

## Findings

| No. | Severity | Finding |
|---|---|---|
| M1 | MAJOR | The first BAS period is not tied to the day the books start in LedgerForce, and the next period cannot be chosen |
| M2 | MAJOR | A first BAS period can start before the only financial year created |
| m1 | minor | Accrual and cash explanations are incomplete |
| m2 | minor | "and not after that" is not enforced until T-0499 is merged |
| m3 | minor | "Earlier periods are the ones you lodged elsewhere" is not always true |
| m4 | minor | Only one financial year; the refusals do not say how to add another |
| m5 | minor | Five seeded accounts name tax codes that do not exist |
| m6 | minor | The credit-note series accepts the invoice prefix |
| m7 | minor | The end-to-end test proves no GST and no account balance |

### M1. First BAS period and the day the books start

The screen preselects the period in progress and says "LedgerForce prepares your BAS from this period on."
It does not say that everything from that period's first day must be in LedgerForce. Opening balances carry
no tax codes, by design, so sales made in the old system earlier in that period never reach the BAS.

Reproduced. Company created 27 December 2026, accrual, quarterly, preselected October to December:

| Step | Result |
|---|---|
| Opening balances for a start on 1 December: 4,000.00 sales, 400.00 GST collected | accepted |
| Sale on 5 December, 1,000.00 plus 100.00 GST | posted |
| BAS October to December | **1A = 100.00**, no warning. The business owes 500.00 (assuming the old system's 4,000.00 was all sold in October and November) |
| Choose January to March 2027 instead | refused, `INVALID_FIRST_BAS_PERIOD` |
| T-0503's oldest unrecorded period, on 28 January and 28 April 2027 | names October to December both times |

So a business that sets up in late December to start on 1 January has no right choice. T-0503's link then
keeps pointing at a quarter LedgerForce cannot prepare. The choice is also hard to undo: an earlier period
can be added later, but one chosen too early cannot be moved forward.

Smallest fix:
1. Also offer the next period. RQ-0270 Finding 5 refuses it, and the wizard's step 3 check and the BAS
   screen would then need to accept settings that start later than today.
2. Say it on the screen: "Choose the first period that will be complete in LedgerForce: every sale, purchase,
   receipt and payment from its first day. Lodge earlier periods from your old system."
3. Warn on the BAS when the opening balance date falls inside the period. This may be its own card if 1 and 2
   are done here, but it should then be a release condition.

### M2. First BAS period before the financial year

`firstBasPeriodChoices` offers any period that *ends* in the current financial year. Only that one year is
created.

| Company | First period offered | Result |
|---|---|---|
| Year starts 1 February, created 10 February 2027, quarterly | January to March 2027 (the only choice) | sale on 15 January refused `NO_PERIOD`; the BAS prepares without a warning |
| Year starts 1 January, created 10 March 2027, annual | July 2026 to June 2027 (the only choice) | sale on 15 August 2026 refused `NO_PERIOD` |

It affects annual BAS with any start month other than July, and quarterly BAS when the year does not start on
a quarter. July years are not affected. After the previous year was added, the January sale posted.

Smallest fix: when the first BAS period starts before the financial year, create the previous year too, in the
same transaction. Test it with a February and a January start.

### Minors

- **m1.** On accruals, GST belongs to the period of the invoice *or the first payment, whichever comes first*
  ([ATO, Identify your accounting basis](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/identify-your-accounting-basis),
  search extract, page not opened). Neither text mentions purchases. Suggested: "Accrual: a sale counts when you
  invoice it or are first paid, whichever comes first. A purchase counts when you are billed or first pay."
  and "Cash: a sale counts when you are paid. A purchase counts when you pay."
- **m2.** On this branch the basis can still be changed after a BAS is recorded: the API answered 200, both from the first date and from a later
  one. In a trial merge with T-0499 (`f729df91`) both are refused and the note is true. Merge T-0499 first
  or together with this.
- **m3.** A newly registered business lodged nothing elsewhere, and another may still owe an earlier BAS.
  Suggested: "LedgerForce does not prepare or list earlier periods. Lodge any that are still due outside
  LedgerForce." The text in M1 can replace this note.
- **m4.** For a start on 1 July, the usual opening balance date is 30 June. That is refused: "no fiscal period of
  this company covers the balance date 2026-06-30". The day after the year ends, every posting is refused with a
  message that shows the company's internal id. Both are right refusals, and Company settings can add the year,
  but neither message says so. Nothing warns before the year runs out. Add "Add the financial year in Company
  settings", and consider creating the next year as well.
- **m5.** Accounts 4900 and 6110 name `INP`; 6400, 6410 and 6600 name `N-T`. The catalogue has `INPUT-TAXED` and
  `BAS-EXCLUDED`. Nothing reads this column today, but from now on it is stored for real companies. Correct the
  template before the first release.
- **m6.** `INV-` was accepted for credit notes, so an invoice and its credit note could both be INV-000001. The
  rule is older than this task. A small follow-up card is enough.
- **m7.** See check 6.

## The seven checks

1. **Postings: yes, with setup steps.** I replaced the test fixture's company with one made by
   `createFirstCompany`, removed the shared fixtures' own series, and ran the existing suites on it.
   - Every Approved golden posting replays exactly. This covers payroll, depreciation, accruals and
     prior-period adjustments.
   - These also passed: invoice, receipt, credit note, refund, bill, payment batch, Stripe charge, fee, payout and
     failed payout, write-off, prepayment, single-supply contract, GST adjustment, manual journal, reversal, bank
     transaction, opening balance and the year-end reports.
   - All 25 roles are bound (17 core, 8 extended).
   - There is no year-end closing entry. The balance sheet works out retained earnings from earlier years.
   - "Right after creation" still needs a customer or supplier, which comes from Salesforce (T-0518, T-0519,
     T-0522). A Stripe payout also needs the Stripe settings, and is refused as `NOT_CONFIGURED` until then.
2. **Number series: complete.** 33 series: 27 for entries and 6 for documents, covering every `nextNumber` call.
   All 33 prefixes differ. A rolled-back posting left no gap: the next number was 000001.
3. **Financial year.** Created on 1 July and on 30 June: right year, right period, posts that day. The day comes
   from the report time zone (Sydney by default), so a Perth owner is already in the new year for the last two or
   three hours of 30 June. That is harmless once m4 is dealt with. Start months 1, 2, 4, 7 and 10 were tried: see M2.
4. **Before the first BAS period.**
   - A sale dated 15 September posts, and does not enter the October to December BAS. Right.
   - Preparing July to September is refused `NO_TAX_SETTINGS`. Plain, though the message shows an internal id.
   - A credit note dated before it is shown as `net` (code read, not run). Right.
   - Opening balances post without tax codes. Right in themselves, but see M1.
   - T-0503's function never names a period before the first one. It names the right period only if that first
     period is complete in LedgerForce (M1).
5. **Wording.** See M1, m1, m2 and m3. Frequency is clear. "Not registered" is refused plainly on the screen and
   by the API, and nothing is written.
6. **End-to-end test.** It proves the path: setup, sign-in, company, bank, journal, statement, record. It does not
   prove the figures. A nil BAS would also pass if GST were never read, and debits equal credits in any
   posted ledger. The smallest stronger check, which I ran through the same API and which gave these figures:
   - last month, a sale of 1,000.00 plus 100.00 GST, and a purchase of 200.00 plus 20.00 GST;
   - this month, a sale of 500.00 plus 50.00 GST, which must stay out;
   - expect G1 1,100.00, 1A 100.00, G11 220.00, 1B 20.00, and the same labels in the recorded snapshot;
   - expect account balances 1010 1,870.00, 1820 20.00, 2310 100.00, 3000 1,000.00, 4110 1,000.00, 6110 10.00 and
     6310 200.00.

   One gap: `GET /setup/tax` returns no tax code ids, though journal lines need one. My probe read the id
   from the database. Add the id to that answer, which any user of that API needs too.
7. **Decisions.**

| Decision | Accept? |
|---|---|
| DL-1819 | Yes |
| DL-1820 | Not yet: the first-period rule needs M1 and M2. The rest is fine |
| DL-1821 | No accounting objection; security decides |
| DL-1822 | Yes, once amended with the check above |

ADR-0150 follows DL-1820. RQ-0270 Finding 5, and the conclusion of Finding 4 that no reader gives a wrong answer,
need a correction.

## Run

- Branch as it is: 80 targeted tests passed in 17 files (setup, companies API, entry series, numbering, company
  limit, web setup, worker setup, end-to-end).
- Suites on the product-made company: 97, 425 and 51 passed. Files that first stopped because they insert a series
  the company already has were run again with that insert made tolerant. What still did not pass: two assertions
  that expect the fixture's own `MJ-` prefix, and `invoice.lifecycle`, which inserts the posting profiles again.
  The other AR suites cover invoice posting. No failure came from the product.
- My probes: 6 of 6 and 1 of 1 ran.
- Trial merge with T-0499: 12 of 12 passed, after renumbering its migration (0121 is now taken) and joining
  `packages/db/src/testing/index.ts`. With T-0503, `git merge-tree` shows a conflict only in the decision log.
- Probes, logs and the fixture patch: `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/`
  (`zz-t516.db.test.ts`, `zz-e2e.db.test.ts`, `zz-m.db.test.ts`, `t516-*`). The worktree is removed and nothing
  was committed.

## Not verified

- The GST Act and ATO pages were not opened; the one source above is a search extract.
- The full `verify.sh` was not run, and I did not look at the screens in a browser myself.
- Creation at the time zone boundary was checked by reading and one SQL conversion, not by moving the clock.
- Posting kinds were run through module functions. I did not check that each has a screen or an API route; for
  example, I found no API route for write-off, prepayment or reversing an entry.
