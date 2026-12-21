---
id: RQ-0253
title: How is a decreasing adjustment whose adjustment note is not held excluded from a BAS and carried forward to the BAS in which the note is held?
status: answered
opened: 2026-12-21
resolved: 2026-12-21
opened_by: claude
linked_tasks: [T-0427]
linked_adrs: [ADR-0140]
superseded_by:
---

# RQ-0253: Excluding an unheld decreasing adjustment and carrying it forward

## Question

T-0427 applies ADR-0140 R6 (amendment A1) to the labels that `prepareSingleSupplyBas` prepares.
R6 says that a decrease with GST over $75 belongs to the BAS of its own period only if the
supplier holds the adjustment note when it lodges that BAS. Otherwise the decrease belongs to the
first BAS lodged while the note is held. This record answers:

- **Q1.** Which later BAS gets the decrease: the BAS of the period in which the note was issued, or
  the first BAS *lodged* after the note is held? What if a note is issued after a period ends but
  before that period's BAS is lodged?
- **Q2.** How is the decrease reported in the later BAS? Does it keep the labels it would have had
  in its own period (G1 and 1A reduced under the default `net` setting; 1B under `ato_adjustment`,
  GP-029/GP-058), or does it go somewhere else, such as G18 on the worksheet?
- **Q3.** Does the $75 threshold apply to the GST of each decrease or to the period's total?
- **Q4.** Must the ledger move (a pending-note clearing account), or is this only a question of
  which BAS reports the decrease?
- **Q5.** How do comparable systems handle it, and how should a preparer reconcile the GST control
  account to 1A once decreases are moved?

## Why it matters

Today the prepared labels include an unheld decrease, and only the ADJUSTMENT_NOTES_NOT_HELD
warning (DL-1528, DL-1545) tells the preparer to add it back. A preparer who lodges the figures as
prepared would claim a decrease that the law says cannot yet be claimed (GST underpaid). A
preparer who adds it back by hand and forgets to claim it later would overpay GST. Design §3.6
(BAS) and §4.6 (adjustment notes); ADR-0140 R5–R9.

## Access to primary text (2026-12-21)

The brief for this task said www.ato.gov.au was reachable. From this session, a direct fetch
(WebFetch) of the ATO adjustment-notes page, the ATO "print whole section" content API page and
the GSTR 2000/29 PDF each returned **HTTP 403** from the ATO CDN. A plain `curl` probe of the
adjustment-notes page, GSTR 2000/29 and GSTR 2013/2 also returned 403 (recorded in
`.agent/evidence/T-0427/primary-source-probe.txt`). No attempt was made to get past the CDN's
refusal. The ATO text below therefore comes from search-engine extracts of ato.gov.au pages
(the search was restricted to the ato.gov.au domain), plus the extracts already recorded in
RQ-0243, RQ-0245 and RQ-0247. Each source is labelled by how it was read. T-0428 still owns a
full reading of the statutory text.

