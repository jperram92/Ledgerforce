---
id: RQ-0269
title: In what form does a BAS report its labels (whole dollars, negative figures), and does a GST error corrected on a later BAS move the G labels as well as 1A or 1B?
status: answered
opened: 2026-12-27
resolved: 2026-12-27
opened_by: claude
linked_tasks: [T-0475, T-0428]
linked_adrs: [ADR-0140]
superseded_by:
---

# RQ-0269: lodged-form BAS labels and G labels on error corrections

## Question

T-0457 accounting review 1 raised two findings: M2 (the lodged figures are stored in the wrong
form) and m2 (G labels on error corrections). DL-1666 put them in T-0475.

- **Q1. Whole dollars.** A BAS snapshot stores `reportedRaw`: signed, in cents, before
  presentation. How does the ATO want each label reported?
  - In whole dollars, rounded, or truncated?
  - Per label, or only for the GST payable or refundable?
- **Q2. Negative figures.** Which labels can a BAS show as negative?
- **Q3. G labels on an error correction.** A carried decrease that LedgerForce describes as
  correcting a credit error (ADR-0140 A5) moves G1 (or G10/G11) as well as 1A (or 1B).
  - Should the G labels move?
  - Or is a GST error corrected at 1A or 1B only?
- **Q4. The cents left out.** How do comparable systems handle the cents that whole dollars leave
  out, between the GST accounts and the amount paid to or refunded by the ATO?

## Access to sources (2026-12-27)

- www.ato.gov.au is on the network list but refuses automated requests. Nothing was fetched from
  it, and no way around that was tried.
- The ATO text below comes from search-engine extracts restricted to ato.gov.au. Each one is
  labelled "search extract".
- Practitioner sites (blackwattletax.com.au, atobas.com.au) do not resolve from this session.
  Only their search extracts were read.
- legislation.gov.au is not reachable either (T-0428). Nothing here is a reading of the GST Act
  or of the Taxation Administration Act.

## Sources consulted

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | ATO, *Complete your BAS* (`ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/complete-your-bas`), with *Step 1 sales* and the BAS instructions PDFs (CAS27844BASW, CAS27847BASZ, CAS27842BASU) | 2026-12-27, search extract | primary (ATO guidance) | Report **whole dollars**: "leave cents out and don't round up to the next dollar" (one page says "round down to whole dollars (don't show cents)"). **Do not report negative figures** or use symbols such as + − ÷ $. Leave a label blank if it does not apply, or enter 0 where a figure is asked for. Enter 0 at G1 if there were no sales. |
| S2 | ATO, *BAS and GST tips*; ATO Community moderator answer (`community.ato.gov.au/s/question/a0JRF000000w653`) | 2026-12-27, search extract | primary (ATO guidance) / ATO staff | The same rule repeated for lodging: "enter whole dollars, leave out the cents and don't round up". |
| S3 | ATO, *Completing your BAS to correct GST errors* and *How to correct GST errors* (`.../correcting-gst-errors/completing-your-bas-to-correct-gst-errors`) | 2026-12-27, search extract | primary (ATO guidance) | "To correct a GST error, you include the correction amount at either labels 1A or 1B": 1A if the net result is too little GST paid, 1B if too much. Worked example: "Theo Pty Ltd adds $8,000 at box 1A". Keep a record of the period of the error and of the BAS that corrected it. **The extracts do not say whether G1, G10 or G11 move with the correction.** |
| S4 | ATO, *Making adjustments on your activity statements* / *How to make adjustments* | 2026-12-27, search extract | primary (ATO guidance) | An adjustment (a change after a correct report) goes at 1A (increasing) or 1B (decreasing). On the calculation worksheet the overall increasing adjustment is shown at G7 and the decreasing at G18 (times 11). A discount is a decreasing adjustment, not a negative sale. An adjustment is not an error: an error is an amount wrong when lodged. |
| S5 | Practitioner guides: blackwattletax.com.au *How to fix a BAS mistake*; atobas.com.au *Correcting GST mistakes*; eleganceaccounting.com.au *GST errors* | 2026-12-27, search extract only (sites unreachable) | secondary (practitioner) | The correction goes at 1A or 1B, "with the correction also reflected at boxes G1, G2, G3, G10 or G11 as appropriate". Errors in labels other than GST need a revision of the original BAS. |
| S6 | MYOB help (*Recording ATO payments and credits*; GST rounding guide) | 2026-12-27, search extract | secondary (vendor) | "The BAS requires that whole dollars be reported, so some manual rounding of cents might be required": an *Adjustments and Rounding* account, which can be the GST clearing category. |
| S7 | QuickBooks Online AU help and community answers by Intuit staff (*GST rounding 2 cents*; *BAS is rounded but ATO has paid refund including cents*; *BAS Roundoff Gain/Loss*) | 2026-12-27, search extract | secondary (vendor) | After lodging, QuickBooks moves the GST liability to an ATO clearing account by journal. The cents left out are settled through a *BAS Roundoff Gain/Loss* account (an expense, so it reaches profit and loss) or a balance-sheet account, chosen by the user. |
| S8 | Xero product-ideas forum and community answers (GST rounding threads); Lightyear help *Why is there sometimes a rounding row in Xero* | 2026-12-27, search extract | secondary (vendor forum) | Xero computes GST per line to the cent. The whole-dollar BAS amount differs from the GST accounts by the cents. Users pay the whole-dollar amount and put the difference on a second line to a rounding account. |
| S9 | `packages/modules/tax/src/bas-presentation.ts` (`presentBas`, T-0218, Approved GP-029/GP-044); ADR-0140 A5; T-0464 migration 0121 (`label_form` raw/presented) | repository | source | How LedgerForce already makes the labels non-negative (G7/G18 and 1A↔1B moves). Statements entered in T-0464 hold labels as presented, at most cents. |

