# T-0465 accounting review 1: changes to a BAS period after it was recorded as lodged

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

Reviewed: feat/T-0465-lodged-period-changes at 725382e7. Date: 2026-12-29 UTC. Reviewer: Claude, the
builder's own provider, so this does not satisfy the cross-provider gate.
Assumptions: Australian company, GST registered, monthly BAS, AUD. August is the lodged period, September the next.

## Verdict: FAIL (2 blockers, 6 majors)

Finding a change is sound: by what the record included, on both bases, for sales and purchases. The plain path
(one change, answered once, never touched again) counts once. The failures are in what happens after an answer,
and where T-0464's entered figures meet the new list. In B1 and B2 GST is counted wrongly and no page warns.

## Findings

| # | Severity | Finding |
|---|---|---|
| B1 | BLOCKER | A change that was already dealt with and is then reversed in the lodged period is treated as cancelled: its GST stays reported, silently |
| B2 | BLOCKER | The T-0464 label check and the new list do not know each other: one change can be corrected twice, silently |
| M1 | MAJOR | No answer for "the BAS as lodged already included it" |
| M2 | MAJOR | "Included in a later BAS" accepts dates that are no BAS period: the change disappears |
| M3 | MAJOR | "Revised" is accepted when the revision does not contain the change |
| M4 | MAJOR | The page cannot say that the later BAS, as lodged, left the change out |
| M5 | MAJOR | The page still says GST is under- or over-paid, and to ask the agent, after every change is dealt with |
| M6 | MAJOR | The "Labels" table of a lodged BAS shows today's figures without saying so |
| m1-m6 | MINOR | See below |

### B1. Reversal after the change was dealt with
Probe, all on GP-001 (GST 125.00) dated 10 Aug, posted after August was recorded, then reversed on 30 Aug:

| Earlier step | Result | Right result |
|---|---|---|
| Included in September, September recorded | September reported 125.00; August today 0.00; no warning anywhere; the reversal cannot be answered (`NOTHING_TO_ANSWER`) | The reversal (-125.00) is open and can go in October |
| Answered September, not yet recorded | September 1A still 125.00, no warning, reversal cannot be answered | September 1A 0.00 |
| August revised | Later BASs silent; only the August label check warns | The reversal is open |

The same happens on the cash basis with a receipt's allocation (probed). GST is over-paid for a sale; for a bill the
same rule leaves a credit claimed that no longer exists (same code path, not run).
Cause: `cancels` sums the group without asking whether a member was already reported.
Smallest fix: a change and its reversal cancel only when no member of the group is included in a record or has an
answer. Otherwise each member counts by itself, so the reversal needs its own answer. This fixes all three rows.
A reversal dated in the next period was already right (probed: September nets to 0.00).

### B2. The label check and the list count the same change
`STATEMENT_LABELS_DIFFER` compares the entered labels with today's figures, which now contain later changes.

1. *Entered labels, then a change.* August entered as 1A 0.00; the 125.00 sale is posted later. The August page
   shows two warnings for the same 125.00, each with its own remedy: a "label correction" in a later BAS, or an answer.
   After the change is included in September and recorded, the label warning stays and still says "report $125.00
   more GST on a later BAS". I did so: September's record took the label correction as well, and then every warning
   went away, on August, September and October. GST 125.00 is now corrected twice (250.00).
2. *Included in September, then August revised to today's figures.* Both BASs carry 125.00. Count shows 1, no warning.
   The same when September is only named, not yet recorded.

