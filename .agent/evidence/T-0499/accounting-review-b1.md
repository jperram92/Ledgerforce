> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0499 step B1 accounting review: safeguard after a change of GST basis

Reviewed: 448aa240 (commits 56c441ce, 33f57c0c, 448aa240). Author: Claude; reviewer: Claude (same
provider, so NOT the cross-provider gate). 2026-12-25.

## Verdict: FAIL (1 blocker with four cases, 7 majors, 6 minors)

The plain cases work in both directions: invoice, part payment, credit note, refund, bill, GP-044a. The
idea of listing and blocking is right. But some BASs are wrong with an empty list, and in some cases the list
gives the wrong instruction.

Probe sources, in `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/`: `p499.db.test.ts.txt` (copy to
`packages/modules/tax/src/`) and `p499ar.db.test.ts.txt` (copy to `packages/modules/ar/src/`). All amounts use GP-001: $1,375.00, GST $125.00.

## Blocker
**B1. BASs that are wrong while the list is empty, so nothing warns and nothing blocks.**
1. **Change dated back over a recorded BAS** (probe f). Accruals; invoice 5 Aug; July to September recorded, August
   with 1A 125. Then save "cash from 1 August"; it is accepted. Invoice paid 10 Oct. October shows 1A = 125 again,
   list EMPTY, and October was recorded without the statement. Editing the only settings row (f2) has the same result.
   Cause: only documents dated before the change are listed, and nothing compares with BASs already recorded.
2. **Recovery of a debt written off after the change** (probe c, accruals to cash). Invoice Sep (1A 125 reported), written
   off 30 Oct, recovered 5 Dec. December counts 125 again, list EMPTY. Total 250, against 125.
3. **Receipt reversed after the change on an invoice already paid** (probe d, accruals to cash). Invoice and receipt Sep,
   receipt reversed 12 Oct, paid again 10 Dec. List EMPTY in October, November and December. Now 125 + 125 + 125 = 375;
   with T-0510 the total is right, but October still shows -125 and December +125, unlisted.
4. **Old credit note used on a new invoice** (probe h, accruals to cash). Credit note Sep (-20 reported), set against an October invoice, the
   rest paid in November. November's 1A is 105, list EMPTY; the total is 85, against 105.
- Fix: list every document dated before the change that has any allocation, reversal, write-off or recovery after it,
  also when it was closed at the change, and follow the credit into the new invoice. For a back-dated change, refuse it over a
  recorded BAS, or treat every document in a recorded BAS as reported on that BAS's basis.

## Majors
**M1. A decrease left out for lack of an adjustment note is said to have been reported.** (p499ar) GP-044a
cancellation in September, no note, so September left out -1,000. Note 20 Oct; change to cash 1 Oct; refund 25 Nov. The list
says "reported again" and the page "GST was reported in full on the accruals basis". It was not. November's -1,000 is its
first report; a preparer who follows the list loses $1,000. October also carries it with 1A 0.00 and an unexplained difference of 1,000.00.

**M2. Two changes: the effect can be the opposite.** (probe a) Accruals, cash from August, accruals from October. A July
invoice was reported in July. October and November list it as "not reported". Adding it reports it twice. Only the
latest change is read; the basis on the document's own date, and what was reported since, must decide. The reverse (cash,
accruals, cash) is "reported again", which is true only if the preparer added it in the accruals stage.

**M3. Cash to accruals points at the wrong period.** ATO guidance, by search extract, says that in the FIRST tax period after the
change you account for sales and purchases not previously accounted for, including the balance of part-paid sales. The page
shows "GST settled here, not reported" 0.00 in October and 75.00 in November, and says the rest is reported in no period.
A preparer following the column adjusts November. Show the full amount open at the change in the first BAS, and after that only
"already adjusted in the BAS for October?".

**M4. The statement is asked for when it would be untrue, and repeats.** It is required on every BAS while a document is open, even
when nothing was settled (October, accruals to cash) or it was adjusted earlier. The only choice is "I adjusted the figures". That
teaches a false tick or invites a second adjustment. Offer: adjusted in this BAS; nothing to adjust in this BAS; already adjusted in an earlier BAS (which one).