## Findings

1. **Each label is reported in whole dollars, cents dropped (Q1).** S1 and S2 agree: leave the
   cents out and do not round up.
   - Applies to every label LedgerForce reports: G1 to G20, 1A, 1B, W1, W2.
   - S1 states it as a rule for the whole form, not for some labels.
   - The lodged form of a label is therefore `floor(presented amount)`, label by label. This is
     well defined because a presented amount is never negative.
   - The GST payable or refundable then follows from the whole-dollar 1A and 1B.
   - Confidence: **high**. Several ATO pages agree.
2. **No label is reported negative (Q2).** S1: no negative figures, no symbols.
   - S4: a decrease is an adjustment at G18 or G7 and 1B or 1A, not a negative label.
   - This is what `presentBas` already does (S9).
   - Labels with no adjustment line (G2, G3, G4, G13, G14, W1, W2) cannot be presented when
     negative; `presentBas` refuses them.
   - Confidence: **high**.
3. **The lodged form loses at most 99 cents per label (Q1, Q4).** The difference from the prepared
   figures is part of the lodged BAS, not an error.
   - Comparable systems (S6 to S8) keep the GST accounts in cents.
   - They settle the cents when the payment or refund is recorded: a rounding line to a rounding
     account, which the user chooses (expense or balance sheet).
   - None of them changes the BAS for it.
   - LedgerForce posts nothing for BAS payments today (bank and AP own payments). A rounding
     posting would need an Approved golden posting, so it is out of scope here.
   - What remains is to **explain** the cents: in the GST reconciliation, and in the amount owed
     to or refunded by the ATO, beside the cents the GST accounts hold.
4. **G labels on an error correction (Q3): not settled. The ATO extracts are silent; practitioners
   say the G labels move.**
   - S3 says where the GST correction goes: 1A or 1B. Its extracts neither tell nor forbid
     correcting G1, G10 or G11.
   - S5, practitioner extracts only, says the correction is "also reflected" at the G labels "as
     appropriate".
   - S4 shows that the worksheet ties 1A and 1B to the G labels for adjustments (G7, G18). Nothing
     found shows that link for corrections.
   - The reviewer's reading (m2) comes from S3: GST at 1A or 1B, G labels unchanged. It is a
     plausible reading of the same page, but it is no more supported than S5.
   - **Unverified.** The full text of *Completing your BAS to correct GST errors* and of the
     Correcting GST Errors Determination 2023 must be read. Added to T-0428 and to the list for
     the registered agent.
   - Most carried decreases are **adjustments** (the note held later, S4), not errors. The question
     touches only the cases ADR-0140 A5 describes as correcting a credit error.
5. **Records already stored (Q1, background).**
   - Snapshots recorded before T-0475 hold the raw signed figures in cents (migration 0116).
   - T-0464 statements hold presented figures in cents (S9).
   - Both can be turned into the lodged form without new facts:
     - from raw: `presentBas`, then floor each label;
     - from presented: floor each label.
   - Neither can tell whether the BAS as lodged used other whole-dollar figures (a preparer who
     rounded up, say). T-0464's entered statement is the way to record that.

## Conclusion

- **Lodged form.** Each label as presented (non-negative, G7 and G18 included), then the cents
  dropped. The prepared figures (cents, raw and presented) are kept: carry-forward and the GST
  reconciliation need them.
- **G labels on corrections.** Keep the current behaviour (the G labels move with the carried
  decrease) until the primary text is read.
  - Reasons: the only explicit source (S5) supports it; S3 does not contradict it; changing the
    behaviour on an unverified reading would change lodged figures twice.
  - The page says so on the BAS that carries a credit-error correction, so the preparer can check
    it.
  - Unverified: T-0428 and the registered-agent list.
- **Cents.** Explain them; post nothing. Rounding postings, if ever wanted, need an Approved golden
  posting and a card of their own.
- Decisions: DL-1813 (lodged form) and DL-1814 (G labels on corrections, unverified). The storage
  plan goes to the coordinator before any code (T-0475 card).

## Confidence

- Q1, Q2: **high** (several ATO extracts agree; the presentation rule already exists).
- Q4: **medium** (vendor help and forum extracts; no official Xero page found).
- Q3: **low**. ATO extracts are silent; practitioner extracts only. Unverified, for T-0428 and the
  registered agent.
