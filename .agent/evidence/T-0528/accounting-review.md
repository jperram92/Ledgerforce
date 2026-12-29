# T-0528 accounting review 1

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

Reviewed: origin/feat/T-0528-bas-books-start at d6ec84aa. Date: 2026-12-28 UTC. Reviewer: Claude, the
same provider as the builder, so this does not satisfy the cross-provider gate.
Assumptions: Australian company, GST registered, quarterly BAS, AUD only.

## Verdict: FAIL (3 majors, no blocker)

The rule finds the right days. The failures are in what the text tells the reader to do (M1, M2) and in
one false statement about the kept record (M3). All three are small text or logic fixes.

## Findings

| # | Severity | Finding |
|---|---|---|
| M1 | MAJOR | With an opening balance, "or enter those sales and purchases first" makes the books count them twice |
| M2 | MAJOR | "Lodge this BAS from your old system" leaves out LedgerForce's own sales when the books start inside the period |
| M3 | MAJOR | "This warning was kept with the BAS" is shown under a warning that was not the one kept |
| R1 | Separate release condition | Cash basis: GST on invoices and bills open at the balance date reaches no BAS, and nobody is told (T-0124, T-0125) |
| m1 | MINOR | A reversed mistake still sets the first-entry date and shortens the warning |
| m2 | MINOR | DL-1849 amendment, card Q2 and the comment in logic.ts say an old invoice paid later "is not missing"; in effect it is |
| m3 | MINOR | The cash-basis heading still says "Sales and purchases missing from this BAS" |
| m4 | MINOR | On a BAS already recorded as lodged, the text still says "Lodge this BAS" |

### M1. Entering the old documents double counts (opening balance case)
The opening balance already holds the income, expenses, debtors, creditors and bank effect of every day up
to the balance date. Probe: opening balance at 30 Nov with bank 5,000.00 and income 5,000.00; a December sale
of 1,100.00 including GST; then the reader follows the text and enters an old 15 Oct sale of 1,100.00 including
GST (both as cash-sale journals with tax codes).

- Posting is accepted. Bank becomes 7,200.00 and income 7,000.00. The right figures are 6,100.00 and 6,000.00,
  because the October sale is already inside the opening balance.
- The warning stays and still says sales from 1 Oct to 30 Nov "are not in this BAS", although the October sale
  now is (G1 2,200.00, 1A 200.00).

The cash words ("enter those payments with their invoices and bills first") have the same fault.
Fix: offer "enter" only when there is no opening balance (`first_entry`). There it is correct.

### M2. Neither system holds the whole period
When the balance date falls inside the period, the old system holds the first part and LedgerForce the rest.
Following "Lodge this BAS from your old system" understates the BAS by everything entered in LedgerForce since
the start. The BAS covers the whole tax period, so both parts belong in one lodgement. DL-1849's sister text in
`basNotStarted` already handles its mirror case ("Include any sale or purchase ... entered in LedgerForce").

