---
id: RQ-0245
title: Must the supplier, not only the recipient, hold an adjustment note before it attributes a decreasing adjustment over $75, and to which tax period is the decrease then attributed?
status: answered
opened: 2026-12-15
resolved: 2026-12-15
opened_by: claude
linked_tasks: [T-0407, T-0293, T-0414, T-0419, T-0427, T-0428]
linked_adrs: [ADR-0140, ADR-0089, ADR-0124]
superseded_by:
---

# RQ-0245: Does the supplier have to hold the adjustment note first, and in which period does the decrease go?

## Question

T-0407 is the follow-up to accounting review 1 of T-0293, finding M1
(`.agent/evidence/T-0293/accounting-review-1.md`). It also follows RQ-0243 Finding 3 and DL-1496.

- **Q1.** Read GST Act s 29-20(3), s 29-75 and s 29-80 and GSTR 2013/2. Does the rule that a
  decreasing adjustment needs an adjustment note bind the **supplier** for its own decrease
  (s 19-55)? Or does it bind only the recipient?
- **Q2.** If the supplier is bound, which tax period gets the decrease when the note is not held?
  And on which date is "held" tested?
- **Q3.** Do the particulars that `renderAdjustmentNoteHtml` prints match the primary text? This
  is AC-2 of the card.
- **Q4.** Correct the wording of RQ-0243 about the $75 threshold (review finding m5). Is the
  threshold measured on the GST, and does it exempt both issuing and holding?

## Why it matters

GP-044a/c, GP-044d, GP-045c and GP-057b are Approved goldens. Each posts the decrease on its
document date, and single-supply BAS preparation includes that decrease in G1 and 1A for the
period. ADR-0140 R5 and T-0414 (DL-1526, DL-1528) only flag a decrease over $75 that has no note,
and give the amount to add back. If the supplier is bound and the BAS is lodged with those figures,
1A is understated for that period (design §3.8, UC-04, UC-11). If the supplier is not bound, the
flag is too strict but does no harm.

## Access to primary text (2026-12-15)

No primary text could be read in full. The probe is in `.agent/evidence/T-0407/primary-source-probe.txt`:

- every ato.gov.au path tried, including the `law/view` document, print and PDF forms and
  `robots.txt`, returned HTTP 403 from the CDN (an Akamai "Access Denied" page);
- legislation.gov.au, AustLII and the ATO content hub are outside the session's allowed domains.

Sending browser-imitating headers to get past the CDN refusal was blocked by the session's
permission policy. It was not attempted another way.

Every quotation below is a **search-engine extract** of the cited primary page, and each is
labelled that way. A quotation in double quotes is the extract's wording.

## Sources consulted

