---
id: RQ-0267
title: Is there a time limit on claiming a decreasing adjustment that waits for its adjustment note, and how should BAS preparation list decreases of earlier periods still waiting for a note?
status: answered
opened: 2026-12-25
resolved: 2026-12-25
opened_by: claude
linked_tasks: [T-0460, T-0428]
linked_adrs: [ADR-0140]
superseded_by:
---

# RQ-0267: Time limit on a decrease waiting for its note; listing the waiting decreases

## Question

T-0460 (T-0427 accounting review m2, DL-1625) asks for two things.

- **Q1 (AC-1).** Does any time limit apply to attributing a decreasing adjustment once its
  adjustment note is held? Example: the note for a decrease of October 2026 is issued only in 2031.
  One ATO extract says the four-year credit rule in GST Act s 93-5 does not apply to adjustments.
- **Q2 (AC-2).** Which decreases of earlier periods count as "still waiting for a note" in a later
  BAS preparation? How is each one named, and with which period?
- **Q3 (AC-3).** If a time limit applies, how close to it should the warning start?

## Why it matters

R6 (ADR-0140 A1, RQ-0253) takes a decrease with GST over $75 out of its own BAS when the note is
not held at lodgement. The decrease then waits for the first BAS lodged while the note is held.
Until T-0460, a later BAS preparation listed such a decrease only after the note was held (as
`carriedIn`). While the note is still missing, the decrease shows nowhere after its own period, so
it can be forgotten. A forgotten decrease overpays GST. If a time limit applies, waiting too long
could lose the claim for good.

## Access to primary text (2026-12-25)