Proposed text for M1 and M2 together, opening balance:
- Part of the period missing (`missing_to` before the period's end): "Your books in LedgerForce start on
  1 Dec 2026, so sales and purchases from 1 Oct 2026 to 30 Nov 2026 are not in this BAS. Lodge one BAS for the
  whole period: add the figures for those days from your old system to the figures here."
- Whole period missing: "... are not in this BAS. Lodge this BAS from your old system."

First entry, no opening balance: "... If you had any, enter them with their tax codes before you lodge, or add
their figures from your old system."
Cash basis: the same, with "payments received and made" and "enter them with their invoices and bills".

`booksStartText` needs the period's end to choose between the first two.

### M3. The kept warning is not the one shown
Probe: Jul-Sep BAS recorded with an opening balance at 31 Aug (kept: 1 Jul to 31 Aug). The opening balance was
then reversed and replaced by one at 31 Jul. The page shows "from 1 July 2026 to 31 July 2026" and under it
"This warning was kept with the BAS when it was recorded as lodged." That is untrue: the kept one says 31 Aug.
The stored row is right; only `booksStartNotes` is wrong.
Fix: use that line only when kind and all three dates are equal; otherwise show both, the kept one as "When this
BAS was recorded: ...". Add a test with differing dates.

### m1. Reversed mistake
Probe: first real entry 20 Nov (missing 1 Oct to 19 Nov). A mistaken entry dated 5 Oct, then reversed on
5 Oct, leaves "missing 1 Oct to 4 Oct". The original has status `reversed`, but its reversal is `posted` and
sets the date. Fix: leave out all reversals of entries that are themselves excluded, not only those of opening
balances. A live back-dated entry also shortens the warning; that follows from my rule and is acceptable, as the
text gives the first entry's date.

## The four checks

**1. The rule: correct.** Run by me: opening balance inside the period, on its last day, after it (period wholly
before the start), before it (no warning), reversed (falls back to the first entry, ignoring the opening balance
and its reversal), replaced (new date used); first entry reversed (m1) and back-dated; no entries (silent).
Settings that start later: read only (`basNotStarted` answers before a BAS is prepared), not run.

**2. Q2, cash basis.**
- Keeping the warning is right, and so is "payments received and made".
- A cash-basis business does need the invoices and bills behind the payments: the tax code sits on the document
  line, and the cash BAS counts it in proportion to the payments matched to it. A bare payment carries no GST.
- Invoices open at the balance date and paid later are a separate gap, R1:

*What happens.* GST on them belongs to the period of payment (s 29-5 and s 29-10, cash basis), so to a
LedgerForce BAS; the old system, on the cash basis, never reported it. Probe: opening invoice 1,100.00 including
GST 100.00, received in full 20 Dec. Cash BAS for December: G1 0.00, 1A 0.00 (should be 1,100.00 and 100.00).
Matching the receipt to the opening invoice is refused by the app (`INVALID_RECEIPT`); matched directly in the
ledger, the BAS is still nil. No books-start warning appears, because December is after the start. On accruals
nothing is missing: the old system reported the invoice when issued.

*Size.* All GST in the debtors and creditors at the balance date: 1/11 of the taxable amounts. Debtors of
110,000.00 mean 1A short by 10,000.00, over the first one or two BAS periods. GP-037's own example is 1A
175.00 and 1B 60.00. The purchase side only delays or loses credits; the sales side underpays GST. It
affects every cash-basis company that brings over open items, not an edge case.

*State of the repository.* Known in RQ-0109 finding 4 and GP-037, with cards T-0124 and T-0125, both `todo`.
Neither is in release-conditions.md, and I found no text in the opening-balance screen's source that tells the
owner.

*Smallest honest first-release answer.* Make T-0125 a release condition, met by either:
  a. the build (T-0124 then T-0125); or
  b. a notice, on the cash basis only, on every BAS while opening items exist: "Invoices and bills brought over
     from your old system carry no GST in LedgerForce. If any were paid in this period, add their GST to this BAS
     yourself.", with the list of items, their amount and stored GST (`opening_balance_item.gst_amount`).
Option b is honest but must list all opening items, since the app cannot match payments to them yet. The list
T-0540 will show these receipts as unmatched; its text must not tell the reader to match them until T-0124 exists.

I do not count R1 against T-0528, but m2 must be corrected here because it records the gap as absent.

**3. Can the reader act?** The days and the reason are clear. The next step is wrong with an opening balance (M1,
M2) and right without one. When only sales or only purchases are missing, "sales and purchases" is acceptable:
the app cannot know which, and the step is the same.

**4. AC-3.** Kept in the recording transaction, stored values correct, recording still allowed. Books changed so
that no warning remains: the kept one is shown, correct. Books changed to another date: M3. Old record with none
but a warning now: only the present warning, no claim about the record, so no wrong comfort.

## RQ-0275
Not needed for Q2's words; RQ-0109 finding 4 already carries the law. It is needed for T-0125 before building:
part-taxable and capital items (G10/G11), part payments, credit balances, a later change of basis, and a golden
Tax/BAS expectation. Use RQ-0275 for that.

## To pass
Fix M1, M2 and M3 with tests; correct m2; add T-0125 (with T-0124 or option b) to the release conditions.
m1, m3 and m4 are advised.

## Run
- My probes, 6 tests in 2 files, all ran to completion; copies in
  /tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/ (zz-t528.db.test.ts, zz-t528b.db.test.ts).
- Targeted tests: books-start, bas-books-start, web reports, opening-balances: 5 files, 48 tests passed.

## Limits
- GST Act text not opened first-hand; sections rely on the repository's RQ-0109 and earlier search extracts:
  [s 29-5](https://classic.austlii.edu.au/au/legis/cth/consol_act/antsasta1999402/s29.5.html),
  [s 29-10](https://www.austlii.edu.au/cgi-bin/viewdoc/au/legis/cth/consol_act/antsasta1999402/s29.10.html).
- The supplier side of R1 was read, not run. Evidence screenshots not opened. No Playwright run, no verify.sh.

---

# Re-review 2 (2026-12-29 UTC), adfc5b85

> The disclosure at the top applies: an AI accounting review by the builder's own provider, not a registered
> practitioner and not the cross-provider gate.

Scope: commit adfc5b85 (fixes, DL-1859), and the summary of merge 0216a3cb (migration 0125 became 0126).

## Verdict: PASS (no blocker, no major; two minors, optional)

| Earlier finding | Result | How checked |
|---|---|---|
| M1 | Fixed | Opening balance at 30 Nov: neither basis says "enter" any more |
| M2 | Fixed | Part of the period: "Lodge one BAS for the whole period: add the figures ..."; ended on the balance date: "Lodge this BAS from your old system." |
| M3 | Fixed | Same dates: "kept" line. Opening balance reversed: only the kept warning. Replaced at 31 Jul: both, the kept one named, with 31 Aug |
| R1 | Tracked | T-0124 and T-0125 are rows in release-conditions.md |
| m1 | Fixed | Mistake of 5 Oct reversed on 5 Oct, 10 Dec or 5 Jan: the first entry is 20 Nov each time |
| m2 | Fixed | DL-1849 correction and the logic.ts comment read |
| m3 | Fixed | Cash heading: "Payments missing from this BAS" |
| m4 | Fixed | A recorded BAS is not told to lodge; it is sent to a registered agent |

**Reversal in a later period.** With the reversal on 5 Jan the Oct-Dec BAS still contains the mistake (G1 2,200.00)
and Jan-Mar takes it out. That is the ledger's normal treatment. The warning covers 1 Oct to 19 Nov, the safe side.
If the reversed mistake is the only entry, no warning is given, as for empty books.

**Text without an opening balance: correct.** "If you had any" suits a new business with nothing to enter. Entering
the documents counts nothing twice, as there is no opening balance, and the warning clears once an entry is dated
on the period's first day (probed). Adding figures instead is the right alternative, and "or" stops both being done.
On the cash basis "with their invoices and bills" is right, as the tax codes sit on them.

**Record of what was lodged.** M2's step means the lodged figures differ from LedgerForce's. The page already covers
that: the form says to record the BAS even if it differs, then use "Record what was lodged" (read, not run).

## Minors (optional)
- n1. Someone who still means to bring over opening balances can follow "enter them" and then be refused
  (`PRIOR_ENTRIES`, probed). The refusal is clear and nothing is misstated. A sentence would prevent it: "If you will
  bring over opening balances, do that first."
- n2. When the kept warning differs from the present one, "This BAS is recorded as lodged. If the BAS you lodged
  left out those days ..." appears twice. Give the kept one its fact only.

## Run and limits
- 6 probes (zz-t528r2.db.test.ts, in my agent folder), all completed as described; targeted tests: 5 files, 62 passed.
- Not run: Playwright, verify.sh. New screenshots not opened. The rest of the merge was not reviewed.
