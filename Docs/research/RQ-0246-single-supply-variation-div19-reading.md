---
id: RQ-0246
title: GST Act s 19-40 to s 19-55 and s 29-20 for single-supply variations - is a variation's GST "corrected GST amount minus previously attributed GST amount", and do the ordering rules of DL-1360/DL-1406 follow the law?
status: answered
opened: 2026-12-15
resolved: 2026-12-15
opened_by: claude
linked_tasks: [T-0350, T-0292, T-0232, T-0351, T-0428]
linked_adrs: [ADR-0089, ADR-0125]
superseded_by:
---

# RQ-0246: Div 19 and s 29-20 for single-supply variations (follow-up of RQ-0222)

## Question

T-0350 (follow-up of RQ-0222 Q4, DL-1360, DL-1361 and RQ-0222 Addendum A m3) asks four questions:

- **Q1.** Which sections measure a supplier's adjustment, and how? Cover s 19-40 (when it
  arises), s 19-45 (previously attributed GST amount), s 19-50 (increasing), s 19-55 (decreasing)
  and the s 195-1 definitions. Is DL-1361's δ = round(rate × varied net) − attributed GST
  (attribution plus posted variations) the statutory amount?
- **Q2.** Which period gets the adjustment (s 29-20)? Does that support DL-1360 as amended by
  DL-1406: refusals (1) and (2) kept, and every document's figures taken as at its own date?
- **Q3.** Do the section numbers in RQ-0222 S2 hold? Addendum A m3 says they were reversed.
- **Q4.** Does a decreasing variation interact with RQ-0245 (adjustment note held)?

## Why it matters

The following implement the measure and the ordering rules:

- GP-060 (Approved, DL-1361);
- GP-057 and GP-045b/c (Approved);
- `single-supply-variation.ts` and `single-supply-final.ts`.

All of them rest on a reading of Div 19 that RQ-0222 could not verify. If the reading is wrong, a
golden must be superseded.

## Access to primary text (2026-12-15)

As in RQ-0245 (`.agent/evidence/T-0407/primary-source-probe.txt`):

- ato.gov.au answers 403 to every path tried;
- legislation.gov.au and AustLII are outside the allowed domains.

Quotations are **search-engine extracts** of the AustLII consolidated sections and the ATO legal
database, labelled as such. The 2026-12-07 probe of RQ-0222 S1 is superseded by this attempt only
in date; the result is the same.

## Sources consulted

| # | Source | Accessed | Kind | What it says (extract) |
|---|---|---|---|---|
| S1 | GST Act s 19-40 *Where adjustments for supplies arise* (AustLII consolidated act `antsasta1999402`) | 2026-12-15, search extract | primary (statute) | An adjustment for a supply arises where, because of adjustment events, "the previously attributed GST amount for a supply no longer correctly reflects the amount of GST on the supply (the corrected GST amount), taking into account any adjustments for the supply". |
| S2 | GST Act s 19-45 *Previously attributed GST amounts* (AustLII; ATO `PAC/19990055/19-45`) | 2026-12-15, search extract | primary (statute) | "(a) the amount of any GST that was attributable to a tax period in respect of the supply; plus (b) the sum of any increasing adjustments, under this Subdivision, that were previously attributable to a tax period in respect of the supply; minus (c) the sum of any decreasing adjustments, under this Subdivision or Division 21 or 134, that were previously attributable to a tax period in respect of the supply." ("or 134" was inserted in 2010.) |
| S3 | GST Act s 19-50 *Increasing adjustments for supplies* (AustLII `s19.50`) | 2026-12-15, search extract | primary (statute) | "If the corrected GST amount is greater than the previously attributed GST amount, you have an increasing adjustment equal to the difference between the corrected GST amount and the previously attributed GST amount." |
| S4 | GST Act s 19-55 *Decreasing adjustments for supplies* (AustLII `s19.55`) | 2026-12-15, search extract | primary (statute) | "If the corrected GST amount is less than the previously attributed GST amount, you have a decreasing adjustment equal to the difference between the previously attributed GST amount and the corrected GST amount." |
| S5 | GSTR 2000/19 *making adjustments under Division 19* (ATO legal database) | 2026-12-15, search extract | primary (public ruling) | A worked example: corrected GST $90 against previously attributed GST $100 gives a $10 decreasing adjustment. "If the corrected GST amount is less than the previously attributed GST amount, you will have paid too much GST." |
| S6 | GSTD 2016/2 (ATO) | 2026-12-15, search extract | primary (determination) | "When an adjustment event occurs in relation to a supply, the supplier may have to make an increasing adjustment or a decreasing adjustment" (s 19-50 / s 19-55). |
| S7 | ATO ID 2007/72 | 2026-12-15, search extract | primary | s 29-20(1): an adjustment "is attributable to the tax period in which the entity becomes aware of the adjustment." |
| S8 | ATO, *When to make adjustments* (businesses › GST › making adjustments) | 2026-12-15, search extract | primary (regulator guidance) | If an adjustment event happens before the sale is reported on an activity statement, no adjustment is made; the change is reflected when the transaction is first reported. |
| S9 | RQ-0245 S1–S6 | 2026-12-15 | primary (extracts) | A decreasing adjustment with GST over $75 also needs the supplier to hold an adjustment note when the BAS is lodged (s 29-20(3) as read by GSTR 2013/2). |
| S10 | Repository: RQ-0222 and its Addendum A; DL-1360, DL-1361, DL-1406, DL-1407, DL-1414; GP-057, GP-060, GP-045; ADR-0089 R11; ADR-0125 A1 | 2026-12-15 | source (repo) | The measure and ordering under review. |