- A direct fetch (WebFetch) of the ATO's MT 2024/1 compendium page (`ato.gov.au/law/view/print?
  DocID=CMR/MT2024EC1/...`) returned **HTTP 403** from the ATO CDN, as in RQ-0253.
- A commentary site (simmonslivingstone.com.au) does not resolve from this session; it is outside
  the allowed network.
- legislation.gov.au and AustLII are outside the allowed network (T-0428).

The ATO text below therefore comes from search-engine extracts, each labelled by how it was read.
No attempt was made to get past the CDN's refusal.

## Sources consulted

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | ATO, *MT 2024/1EC* — compendium to MT 2024/1 *Miscellaneous taxes: the 4-year entitlement period for input tax credits and fuel tax credits* | 2026-12-25, search extract (direct fetch 403) | primary (ATO compendium to a public ruling) | "The 4-year entitlement period applies only to input tax credits and fuel tax credits. It does not apply to increasing or decreasing adjustments or any other kinds of indirect tax entitlements or liabilities." It also notes that the ruling "does not address adjustments" (paragraph 7). |
| S2 | ATO, *Act early: protect your GST and fuel tax credit entitlements* (business bulletin) | 2026-12-25, search extract | primary (ATO guidance) | The four-year limit applies to GST credits. The ATO says it has no discretion to extend it, and it applies more strictly than the period of review. |
| S3 | Simmons Livingstone & Associates, *ATO finalises time limits for GST and fuel tax credit claims* (about 2025); R Melbourne Accountants, rulings round-up | 2026-12-25, search extract | secondary (practitioner commentary) | Both repeat S1: the standard four-year limit on credits "does not apply to adjustments made under the increasing or decreasing adjustment rules". |
| S4 | ATO, *MT 2010/1* (restrictions on GST refunds) and *MT 2009/1* (s 105-55 notifications) | 2026-12-25, search extract | primary (rulings, older) | A refund can arise when an assessed net amount is amended to include a decreasing adjustment. Schedule 1 TAA s 105-55 set a four-year limit on GST refunds, but only for tax periods starting before 1 July 2012. For later periods, MT 2009/1 records its repeal. |
| S5 | RQ-0253 S1–S3 (ATO *Adjustment notes*; GSTR 2000/29 para 30; GSTR 2000/37) | read in RQ-0253 (extracts) | primary | A decrease with GST over $75 is attributable to "the first activity statement you lodge after receiving the adjustment note". The decrease belongs to a *current* tax period, so no earlier assessment is amended. |
| S6 | RQ-0262 Findings 1–2 | read in RQ-0262 | repository research | On the cash basis, the only R6 decrease is the GP-044d refund, attributed in the period paid. Applying the held-note rule to it is the conservative reading. Under `ato_adjustment`, an R6 decrease is reported at 1B with G1 unchanged (GP-058). |
| S7 | Repository: `single-supply-bas.ts` (`decreaseTreatment`, `lodgedBasWarningsOf`), T-0488 naming (DL-1747, DL-1755), `bas-coverage.ts` (`uncoveredPieceOf`) | 2026-12-25, source | source | How a decrease is left out, carried, named (contract reference and date; the adjustment note number for same-day twins) and given a period when no lodgement record covers its day. |

## Findings

1. **No time limit is confirmed for a decreasing adjustment attributed when its note is held
   (Q1).**
   - S1 says the ATO's four-year entitlement period (s 93-5) covers input tax credits and fuel tax
     credits only, not decreasing adjustments. S3 says the same.
   - S5: the decrease belongs to the period in which the note is first held at lodgement. It is
     claimed in a current BAS, not by amending an old one, so the period of review for the old
     period (S2) is not engaged.
   - S4's four-year refund limit (s 105-55) applied only to tax periods starting before 1 July
     2012.
   - **Unverified:**
     - whether any other provision limits how late the note can be issued or the decrease claimed,
       for example a limit in s 29-80, in Div 93, or in the general period of review when the
       claim produces a refund;
     - whether MT 2024/1 paragraph 7 says more.

     None of this has been read in primary text: the ATO pages give 403, and legislation.gov.au and
     AustLII are blocked. Both questions are added to T-0428 and to the registered-agent row of
     `Docs/process/release-conditions.md`.
2. **AC-3 is not built (Q3).** No source supports a time limit, so the product shows none. Showing
   an unverified limit would push the preparer to act on a rule that may not exist. That would be
   as wrong as hiding one that does. If T-0428 or the registered agent finds a limit, a new card
   adds the warning. Decision DL-1792.
3. **What counts as waiting (Q2; source S7, inference from S5).** A decrease is waiting in the
   preparation of period P when all of these hold:
   - it is one of the four R6 sources (`adjustable`), with GST over $75.00, and its entry is dated
     before P starts;
   - its note is **not held for P** under the same R8 test as the carry-in:
     - for an unlodged P, issued by the as-at date;
     - for a lodged P, issued by the lodgement day and recorded before P's lodgement was recorded;
   - **no snapshot claims it** (claimed in period or carried in);
   - and either:
     - it lies in an earlier **recorded** lodged period that did not claim it (not held at that
       lodgement); or
     - it lies in an earlier period with **no lodgement record**.

   Consequences:
   - A decrease whose note is held is never waiting. It is carried in, or another lodged BAS took
     it.
   - For an unlodged P, issuing the note moves a **recorded** period's decrease from the waiting
     list to `carriedIn`. A decrease of a period with **no lodgement record** leaves the list when
     its note is held, but nothing carries it in until that period's lodgement is recorded
     (Addendum 1, DL-1817).
   - For a lodged P, the list stays as it was at lodgement: a note recorded later does not change
     it. The note's number and issue date are shown, so the preparer sees that it now exists.
   - A decrease of P itself is not waiting: it is in `missingAdjustmentNotes`.
   - A decrease in a period with no lodgement record is also named by EARLIER_PERIOD_NOT_LODGED.
     The list does not repeat that warning's text: its period cell says only that no lodgement
     record covers the day.
   - The period of a recorded decrease is that lodgement's period and day. For an unrecorded one,
     it is the piece of uncovered days around the entry date (`uncoveredPieceOf`, as the warning
     uses).
4. **Naming and wording (S7, S6).** Rows are named as T-0488 names a decrease: by contract
   reference, decrease type and entry date. Each row says where the decrease will be claimed once
   held:
   - "G1 and 1A" for the `net` setting;
   - "1B (G1 unchanged)" for an entry coded GST-ADJ under `ato_adjustment`, read from the entry's
     own tax lines.

   On the cash basis, the list carries one notice: holding the refund back until the note is held
   is the conservative reading (RQ-0262), not a confirmed rule, and the preparer should confirm it
   with a registered agent. Under `ato_adjustment`, the 1B wording says the decrease is an
   adjustment of GST on sales. It does not say that the credit time limit does not apply, because
   that is unverified (Finding 1). Decision DL-1791.

   The row's next step differs by kind (Addendum 1, DL-1817). For a recorded period it says that
   LedgerForce carries the decrease in once the note is held. For a period with no lodgement record
   it says, in the T-0488 warning's words: get the note; if the BAS for that period was lodged,
   record the lodgement; until then nothing carries it forward.

## Conclusion / decision

- AC-2: `prepareSingleSupplyBas` returns `waitingForNotes` (Finding 3) with `waitingForNotesTotal`
  and, on the cash basis, a notice. `GET /tax/bas/single-supply` returns them as `waiting_for_notes`,
  `waiting_for_notes_total` and `waiting_notice`. The BAS screen lists them after this period's
  decreases without a note. Decision DL-1791.
- AC-1: answered as far as the reachable sources go (Finding 1). The open points go to T-0428 and
  to the registered-agent row.
- AC-3: not built. No sourced time limit exists, and none appears in the product. Decision DL-1792.

## Confidence

- Finding 1 (no four-year credit limit on adjustments): **medium**. One ATO compendium extract (S1),
  repeated by two practitioners (S3), and consistent with S5. Not read in full.
- Finding 1 (no other limit): **low**, unverified. It goes to T-0428 and the registered agent.
- Findings 3 and 4: **high** for the rule's consistency with R6 and R8 in the code (S7); the
  cash-basis notice inherits RQ-0262's medium confidence.

## Addendum 1 (2026-12-27, T-0460 accounting review 1; DL-1817)

No new source. The accounting review (`.agent/evidence/T-0460/accounting-review-1.md`) found one
untrue sentence (M1), which is a limit of Findings 3 and 4.

- **The limit (M1).** A decrease of a period with no lodgement record is not carried into a later
  BAS when its note is held. The carry-in needs the decrease's own period to be recorded as lodged
  without it (ADR-0140 A4, A6). Once its note is held, the decrease leaves the waiting list, and
  only EARLIER_PERIOD_NOT_LODGED still names it. The list therefore never promises the carry for
  such a row. It says: get the note; if the BAS for that period was lodged, record the lodgement;
  until then nothing carries it forward. That is the warning's wording.
- **Followed literally, each kind is claimed once.** Tested in
  `packages/modules/ar/src/bas-waiting-notes-review.db.test.ts`:
  - a recorded period: carried in once held;
  - an unrecorded period: not carried while the period stays unrecorded; once the period is
    recorded, the next BAS carries it in. Exactly one claim each.
- **Both stay.** The warning asks to record the BAS; the list asks to get the note (review check
  4). Both are kept.
- **Minors.**
  - m1: a lodged BAS heads its list "when this BAS was lodged". It shows on the row a record that
    now claims the decrease, if another BAS's record was stored after the lodgement.
  - m2: the sentence above the labels points to both the warnings and the list.
  - m3: each row names the customer.
  - m4: a note dated later names its own day; no internal numbers are shown to users.
  - m5: a final invoice below the price is tested.

