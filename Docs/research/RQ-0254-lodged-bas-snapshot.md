---
id: RQ-0254
title: How should LedgerForce hold what a lodged BAS reported, so that carried decreases are never lost or claimed twice, and how should it treat late, backdated, missing and pre-snapshot lodgement records?
status: answered
opened: 2026-12-21
resolved: 2026-12-21
opened_by: claude
linked_tasks: [T-0457]
linked_adrs: [ADR-0140]
superseded_by:
---

# RQ-0254: An immutable snapshot of each lodged BAS; late, backdated, missing and old lodgement records

## Question

The T-0427 accounting review (M1, `.agent/evidence/T-0427/accounting-review-1.md`, DL-1625)
found that ADR-0140 R10 recomputes carry-forward from lodgement *days*, not from what each BAS
actually reported. A late or missing lodgement record, or a BAS lodged with other figures (prepared
before T-0427, or edited), can then lose a decrease (GST overpaid) or claim it twice (GST
underpaid). T-0457 must:

- **Q1.** Hold what was lodged. What do comparable systems (Xero, MYOB, QuickBooks Online AU)
  store when a BAS is lodged, and what do they do when the data of a lodged period changes?
- **Q2.** Decide carry-forward from what was lodged. When is a decrease that was left out of a BAS
  still to be claimed?
- **Q3.** Late or backdated records. If a record arrives after a later period was lodged and it
  changes which BAS the law attributes a decrease to, should LedgerForce refuse it or warn, and
  what does the ATO say the preparer must do?
- **Q4.** Missing records. What should happen when an earlier period has decreases but no
  lodgement record?
- **Q5.** Lodgements recorded before snapshots existed. How should their claimed decreases be
  established?

## Access to primary text (2026-12-21)

www.ato.gov.au returns HTTP 403 to direct fetches from this session (as recorded in RQ-0253 and
`.agent/evidence/T-0427/primary-source-probe.txt`). No direct fetch was retried and no spoofed
headers were used. The ATO text below comes from search-engine extracts restricted to the
ato.gov.au domain, labelled "search extract". Vendor behaviour comes from search extracts of vendor
help pages and community answers by vendor support staff; these are labelled too. Nothing here is
a reading of the GST Act itself (T-0428 owns that).

## Sources consulted

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | ATO, *Correcting GST errors* and *Types of GST errors* (`ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/in-detail/managing-gst-in-your-business/reporting-paying-and-activity-statements/correcting-gst-errors/types-of-gst-errors`) | 2026-12-21, search extract | primary (ATO guidance) | A **credit error** leads you to report or pay too much GST; it has no value limit and can be corrected on a later BAS lodged within the period of review of the earlier BAS (4 years). A **debit error** leads you to report or pay too little GST; it can be corrected on a later BAS only within a time limit (18 months from the due date of the BAS with the error, under $20m turnover; 12 months at $20m or more) and a value limit (LI 2023/32), and not if it resulted from recklessness or intentional disregard. Above those limits the earlier BAS must be revised. |
| S2 | ATO, *GST errors that can't be corrected on a later BAS* (same section) | 2026-12-21, search extract | primary (ATO guidance) | You cannot correct an error on a later BAS that is already lodged, you cannot revise a later lodged BAS to correct an earlier period's error, and **you cannot correct the same error more than once** (or correct an error already corrected in another period). |
| S3 | ATO, *What is a GST error* (same section) | 2026-12-21, search extract | primary (ATO guidance) | Claiming on a later BAS a credit that you failed to claim earlier is not itself a credit error (credits have their own 4-year entitlement rule). |
| S4 | LI 2023/32 (`ato.gov.au/law/view/print?DocID=OPS/LI202332/00001`) | 2026-12-21, search extract | primary (legislative instrument) | The debit-error value limits by turnover band, from $12,500 to $560,000; the net debit sum is debit errors less credit errors on the same BAS. |
| S5 | ATO, *Fixing BAS mistakes or making adjustments* and *Revising an earlier activity statement* | 2026-12-21, search extract | primary (ATO guidance) | A mistake (an amount wrong when lodged) is generally fixed by revising the earlier activity statement or under the correction rules; an adjustment (a change in circumstances) is reported in the current period. |
| S6 | QuickBooks Online AU help, *What to do when BAS amounts look incorrect* and community answers by Intuit staff (`quickbooks.intuit.com/learn-support/en-au/...`) | 2026-12-21, search extract | secondary (vendor) | QuickBooks keeps what each lodged BAS reported. Changes made to a lodged period after lodgement "automatically appear as amendments to the next BAS"; the automatic adjustment cannot be turned off; to change a lodged BAS it must be unlodged and marked lodged again. A GST amendment report lists the carried changes. |
| S7 | Xero product-ideas forum (*Activity Statement - Ability to revise through Xero*; *BAS - Manual option to override unavailable unfiled amounts*) and the practitioner guide *How to reconcile your BAS* (digit.business) | 2026-12-21, search extract | secondary (vendor forum / practitioner) | Xero keeps each filed activity statement as filed. Transactions changed in a filed period show as prior-period variances / "unfiled amounts" in the next statement; statements must be finalised in order, otherwise the unfiled-amounts option is turned off for good; a filed statement cannot be revised in Xero after a manual ATO revision. The practitioner advice is to find each prior-period variance and either revise the earlier statement or adjust in the next BAS. |
| S8 | MYOB Advanced help, *Financial Periods: General Information*; MYOB community threads; XBert roadmap note on closed-period changes | 2026-12-21, search extract | secondary (vendor) | MYOB protects a lodged period with a lock rather than a snapshot; unlocking lets lodged data change, and the user must then adjust the difference by hand in a later BAS. No official MYOB statement of automatic carry was found (gap). |
| S9 | RQ-0253 and ADR-0140 A1–A3; DL-1616, DL-1617; T-0427 accounting review M1 | repository | source | The R10 carry rule; "first BAS lodged while the note is held"; the limitation that a late record can move a carried decrease. |