## Findings

1. **Section numbers (Q3).** The correct numbers are:
   - s 19-40: where adjustments arise; defines the *corrected GST amount* (S1);
   - s 19-45: *previously attributed GST amount* (S2);
   - s 19-50: **increasing** adjustment (S3);
   - s 19-55: **decreasing** adjustment (S4).

   RQ-0222 S2 had s 19-50 and s 19-55 the wrong way round and called the terms "previous GST
   amount". The reviewer's recollection in Addendum A m3 (increasing at s 19-40/19-45) was also off.
   The statutory terms are *previously attributed GST amount* and *corrected GST amount*. Neither
   error affects the measure, because both readings use the same difference.
2. **Measure (Q1).** The adjustment is the difference between two GST amounts **on the whole
   supply** (S1, S3, S4, S5). It is not GST computed on the change in consideration.
   - Previously attributed GST amount (S2) = the GST attributed for the supply, plus increasing
     adjustments previously attributed, minus decreasing adjustments previously attributed. For a
     single-supply contract that is T: the GP-040a attribution plus every posted variation's δ.
   - Corrected GST amount (S1) = the GST on the supply taking the adjustment events into account,
     that is round(rate × varied net) on the contract's one tax line (company rounding rule,
     ADR-0089 R11).
   - So δ = corrected − previously attributed = round(rate × (N + Δ)) − T. The sign gives s 19-50
     (increase) or s 19-55 (decrease).

   **DL-1361 and GP-060 are confirmed.** The +0.05 case gives 0.01, then 0.00, and final GST
   1,000.01. The final invoice's change line (GP-045b/c) is the same difference and is also
   confirmed.
3. **"Previously attributable" and ordering (Q2).** The previously attributed amount counts
   only adjustments that **were previously attributable to a tax period** (S2). So each adjustment is
   measured against the supply's GST as it stood when that adjustment arose, and is attributed to the
   period in which the supplier becomes aware of it (S7). This is the DL-1406 invariant: every
   document's figures are the contract's figures as at its own date. A variation dated before an
   earlier-recorded variation would measure against a previously attributed amount that included a
   later adjustment, contrary to S2. **DL-1406's restored refusals are confirmed.**
4. **Before the attribution (Q2).** Div 19 compares against a *previously attributed* amount (S1, S2).
   Where no GST was yet attributable for the supply, there is nothing to adjust. The ATO says an
   event before the sale is reported is reflected when the sale is first reported, not as an
   adjustment (S8). This gives two cases:
   - **DL-1360 refusal (1)**: a first attributing receipt dated before a variation that posted
     nothing. The attribution would report, in an earlier period, a price agreed only later.
     **Confirmed.**
   - **Refusal (2)**: a variation dated before the attribution date of an already-attributed
     contract. Under S8 the attribution should have included the variation, so the posted
     attribution is an error in its own period, not a Div 19 adjustment. That matches DL-1407 and
     T-0351. **Confirmed.**

   DL-1360's "allowed" cases that DL-1406 did not withdraw are also consistent with S2/S7: a later
   (GP-040b) or cash-basis receipt, and a variation after the attribution but before a later
   receipt. Each reports its own figures in its own period.
5. **Decreasing variations and the note (Q4).** A GP-057b decrease with δ over $75 is subject to
   RQ-0245. It stays posted on its date, and BAS preparation applies ADR-0140 A1 R6 (DL-1545,
   T-0427). This changes no measure.
6. **Not verified.** The exact wording of s 195-1 (which points to s 19-40/19-45 for these terms)
   and of s 29-20 beyond subsection (1) was not read. T-0428 re-reads them with s 29-20(3).

## Conclusion / decision

- **Confirm DL-1361 and GP-060:** δ = round(rate × varied net) − previously attributed GST
  (s 19-40, 19-45, 19-50, 19-55). Same for GP-045b/c.
- **Confirm DL-1360 as amended by DL-1406 and DL-1407:** refusals (1) and (2) stand, and each
  document's figures are as at its own date (s 19-45 "previously attributable", s 29-20(1)).
- No golden, test or code changes (DL-1546).
- Correct the section citations: s 19-50 is increasing and s 19-55 is decreasing. Add a pointer in
  RQ-0222 Addendum B; the RQ-0222 body is not edited.

## Confidence

- **Measure and section numbers: high.** Three consistent extracts of the statute's own wording
  (S2, S3, S4) and two ATO rulings (S5, S6) agree.
- **Ordering: medium-high.** It follows from the statutory "previously attributable" (S2) and
  s 29-20(1) (S7), and the ATO guidance agrees (S8). It was read as extracts only.