**M5. The tick alone is not enough evidence, even for a first release.** The audit row holds only `true`: not the documents,
amounts or adjustment. The statement also tells us that the snapshot stored at recording (LedgerForce's unadjusted figures) is NOT what
was lodged, yet it is stored as the record. Minimum: save the list shown, the choice from M4 and the adjustment to 1A and 1B; refuse if the list
changed since it was shown; and require the figures as lodged through T-0464 once it is fixed.

**M6. Credits and write-offs after the change on a listed document are not explained.** (probes g, c) Accruals to cash: invoice Sep, credit note 5 Oct
(-20) set against it, 1,155 paid in November. The list says 105 is counted again. Removing 105 leaves 125 reported against 105 due:
the -20 is never reported and never mentioned. For a write-off in October the list shows 0.00, while the bad debt
relief is also missing. Cash to accruals: the write-off claims 1B 125 for GST never reported. List these entries, with their own GST.

**M7. Open single-supply contracts are left out of both warnings.** After the change LedgerForce refuses receipts on such a contract
(run: "contract BC-9 is on the accrual basis; the basis in force ... is cash"), and by the code the final invoice, variation, cancellation and receipt
reversal too (BASIS_CHANGED). The settings notice does not list the contract. `basisFlags` knows it, but neither the BAS API nor the page shows it.
An owner can change basis and only then find that a customer's payment cannot be recorded.

## Minors
1. `BASIS_CHANGE_NOT_ADJUSTED` has no entry in the web messages, so a stale page gives a generic refusal.
2. The API records `basis_change_adjusted: true` even when nothing crosses.
3. The settings screen accepts a change that does not start a BAS period. The ATO extract says a change starts on the first day of a tax
   period; a middle-of-quarter change then makes the quarter unpreparable (BASIS_CHANGED_IN_PERIOD). Warn, as `credit_note_bas` already does.
4. The settings notice appears only if documents are open today. For a future date, say that later documents count too.
5. Cash to accruals, supplier bills: add that the credit needs a tax invoice held.
6. No test covers foreign-currency documents, opening balances, or two changes.

## The seven checks
1. **List complete and right?** Yes for the plain cases, open amounts and part payments. No for B1, M1, M2, M6, M7. Deposits (GP-020 type) have
   no open item and count on their date on either basis, so they do not cross; that is from the code. No product path posts supplier credits.
   Foreign currency: the code uses base amounts; not run.
2. **Wrong with an empty list?** Yes: B1. A change inside a period is refused at preparation. Settlement several periods later
   is listed while the document stays open.
3. **Block.** I found no way round it for a new record: `recordLodgedBas` and the API both go through `recordBasLodgement`, and the
   check runs under the recording lock. A replay needs no tick, correctly. T-0464 statements act on a recorded BAS and are not asked; that is
   acceptable once M5 links them. A BAS recorded before the change is saved is never checked (B1.1). Evidence: M5.
4. **Words.** Clear on the problem, and both screens name a registered tax or BAS agent. Not actionable: M3, M4, and the false statement in M1.
5. **T-0510.** The open amounts are already signed and do not depend on it. The "settled in this period" column uses the cash query and does, so
   merge T-0510 first. It does not cure B1.3.
6. **Enough for release?** Not yet. With B1 and M1 to M7 fixed, a listing and blocking safeguard is enough, with T-0509 after the release.
   Until then the safe alternative is to refuse a change of GST basis once a BAS or a GST document exists. Release notes should say:
   - LedgerForce does not adjust the BAS when the GST basis changes;
   - ask a registered tax or BAS agent before changing, and change only from the first day of a BAS period;
   - what is listed, what is not, and that the lodged figures must be entered;
   - contracts must be invoiced or closed before the change.
7. **RQ-0264 questions.** The right ones, but incomplete, and the cash to accruals question is partly answered by the ATO extract below (Q3 says it could
   not be read; search extracts were not tried). Add:
   - bad debts and recoveries on a debt that crosses the change;
   - credit notes after the change on earlier sales, and earlier credits set against later invoices;
   - reversed or bounced payments after the change;
   - decreases whose adjustment note comes after the change;
   - a change back, and a wrong setting found after BASs were lodged;
   - contracts and deposits crossing the change;
   - purchases: whether the tax invoice must be held in the first period;
   - which BAS labels, including G1, G10 and G11, take the catch-up.
   For accruals to cash I found no ATO text on invoices already reported. That "not again" is the inference that one supply is taxed once.

## Run
- Probes: 9 tax tests and 1 single-supply test, completed; findings are their printed results. Probe d repeated with T-0510's `bas.ts` (5728c7bb, marked unverified by its author).
- Existing targeted tests: 17 files, 140 passed (they do not cover the findings).

## Not verified
- GST Act Division 159 and section 29-50, and the ATO page itself: extracts only. Totals called "due" rest on one supply being taxed once.
- Playwright, full verify.sh, foreign currency, and the combined merge with T-0464.

Sources (search extracts, not read directly, December 2026):
- [ATO, Choosing an accounting method for GST](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/accounting-for-gst-in-your-business/choosing-an-accounting-method-for-gst)
- [ATO, Identify your accounting basis](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/identify-your-accounting-basis)