Smallest fix, one rule for both: the figures the entered labels are compared with leave out the period's changes
since the record, except those answered `revised` (or M1's answer). Then case 1 has one warning, by the list; and in
case 2 the revised labels are 125.00 too high and the page says so.

### M1. The BAS as lodged already included the change
The user lodges August with the sale in it, records the lodgement before posting the sale, posts it, and enters
August's labels as lodged (1A 125.00). LedgerForce still says "GST is under-paid by $125.00 on this BAS as lodged",
which is false, and warns on every later BAS. The only answers are to include it later (paid twice) or to record a
revision that never happened; naming the entered statement is refused (`REVISION_REQUIRED`).
Smallest fix: allow `revised` to name an `entered` statement recorded after the change, worded "The BAS as lodged
already included it".

### M2. Dates that are no BAS period
The answer took 5 to 20 September. September did not include the change, and after September was recorded October was
silent too: the 125.00 is in no BAS and count stays 1. The page asks for two free dates, so a slip is easy.
Smallest fix: accept only a period the BAS settings give, and offer it as a list; and treat the answer as "left out"
once a recorded BAS overlaps the named dates without being that period.

### M3. "Revised" without the change
August revised with 1A 0.00 and 1B 0.00; answering the change as `revised` is accepted, count 1, later BASs silent.
Only August's own label check warns, and not at all when 1A and 1B are left empty (from the code, not run).
Smallest fix: refuse `revised` unless the statement has 1A and 1B; keep the change open while the label check
differs by a dollar or more.

### M4. The later BAS left it out, but the page cannot say so
The API takes `included_changes: []`; the form never sends it, and the change is then final. If September was really
lodged without the 125.00, the user can enter the right labels, but the change stays "Included in September" and
cannot be answered again. The warning text also tells the reader to "take it out of the other records", which no
screen can do. This misses condition (b)'s aim and the rule to record what was really lodged.
Smallest fix: list the included changes in the statement form, ticked, and send the ticked ones.

### M5. The heading figure ignores the answers
`gst_change` adds every change, dealt with or not. After August is revised, or the change is included in September,
the page still says "GST under-paid on this BAS as lodged: 125.00. Ask your registered tax or BAS agent ...". With
some changes answered, this figure and the warning's figure (open ones only) differ on one page.
Smallest fix: show the sentence for open changes only, and nothing when none is open. Keep the full sum in the
reconciliation, worded as today's figures less the record.

### M6. Today's figures under the heading "Labels"
Seen in the SS-PLAT-568 screenshot (1440): September was lodged with 1A 0.00, and the page's main "Labels" table
shows G1 11,000.00 and 1A 1,000.00. The lodged 0.00 stands only in the small record table higher up; the words "the
figures here are today's" come only at the end of the reconciliation. DL-1798 and A12 say the lodged page shows what
was lodged, never today's figures, and AC-0 asks for the stored labels.
Smallest fix: on a lodged BAS head the table "Labels today", with a second column "As lodged" from the record.

### Minor
- m1. Part payments: each allocation is rounded alone. Three receipts for GST 125.00 give 125.01 later; three
  payments for 250.00 give 249.99. A cent per payment; harmless in whole dollars. Say so in A12.
- m2. "(a credit error)" is too firm for a late bill. A credit belongs to the period in which the tax invoice is held
  (s 29-10(3)), so a bill whose invoice arrived in September was never an error in August. Say "may be a credit error".
- m3. A cash change is named "an allocation" or "Payment applied", with no document. `documentEntryId` is there; show
  its number, or two rows look the same.
- m4. The warning and the section on the lodged page give the same next step twice. Keep it in the section.
- m5. Amounts: see point 6.
- m6. ADR-0140 A12 and DL-1798 to DL-1800 do not state the reversal case (B1) or how the list and T-0464's label
  check share a change (B2). Add both rules when fixed.

## The six points

**1. Once only: no** (B1, B2, M1 to M4). Right in my probes: a late bill on accruals (1B 250.00 moves to September
once, October nil); late sales receipts and supplier payments on cash; a change reversed in the next period; a late
receipt on a cash final invoice with a price decrease over $75 (GST 500.00 listed once).

**2. Answers and words.** The two routes, a later BAS within limits or a revision, match the search extracts I read:
debit errors have a time limit (18 months, turnover under $20 million) and a value limit on the net sum; credit errors
have no value limit but the 4-year limit. The product states no figure and sends the reader to the agent, which claims
no more than the sources. "A later BAS may claim it back" is fair. m2 is the one overstatement. Missing: M1's answer.

**3. Omitted `included_changes` keeps the record's: yes.** Probed through two entered statements and a revision. An
empty list drops it, a later statement does not bring it back, and the change opens again.

**4. Overlap: yes, a reader can count or act twice.** The worst pair is not the one you named but the list with
`STATEMENT_LABELS_DIFFER` (B2). "Changes since ..." with LODGED_PERIOD_CHANGED repeats the same amount and step (m4)
and shows different totals once some are answered (M5).

**5. The adapted tests: fair.** `bas-r6-labels` gains two asserted fields at nil, which is stricter. In
`bas-history.model.prop` the contract and receipt move to the decrease's month, because the old set-up posted into a
lodged July by accident; the property's checks are unchanged. But no property now covers changes to a lodged period.
B1 and B2 are what one would have found: random postings, reversals, answers, statements and revisions, with the sum
of 1A less 1B over all effective BASs equal to the ledger's when nothing is open.

**6. Amounts.** "$1000.00" in the warning beside "1,000.00" in the section. Not an accounting error, but the reader
compares these two. Smallest fix: thousands separators in the warning's `dollars()`. The missing "$" matches the
page's other tables and can stay. A negative "GST -$250.00" in the warning is shown as "(250.00)" in the table.

## Your conditions (a) to (c)
(a) met for the later BAS: the effect is read from the ledger; B2 is the same check on the earlier BAS. (b) met in
the API, not on the page (M4). (c) met: version 0 and statements are both read and not counted twice.

## Run and limits
- 17 probe tests, all completed (copies zz-t465.db.test.ts, zz-t465b.db.test.ts and zz-t465c.db.test.ts in
  /tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/).
- Targeted tests: lodged changes (module and API), history model, r6 labels, statements: 8 files, 69 passed.
- One screenshot opened (SS-PLAT-568, 1440). No Playwright run, no verify.sh, no RLS or migration review. The
  time-based fallback for older records was read, not run. Whether G labels should move is T-0475's question.
- ATO pages and the Act were not opened. Search extracts used for point 2:
  [Correcting GST errors determination, F2023L01284](https://www.legislation.gov.au/F2023L01284),
  [ATO, Types of GST errors](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/correcting-gst-errors/types-of-gst-errors?page=3),
  [ATO, Completing your BAS to correct GST errors](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/correcting-gst-errors/completing-your-bas-to-correct-gst-errors);
  s 29-10 from an earlier extract:
  [GST Act s 29-10](https://www.austlii.edu.au/cgi-bin/viewdoc/au/legis/cth/consol_act/antsasta1999402/s29.10.html).