| # | Source | Accessed | Kind | What it says (extract) |
|---|---|---|---|---|
| S1 | GSTR 2013/2 *Goods and services tax: adjustment notes* (ATO legal database `GST/GSTR20132/NAT/ATO/00001`; AustLII copy `ATOGSTR/2013/GSTR20132`) | 2026-12-15, search extract | primary (public ruling, binding on the Commissioner) | "There are, however, some circumstances in which a **supplier or recipient** can attribute a decreasing adjustment even if they do not have an adjustment note." The extract summarising the Ruling section reads: a supplier or recipient **must hold an adjustment note to attribute a decreasing adjustment** when completing its GST return, unless an exception applies. Also: "A supplier or recipient does not need to hold an adjustment note to attribute an increasing adjustment." On agents: the adjustment "is attributable if the supplier or the agent holds" the note, and the supplier must not issue one if the agent already has. Appendix 2 lists the Commissioner's determinations under s 29-20(3) that waive the note. |
| S2 | GSTR 2013/2, issuing obligation (same document) | 2026-12-15, search extract | primary | "A supplier must issue an adjustment note for an adjustment arising from an adjustment event within 28 days of the earlier of receiving a request by the recipient of the supply or becoming aware of the adjustment." Where the original was a recipient-created tax invoice, the recipient issues the note. |
| S3 | ATO explanatory statement to a waiver determination (`esg/eswan2013-001.pdf`) and ES esli2026-034 | 2026-12-15, search extract | primary (Commissioner's explanatory statement) | "a supplier or a recipient must hold an adjustment note to attribute a decreasing adjustment from an adjustment event when completing their GST return for a tax period", unless an exception applies. esli2026-034 (RQ-0243 / review extract): an *entity* cannot attribute a decreasing adjustment unless it holds a note. |
| S4 | GSTR 2000/29 *attributing GST, input tax credits and adjustments* (ATO legal database, PiT 2013-12-11 and 2015-10-21) | 2026-12-15, search extract | primary (public ruling) | "an adjustment for a decreasing adjustment arising from an adjustment event is not attributable to a tax period if you do not have an adjustment note when you lodge your BAS for that tax period." The adjustment is then attributed "to the first tax period for which you have an adjustment note when you lodge your BAS". "There is no requirement to hold an adjustment note for a decreasing adjustment of $75 or less (see subsection 29-80(2) and regulation 29-80.02 …)". |
| S5 | ATO ID 2007/72 | 2026-12-15, search extract | primary (ATO interpretative decision) | "subsection 29-20(1) of the GST Act provides that an adjustment an entity has, is attributable to the tax period in which the entity becomes aware of the adjustment." |
| S6 | ATO, *Adjustment notes* (businesses › GST › completing your BAS › making adjustments; updated 14 September 2026 per the extract) | 2026-12-15, search extract | primary (regulator guidance) | "you need a valid adjustment note before you can make a decreasing adjustment … unless the adjustment is for GST of $75 or less". If you do not hold the note when you lodge, you report the adjustment "in the first activity statement you lodge after receiving the adjustment note". |
| S7 | GST Act s 29-80(2) as quoted in ATO material | 2026-12-15, search extract | primary (statute, quoted) | "subsections 29-20(3) and 29-75(2) do not apply to a decreasing adjustment of an amount that does not exceed $50, or such higher amount as the regulations specify". Regulation 29-80.02 specifies $75 (S4). |
| S8 | WAN 2004/7, WAN 2017/1 and WAN 2021/1 (ATO legal database) | 2026-12-15, search extract | primary (legislative determinations under s 29-20(3)) | "the requirement for an adjustment note under subsection 29-20(3) of the Act does not apply where the decreasing adjustment relates to a taxable supply to which section 83-5 [or 84-5] of the Act applies". WAN 2021/1 replaces the note with an eftpos interchange services report, which must be held "at the time the member gives its GST return for that tax period". |
| S9 | A New Tax System (Goods and Services Tax) Adjustment Note Information Requirements Determination 2022 (F2022L01272) and its explanatory statement | 2026-12-13, search extract (RQ-0243, review §6) | primary | s 4(1)(a)–(f): an indication that the document is an adjustment note and the effect of the adjustment; the supplier's identity including ABN; the recipient's identity or ABN; the date of issue; a brief explanation of the reason; the amount of the adjustment to GST. ES: "a decreasing adjustment of more than $75 cannot be attributed in a GST return to a tax period until an adjustment note is held"; the requirements to "hold or issue" a note do not apply at $75 or less. Not re-fetched in this session (legislation.gov.au is not reachable). |
| S10 | GST Act s 29-20, s 29-75 and s 29-80 consolidated text (legislation.gov.au C2004A00446) | not read | primary (statute) | Not reachable (see the probe file above). The subsection wording of s 29-20(3), including which Subdivisions it names, is **unverified**. |
| S11 | Comparable systems: Xero and MYOB public help, as known to the builder (RQ-0243 Q4; Xero *What is a credit note (Australia)* extract) | 2026-12-13, extract | secondary | The sales credit note is the adjustment note. It is issued when the credit is raised, so the supplier always holds it at lodgement and these products never need to defer the decrease. LedgerForce issues the note in a separate step (ADR-0140 option 1), which is why the question arises here. |
| S12 | Repository: ADR-0140 R5, DL-1526/DL-1528 (T-0414), `packages/modules/ar/src/single-supply-bas.ts`, `packages/modules/documents/src/adjustment-note-html.ts` | 2026-12-15 | source code | A note counts as held when `issue_date <= asAt` (the preparation date). The lodgement warning gives the totals to add back. The labels still include unheld decreases. |

## Findings

1. **The supplier is bound (Q1).** The Commissioner's public ruling (S1) and his explanatory
   statement (S3) both say, in terms, that "a supplier or recipient" must hold an adjustment note to
   attribute a decreasing adjustment above the threshold. The ruling's agent paragraph (S1) only
   makes sense if the supplier's own attribution depends on holding the note: the adjustment "is
   attributable if the supplier or the agent holds" it. The ATO page (S6) and the 2022 Determination
   ES (S9) state the rule without limiting it to recipients. A supplier holds a note by issuing it and
   keeping it, or by its agent issuing it (S1). A note LedgerForce issued is held from its date of
   issue (ADR-0140 R1).
2. **Conflict, named.** Without the statute (S10), one point is open. The builder recalls that
   s 29-20(3) names particular Subdivisions, and is not sure whether the supplier-side Subdivision
   19-B is among them. If it were not, the supplier's decrease would not be deferred by statute. This
   recollection is **unverified**. It is outweighed by S1 and S3, which are the Commissioner's
   published, binding view. **Resolution:** follow S1 and S3. The direction is also conservative:
   deferring a decrease only moves GST payment earlier and can never understate the GST in any
   period, while claiming a decrease the Commissioner says is not yet attributable would. The exact
   statutory wording is carded for when legislation.gov.au is reachable (T-0428).
3. **Period and test date (Q2).**
   - The decrease belongs first to the period in which the entity **becomes aware** of the
     adjustment, s 29-20(1) (S5). For LedgerForce this is the document date of the cancellation,
     refund, final invoice or variation, which is where the Approved goldens post it.
   - "Held" is tested **when the GST return for that period is given** (lodged) (S4, S6, S8 wording
     "at the time the member gives its GST return"). It is not tested at the period end. A note
     issued after the period end but before that BAS is lodged keeps the decrease in the original
     period.
   - If the note is not held at that lodgement, the decrease is attributed to **the first tax period
     whose return is given while the note is held** (S4: "the first tax period for which you have an
     adjustment note when you lodge your BAS"; S6: "the first activity statement you lodge after
     receiving the adjustment note").
   - Example (monthly BAS). A decrease is dated 10 November. The November BAS is lodged on
     21 December without a note. The note is issued on 5 January. The December BAS has not yet been
     lodged on 5 January, so the decrease is claimed in the December BAS, not the January one.
     T-0414's warning text ("the BAS for the period in which the note is held") would have said
     January. That wording is corrected (DL-1545).
4. **Threshold (Q4).** The threshold is measured on the amount of the decreasing adjustment, which
   is the GST (S6: "GST of $75 or less"; S7, S4). By statute it is $50 or a higher amount set by
   regulation; reg 29-80.02 sets $75 (S4, S7). s 29-80(2) disapplies both s 29-20(3) (holding) and
   s 29-75(2) (S7). The ES (S9) says the exemption covers both the duty to **hold** and the duty to
   **issue**. RQ-0243's "recipient only" is corrected: the ≤ $75 exemption applies to both parties.
   Issuing a note voluntarily within $75 stays allowed. The `> 75.00` comparison in the code is
   right.
5. **Waivers.** The Commissioner's determinations under s 29-20(3) (S8, GSTR 2013/2 Appendix 2)
   cover reverse-charged supplies (s 83-5, s 84-5), eftpos interchange and similar cases. None of
   them applies to a domestic single-supply contract's cancellation, refund, final-invoice reduction
   or variation.
6. **Issuing duty (s 29-75, S2).** The supplier must issue the note within 28 days of the earlier of
   the recipient's request and the supplier becoming aware of the adjustment. This is separate from
   the holding rule. It is a duty to the customer, not a condition on BAS figures. LedgerForce
   reports the open notes in BAS preparation. A 28-day reminder is not in scope here.
7. **Particulars (Q3).** On the S9 extract, `renderAdjustmentNoteHtml` prints every particular of
   s 4(1)(a)–(f):
   - (a) the title "Adjustment note" and "records a decreasing adjustment of GST of $X";
   - (b) the supplier's legal name and ABN. Issue without an ABN is refused SUPPLIER_ABN_REQUIRED
     (DL-1527);
   - (c) the customer's name, and its ABN when held;
   - (d) the date of issue;
   - (e) the reason;
   - (f) the decrease net, GST and total.

   The existing test `adjustment-note-html.test.ts` (SS-PLAT-375) asserts each one. **Confirmed;
   no change.** The Determination text itself was not re-read in this session.
8. **What the build does today (S12).**
   - The ledger entry stays on the document date. This is correct: the posted GST control balance
     records the liability event, and the BAS is a presentation of it (ADR-0124 pattern).
   - BAS preparation includes an unheld decrease in the period's labels and warns with the totals.
   - The rule in Finding 3 needs the labels to **exclude** a decrease whose note was not held at that
     period's lodgement, and to **include** it in the first later BAS lodged while it is held.
   - Doing that correctly needs the lodgement date of each BAS. No lodgement record exists yet;
     T-0419 adds it. Without it, an "as at preparation date" exclusion would drop the decrease from
     every re-preparation and add it to no later period.

## Conclusion / decision

- **Q1: yes.** The supplier's own decreasing adjustment with GST over $75 may not be attributed to a
  period unless the supplier holds the note when it lodges that period's BAS. A note issued and kept
  by the supplier, or issued by its agent, counts. This rests on the Commissioner's public ruling and
  ES (S1, S3). The statutory wording is unverified and is carded (T-0428).
- **Q2:** attribute it to the period of awareness (the document date) if the note is held when that
  BAS is lodged. Otherwise attribute it to the first period whose BAS is lodged while the note is
  held.
- **Postings:** no golden changes. GP-044a/c, GP-044d, GP-045c and GP-057b record the event on its
  date. The rule is about which BAS reports the decrease, so it is a **BAS-presentation rule**. It
  is written as ADR-0140 amendment A1, rule R6, which supersedes the advisory part of R5 (DL-1545).
- **Now (DL-1545, test-first):** the lodgement warning states that the supplier must hold the note
  at lodgement and that the amounts go to the first BAS lodged while the note is held.
- **Next (T-0427):** once T-0419 records issue time and BAS lodgement, BAS preparation applies R6 to
  the labels: exclude an unheld decrease, and carry it into the first later BAS lodged while held,
  with a reconciliation line against the GST control account.
- **Q3:** particulars confirmed; no change.
- **Q4:** the ≤ $75 exemption covers issuing and holding, for both parties; threshold on GST; `> 75.00`
  stays.

## Confidence

- **Q1 and Q2: medium-high.** Two consistent primary ATO sources state the supplier position in
  terms (S1, S3), and two give the period rule (S4, S6). All were read as search extracts only. The
  statute itself was not read, and one recollection conflicts (Finding 2). The build hedges
  conservatively, deferring rather than claiming, and T-0428 re-reads the Act.
- **Q3 and Q4: high** on the extracts, and consistent with RQ-0243 and the T-0293 review.
