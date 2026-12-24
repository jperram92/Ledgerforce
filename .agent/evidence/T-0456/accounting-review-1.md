> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0456 accounting review (a49b0d5f, base dbf56a3d, 2026-12-24)

Reviewer: Claude, the same provider as the builder. This does not replace the cross-provider review.

## Verdict: PASS WITH MAJORS

- The fix is right, and so are the labels, as long as the company does not change its GST basis.
- M1 (change of GST basis) is serious but older than this diff. It must be a release condition of its own.
- M1 also means DL-1751 is too broad. Narrow it in this card, before merge (M2).

## Majors

### M1. After a change of GST basis, BAS amounts are reported twice, or never, without a warning
T-0499 reproduces, and it is wider than one refund. All cases below: basis changed from 1 November, monthly BAS.

| Change | Case | October | November and later | Effect |
|---|---|---|---|---|
| accruals to cash | GP-044a credit, note held, refunded 12 Nov | 1A -1,000 | 1A -1,000 again | decrease claimed twice, GST underpaid 1,000 |
| accruals to cash | the same under `ato_adjustment` | 1B 1,000 | 1A -1,000 again | same |
| accruals to cash | **ordinary invoice of 1,100**, paid 10 Nov | 1A 100 | 1A 100 again | GST paid twice |
| cash to accruals | **ordinary invoice of 1,100**, unpaid at the change | 0 | 0 in November; an accruals BAS counts only entries dated in its period | GST never reported |
| accruals to cash | GP-044a **without** a note, refunded 12 Nov | left out | 1A -1,000 claimed, no note warning | rule R6 is bypassed |
| accruals to cash | GP-044a without a note, note then recorded, refund not yet paid | left out | listed as carried in, 1,000, but the labels move by 0 | screen and figures disagree; the 1,000 appears in the refund month |

- The only sign is a figure in "Difference not explained by the moved decreases". No warning code appears in any of these.
- Every company that changes basis with unpaid invoices is affected, not only those with single-supply contracts. I expect supplier bills to behave the same, because the cash query treats them alike; I did not run that.
- **Cause.** The cash query counts a document when its cash moves and never asks whether an accruals BAS already reported it. The accruals query counts entries by date only. `entryLabels` measures a carried decrease on the basis of the BAS that receives it, not the basis of the period it came from.
- **Law.** I recall that Division 159 of the GST Act covers a change of accounting basis: amounts already attributed are not attributed again, and amounts not yet attributed on the cash basis are attributed at the change. I could not read it (legislation.gov.au is unreachable here), so research must confirm it. That the same GST may not be reported twice or left out does not depend on that detail.
- **Smallest safe step for release.** Warn on, or refuse, the preparation and recording of any BAS after a change of basis while such items exist, and say so when the setting is saved. The full transition can follow.

### M2. DL-1751 goes too far
It says the notice is not needed for "every decrease LedgerForce can post". That holds only without a change of basis: four of the six rows above are such decreases. Add a decision entry that keeps the notice for a company whose basis has changed, until M1 is solved.

## Minor

- **m1. Cash basis reconciliation.** An ordinary unpaid invoice gives an "unexplained" difference: a cash final invoice of 580.00 GST shows -580.00 in October and +580.00 in November, although the labels are right. SS-PLAT-541 has no cash invoice, so it does not show this. A real error is easy to miss among such differences. Add a sentence on the cash basis, or a row "GST on invoices not yet paid".
- **m2. Supplier side.** A GST-ADJ credit of 40.00 on GST paid is rightly at 1A, but shows as 40.00 unexplained, and an opposite error of 40.00 would cancel it. No product path posts this today; a manual journal can. Deduct it in the same way.
- **m3. SS-PLAT-540** checks only the entries its own fixture posts. It does not fail when a new command posts an open item, unless that command is added to the test. The fixture also has no cash final invoice. Correct the wording in DL-1749 and T-0499.
- **m4. The final-invoice reduction** under `ato_adjustment` is right (check 4). Add it as a test.

## Your checks

**1. The fix: right.** My own figures, `ato_adjustment`, November, added one after another:

| Added | 1A | 1B on GST collected | GST collected after moves | Unexplained |
|---|---|---|---|---|
| Carried final-invoice reduction 120 | 0 | 120 | -120 | 0 |
| Increase 50 | 50 | 120 | -70 | 0 |
| Bad debt 125 | 50 | 245 | -195 | 0 |
| Recovery 125 | 175 | 245 | -70 | 0 |
| Supplier side, 40 at 1A | 215 | 245 | -70 | 40 (m2) |
| Supplier side, 30 at 1B | 215 | 245 | -70 | 40 |
| Error: uncoded debit 17 on GST collected | 215 | 245 | -87 | 57, so 17 is shown |
| Error: GST-ADJ debit 9 with nothing behind it | 215 | 254 | -96 | 57, so 9 is **not** shown |

- Held and left out: also zero, in both settings. A switch between `net` and `ato_adjustment` with a carry over it: zero in both directions. Several periods: the builder's own test, which passes.
- **Can a real error be hidden?** One kind: a GST-ADJ debit on GST collected that should not exist. It is at 1B and in the account, so the two agree. That is right for this reconciliation, which compares the ledger with the BAS and cannot judge whether an adjustment is justified. Before the fix it would have shown, but among false differences.
- `adjustment1B` comes from its own query and is not compared with 1B as reported. If the BAS query stopped putting these at 1B, the reconciliation would still say zero. The label tests cover that today.

**2. Labels: right** on both settings while the basis stays the same, including a cash refund carried into an accruals BAS.

**3. RQ-0262 and DL-1749: sound.**
- By share, in the period of payment: an ATO search extract I found today says the same, that on the cash basis an adjustment that leads to a payment is generally made in the period of the payment.
- $75 on the whole decrease: an inference, stated as such, and the cautious choice.
- "One refund, one period" is true for a company that has always been on the cash basis. It is not true after a change from accruals (M1), and the record should say so in its conclusion, not only in Finding 5.

**4. DL-1751: agree for a company that has not changed basis; otherwise no (M2).** The final-invoice reduction under `ato_adjustment`: I ran it. Price 10,000 to 8,800, GST 120: October leaves 120 out of 1B with G1 unchanged, November carries 120 at 1B, difference zero.

**5. T-0499: serious, and a release condition.** It is confirmed (M1), so the builder's test should fail as expected. Widen AC-1 to ordinary invoices and bills, both directions of change, and the two cases without a note. AC-2 (split settlements) is not a release condition, because nothing posts one. Better to split the card in two.

**6. T-0456 as a release condition: complete** once DL-1751 is narrowed, M1 is on the release list, and `verify.sh` and the cross-provider review are done. m1 is worth doing in this card, but need not hold it.

## What I ran
- 11 probe tests, sources and output in `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/` (`probe-1.db.test.ts.txt`, `probe-2.db.test.ts.txt`, `probe.log`, `probe2.log`).
- Targeted database tests: 6 files, 56 passed (`tests.log`).
- Recovery and supplier-side lines were posted as manual journals, not through a product command.
- Not run: Playwright, `verify.sh`, the web page, supplier bills over a change of basis, the November payment of the cash-to-accruals invoice.
- The GST Act was not read. www.ato.gov.au was not opened; the statement in check 3 is a **search extract**, retrieved 2026-12-24, whose result list includes [When to make adjustments](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/in-detail/managing-gst-in-your-business/reporting-paying-and-activity-statements/making-adjustments-on-your-activity-statements/when-to-make-adjustments). The extract did not say which page it came from.