## Sources consulted

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | ATO, *Adjustment notes* (`ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/adjustment-notes`) | 2026-12-21, search extract (direct fetch 403) | primary (ATO guidance) | "Generally, you need a valid adjustment note before you can make a decreasing adjustment, unless the adjustment is for GST of $75 or less." If you do not hold the note when you lodge, you report the adjustment "in the first activity statement you lodge after receiving the adjustment note". Same wording as RQ-0245 S6. |
| S2 | GSTR 2000/29 *Goods and services tax: attributing GST payable, input tax credits and adjustments and particular attribution rules made under section 29-25* (`ato.gov.au/law/view/document?DocID=GST/GSTR200029/NAT/ATO/00001`), around para 30 and its footnote | 2026-12-21, search extract (PDF fetch 403) | primary (public ruling) | For a decreasing adjustment from an adjustment event, "you can not account for the adjustment in your BAS until you hold an adjustment note". The adjustment is attributable to "the first tax period for which you have an adjustment note when you lodge your BAS". Footnote: there is no requirement to hold an adjustment note for a decreasing adjustment of $75 or less. Matches RQ-0245 S4 and RQ-0247 S1. |
| S3 | GSTR 2000/37 *Agency relationships and the application of the law* (`ato.gov.au/law/view/document?docid=GST/GSTR200037/NAT/ATO/00001`) | 2026-12-21, search extract | primary (public ruling) | Where an agent holds the note, the adjustment "is attributable to the first tax period for which the principal gives to the Commissioner a GST return at a time when the principal or the agent holds that adjustment note". The test is the time the return is given, not the period in which the note is dated. |
| S4 | PS LA 2004/11 *The Commissioner's discretion to treat a particular document as a tax invoice or adjustment note* | 2026-12-21, search extract | primary (practice statement) | Where the discretion is exercised, the normal rules apply and the adjustment goes to the tax period when that document was first held. |
| S5 | ATO, *How to make adjustments* (`…/making-adjustments-on-your-activity-statements/how-to-make-adjustments`) | 2026-12-21, search extract | primary (ATO guidance) | Calculation worksheet: show an overall decreasing adjustment at G18 (an overall increasing one at G7, never both); the adjustments worksheet has a sales-adjustment line that covers cancelled sales and discounts. Accounts method: report increasing adjustments at 1A and decreasing ones at 1B; G1 is still completed. The extract does not say whether an earlier period's sales decrease reduces G1/1A of the later period or is shown at G18/1B. |
| S6 | GSTR 2013/2 *Goods and services tax: tax invoices* and the Commissioner's explanatory statement (RQ-0245 S1/S2) | read in RQ-0245 (extracts) | primary (public ruling) | A supplier or a recipient must **hold** the note to attribute the decrease; the supplier must issue it within 28 days of a request. |
| S7 | Repository: `packages/modules/tax/src/bas.ts`, `bas-presentation.ts`, GP-029, GP-044, GP-045, GP-057, GP-058 | 2026-12-21, source code | source | The code-driven BAS query reports a taxable decrease as negative G1 and 1A (setting `net`) or, with `credit_note_bas = ato_adjustment`, at 1B with G1 unchanged (GP-058). `presentBas` turns a negative G1 into G18 and a negative 1A into 1B, so a period never shows a negative label. |
| S8 | Xero (Australia) *Activity statements* help, as known to the builder | as known, not re-read | secondary | Xero's activity statement includes documents dated in earlier filed periods as "adjustments" in the next statement, at the labels the document would have had (for example, a credit note dated in a filed period reduces G1 and 1A of the next statement). It has no held-at-lodgement test of its own. |
| S9 | MYOB Business *BAS / GST reports* help, as known to the builder | as known, not re-read | secondary | A document entered into a locked, lodged period needs the lock lifted; the GST report then includes it in the period of its date, and the user must claim the difference in the next BAS by hand. |
| S10 | Odoo (Community, `account` tax report, open source), as known to the builder | as known, not re-read | secondary | The tax report is by date; the "tax closing" entry fixes each return. A later-dated credit note goes in the return of its own date; there is no held-note rule. |

## Findings