## Findings

1. **Hold the lodged figures, do not recompute them (Q1).** The two systems that carry changes
   automatically (QuickBooks, S6; Xero, S7) keep each lodged statement as it was lodged and
   compare the current data with it; the difference goes to the next statement as an amendment
   or variance. MYOB (S8) relies on a period lock and leaves the difference to the user. The
   comparable-system pattern is therefore a stored, immutable record of each lodged statement.
   LedgerForce stores, when a lodgement is recorded, the reported labels (`reportedRaw`) and the
   decreases over $75 it dealt with: each decrease of its own period with the note held
   (claimed), each left out (excluded) and each carried in.
2. **A decrease is still to be claimed while no lodged BAS claimed it (Q2).** S2 forbids
   correcting the same error twice, and a decrease is claimed once. So: a decrease left out of its
   own period is carried into the next BAS when the note is held and **no stored snapshot claims
   it**. A database rule (one claim per decrease per company) makes a double claim impossible to
   store. Lodgements without a snapshot (Q5) keep the R10 recomputation until confirmed.
3. **Warn, do not refuse, on a late or backdated record (Q3).** The record states a fact (the BAS
   was lodged on that day); refusing it would hide what really happened and would block the
   held-at-lodgement test (R8) for that period. When the record means that the law attributes a
   decrease to a different lodged BAS than the one that claimed it (or to a BAS that did not
   claim it), the BAS as lodged was wrong, which is a GST error (S5):
   - a decrease **not claimed** where it was attributable overpaid GST: a **credit error**,
     correctable on a later BAS within the 4-year period of review (S1). LedgerForce carries the
     unclaimed decrease into the next BAS, and the warning says that this is a correction under
     the ATO's correcting-GST-errors rules;
   - a decrease **claimed** in a BAS to which it was not attributable (claimed before the note
     was held, or claimed where an earlier lodged BAS held the note first) underpaid GST in that
     BAS: a **debit error**, correctable on a later BAS only within the time and value limits
     (S1, S4), otherwise by revising the earlier BAS. LedgerForce does not compute those limits
     (turnover and due dates are outside the module); the warning names them and points to the
     ATO process.
   A record is also flagged as late when a later period's lodgement was recorded before it, or
   backdated when its lodgement day is before a later period's lodgement day, so the preparer
   checks it.
4. **Missing records (Q4).** A decrease in a period with no lodgement record, earlier than the
   latest lodged period, is in limbo: nothing carries it (its own period is not lodged), and if
   that period was lodged outside LedgerForce without the note, the decrease would never be
   claimed (credit error, S1). LedgerForce warns on each later preparation and asks for the
   missing lodgement record.