1. **The later BAS is the first one *lodged* while the note is held (Q1).** S1, S2 and S3 all test
   holding "when you lodge" / "at a time when the principal ... holds" the note, and S1 names "the
   first activity statement you lodge after receiving the adjustment note". The period in which
   the note is dated does not decide it (S3 and S4: "first held"). Consequences:
   - A note issued **after a period ends but before its BAS is lodged** is held when that BAS is
     lodged, so the decrease stays in its own period. This is RQ-0245 Finding 3; S2 states the
     same test.
   - A note issued after the own period's BAS is lodged sends the decrease to the next BAS that is
     lodged while the note is held. That is normally the next period. If a later period's BAS is
     lodged before an intermediate one, the first lodged wins (S1 "first activity statement you
     lodge").
   - For a period whose BAS is **not lodged yet**, LedgerForce can only preview "if lodged now".
     The as-at test of DL-1526 already plays that role for exclusion. For carrying forward, an
     unlodged period shows a decrease as carried in when no lodged BAS has taken it yet. Two
     unlodged previews can both show it until one of them is lodged. The first one lodged keeps
     it, which is the rule (inference from S1).
2. **What the later BAS reports (Q2).** None of S1–S5 sets a different label for a decrease
   carried forward. S5 describes where *decreasing adjustments* go in general (G18/1B), and the
   code-driven query already puts the decrease where the company's setting says (S7). The
   consistent reading (inference) is that the decrease keeps the labels it would have had in its
   own period, now in the later period. Its own period loses exactly those amounts. The
   presentation rule (S7) then turns any net negative into G18/1B, as for any decrease in that
   period. Comparable systems carry a late document into the next statement at its own labels
   (S8). LedgerForce therefore moves the **label contribution of the decrease's journal entry**
   (the same query that built the own period's labels, restricted to that entry) out of the own
   period and into the later period, and presents the result again. 1A − 1B moves by exactly the
   decrease's GST, whatever the setting.
3. **The threshold is per decrease (Q3).** S1 and S2 speak of "the adjustment" for GST of $75 or
   less, and RQ-0243 / RQ-0245 read s 29-80 the same way. A decrease with GST of exactly $75.00 is
   never moved; $75.01 is (unchanged from R5, `ADJUSTMENT_NOTE_REQUIRED_OVER`).
4. **The ledger does not move (Q4).** S1–S4 are rules about attributing an adjustment to a tax
   period, that is, about the BAS. None requires a different journal. ADR-0140 A1 already decided
   that R6 is a presentation rule and that GP-044a/c, GP-044d, GP-045c and GP-057b stay as
   Approved. The cost is that the GST control account movement for a period no longer equals 1A
   when a decrease is moved. A reconciliation is therefore needed (Q5).
5. **Reconciliation (Q5).** In a ledger that stays by date, comparable systems reconcile the return
   to the GST accounts with the adjustments listed (S8: adjustments to previous periods shown
   separately; S10: the tax closing entry). LedgerForce shows: the period's GST control (GST
   collected) movement; plus the GST of the decreases excluded from the period; less the GST of
   the decreases carried in; then the reported 1A (raw, before presentation). Any remaining
   difference is shown and named "not explained by the moved decreases". It comes from labels
   that R6 does not touch, for example GST-ADJ coding under `ato_adjustment` or the cash basis.
6. **A lodged period's figures do not change (Q1 consequence).** The exclusion uses the note's
   recorded day and the lodgement day (R8, immutable records). The carry-in for a lodged period
   uses only lodgement records and note recording days on or before its own lodgement day. So
   preparing a lodged period again gives the same labels. One exception: recording a lodgement
   of an *earlier* period after the fact, with a lodgement day before this period's, can change
   which BAS took a decrease. That reflects what was really lodged, and it is the preparer's own
   correction (recorded as a limitation in DL-1617).

## Conclusion / decision

- A decrease with GST over $75.00 from GP-044a/c, GP-044d, GP-045c or GP-057b is **excluded** from
  a period when its note is not held for that period (R8: lodged → recorded by the lodgement day;
  unlodged → issued by the as-at date).
- It is **carried into** period P when: its own period's BAS is lodged and the note was not held
  then; P starts after the own period; the note is held for P (same R8 test); and no other lodged
  BAS after the own period held the note earlier in lodgement order (for an unlodged P, any lodged
  BAS). It is listed with its source period, its lodgement and its entry.
- Moved amounts are the decrease entry's own label contribution, on the period's basis. Labels
  are presented again with `presentBas`. No journal, no golden changes.
- A reconciliation of the GST control account to 1A lists the moved decreases.
- Decisions: DL-1616 (exclusion and carry-forward rule), DL-1617 (labels moved, reconciliation,
  limitation), DL-1618 (test expectation of SS-PLAT-232 AC-7 under R6).

## Confidence

- Q1, Q3, Q4: **high**. Several consistent ATO extracts (S1–S4), and they agree with RQ-0245 and
  RQ-0247.
- Q2: **medium**. No source names a special label for a carried decrease; the reading follows S5,
  S7 and S8. It is reversible and changes no posting.
- Q5: **medium**. The comparable-system behaviour is the builder's knowledge (S8–S10), not re-read.