5. **Old lodgements (Q5).** For a lodgement recorded before snapshots existed (or recorded
   through the tax module alone), LedgerForce cannot know whether a decrease was in its figures
   (pre-T-0427 preparations included unheld decreases). The preparer is asked to confirm, for each
   listed decrease, whether it was claimed in that BAS; the answer is stored as a snapshot of
   origin `preparer_confirmed` (without labels, which were not captured) and from then on decides
   the carry like any snapshot. Until confirmed, the R10 recomputation applies and a confirmation
   warning is shown.

## Conclusion / decision

- New immutable tables (migration 0116): `app.bas_lodgement_snapshot` (one per lodgement; origin
  `at_lodgement` or `preparer_confirmed`), `app.bas_lodgement_snapshot_label` (reported labels,
  NUMERIC(19,4)) and `app.bas_lodgement_snapshot_decrease` (excluded, claimed in period, carried
  in), with a unique claim per decrease per company. Tenant-owned, RLS ENABLE + FORCE. No ledger
  writes.
- `recordLodgedBas` (ar) records the lodgement (tax `recordBasLodgement`) and the snapshot in one
  transaction and returns the warnings; `confirmLodgedBasDecreases` (ar) stores a confirmed
  snapshot for an old lodgement.
- Carry: as R10, except that a decrease claimed by any snapshot is never carried again, a
  snapshotted own period decides whether its decrease was left out, a snapshotted lodged BAS
  carries exactly what it stored, and a snapshotted later BAS that did not claim a decrease does
  not block it.
- Warnings on the preparation: `LODGED_ATTRIBUTION_DIFFERS` (both periods, amount, ATO correction
  route), `LODGEMENT_RECORDED_LATE`, `EARLIER_PERIOD_NOT_LODGED`, `LODGEMENT_NEEDS_CONFIRMATION`.
  No refusal.
- Decisions DL-1633..DL-1637; ADR-0140 amendment A4.

## Confidence

- Q2, Q3 (warn and the credit/debit error routes): **high** — consistent ATO extracts (S1, S2, S4,
  S5); the 4-year, 18/12-month and value limits are as extracted and may change (check LI 2023/32).
- Q1 (comparable systems): **medium** — QuickBooks from vendor help/support extracts; Xero from
  forum and practitioner extracts; MYOB has no official statement (gap).
- Q4, Q5: **medium** — design inferences from S1 and Finding 2; reversible and touch no posting.
- Not read: the GST Act (s 29-20, Div 93) and TAA 1953 refund limits (T-0428, T-0460).

## Addendum 1 (2026-12-23, T-0457 review fixes and re-review 2; ADR-0140 A5 and A6)

No new source was opened (www.ato.gov.au still answers 403 to direct fetches; findings rest on the
search extracts S1–S5 above). This addendum records how A5 and A6 use them.

- **A5** (DL-1663..DL-1668) added warnings for periods without a lodgement record, the credit-error
  description of a later claim, "held" judged at the lodgement *record*, and a consistent snapshot
  (the BAS recording fence, migration 0117).
- **A6** (DL-1672..DL-1674) replaces A5's frequency-based gaps with **day coverage**: any day no
  recorded lodgement covers between a decrease's own period and the BAS being prepared is a gap
  (accounting re-review 2, R1). It limits the credit-error description to cases the records support:
  the attributed BAS recorded before the claim (or confirmed by the preparer) and no uncovered day
  in between; otherwise the preparer is asked to check the BAS as lodged, since a claim in both is
  a debit error (S1) (R2).
- **Inference 1.** An unclaimed decreasing adjustment is treated as a credit error (S1: an error
  that led to reporting too much GST). S3 says that claiming later a GST *credit* one failed to
  claim is not itself a credit error; a decreasing adjustment is not a credit, so S3 does not
  decide it, but no extract addresses adjustments directly. Confidence: medium. T-0428 confirms.
- **Inference 2.** A note recorded after the lodgement record was not held at lodgement (R8 as
  amended by A5). Not from a source: LedgerForce knows only when the record was made. Confidence:
  medium (a design inference; the late-record limit is in T-0464). T-0428 confirms the holding
  rule itself from s 29-20(3).
