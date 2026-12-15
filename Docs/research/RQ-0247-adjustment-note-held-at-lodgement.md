---
id: RQ-0247
title: When is an adjustment note "held" for a lodged BAS, may its issue date be backdated, and what must LedgerForce record so a lodged period's history cannot change?
status: answered
opened: 2026-12-15
resolved: 2026-12-15
opened_by: claude
linked_tasks: [T-0419, T-0420, T-0427]
linked_adrs: [ADR-0140]
superseded_by:
---

# RQ-0247: Adjustment notes held as at lodgement

## Question

T-0414 (DL-1526) counts a note as held for a BAS when its printed issue date is on or before the
preparation (as-at) date. The issue date defaults to the source document date and may be any day
from it up to today. Accounting review 1 of T-0293, finding m7
(`.agent/evidence/T-0293/accounting-review-1.md`), and T-0419 ask:

- **Q1.** Is a note "held" when its printed date is on or before the lodgement, or when it really
  existed? Can a note made after a BAS was lodged, dated back, count as held for that BAS?
- **Q2.** May the printed issue date be earlier than the day the note is recorded at all?
- **Q3.** What does LedgerForce need to record (issue time, BAS lodgement) so that preparing a
  lodged period again gives the same answer as at its lodgement?
- **Q4.** Where must the lodgement warnings be shown (T-0420)?

## Access to primary text (2026-12-15)

As in RQ-0245: ato.gov.au answers HTTP 403 from its CDN to this session, and legislation.gov.au
and AustLII are outside the session's allowed domains (probe: `.agent/evidence/T-0407/primary-source-probe.txt`).
The primary sources below are the search extracts already recorded in RQ-0243 and RQ-0245; none
was re-read in full here. Comparable-system behaviour is the builder's knowledge of the public help
pages and is labelled secondary.

## Sources consulted

| # | Source | Kind | What it says |
|---|---|---|---|
| S1 | GSTR 2000/29 (RQ-0245 S4, extract) | primary (public ruling) | A decreasing adjustment "is not attributable to a tax period if you do not have an adjustment note **when you lodge** your BAS for that tax period"; it goes to "the first tax period for which you have an adjustment note when you lodge your BAS". |
| S2 | ATO *Adjustment notes* page (RQ-0245 S6, extract) | primary (guidance) | Without the note at lodgement, report the adjustment "in the first activity statement you lodge **after receiving** the adjustment note". |
| S3 | WAN 2021/1 (RQ-0245 S8, extract) | primary (determination) | The substitute document must be held "at the time the member gives its GST return for that tax period". |
| S4 | GSTR 2013/2 (RQ-0245 S1/S2, extract) | primary (public ruling) | A supplier must **issue** the note within 28 days of the earlier of a request and becoming aware of the adjustment; a supplier or recipient must **hold** it to attribute the decrease. |
| S5 | Adjustment Note Information Requirements Determination 2022, s 4(1)(d) (RQ-0243 / RQ-0245 S9, extract) | primary (legislative instrument) | The note must show "the date of issue". |
| S6 | Xero, *Credit notes* (Australia) help, as known to the builder | secondary | The credit-note date is chosen by the user and may be in the past; lock dates and the filed-BAS state stop documents being entered into a filed period, and a credit note dated in a filed period after filing is reported in the next BAS ("BAS adjustments" in the activity statement). |
| S7 | MYOB Business, *Credit notes* / *Lock periods*, as known to the builder | secondary | The credit-note date may be any date; once a BAS is lodged the user locks the period, and a later-entered document dated in it needs the lock lifted, after which the lodged report changes unless the user reverts it. |
| S8 | Repository: `app.adjustment_note.created_at` (migration 0104, `clock_timestamp()` at insert), `issueAdjustmentNote` (T-0414 date window), `prepareSingleSupplyBas` (T-0414 as-at test), design §3.8 row 4, §4.6 | source | The note's real recording time already exists on the immutable row; no BAS lodgement is recorded anywhere (`packages/modules/tax/src/bas.ts`: "lodgement presentation is Phase 1"); no API route or screen prepares a BAS. |

## Findings

1. **"Held" is a fact about time, not about the printed date (Q1).** S1–S3 all test holding "when
   you lodge" / "at the time the member gives its GST return". A note that did not exist when the
   BAS was lodged was not held then, whatever date it carries. A note recorded on 5 January and
   dated 20 December was not held for a BAS lodged on 21 December. So for a **lodged** period the
   test must use the time the note was recorded, compared with the lodgement date.
2. **The printed date (Q2).** S5 requires "the date of issue" on the note. A supplier may really
   have issued a note outside LedgerForce (for example by email) and record it later, and S6/S7 let
   the user date credit notes in the past. T-0414's window (source date to today, company time zone)
   therefore stays: it is the document's printed date. It is not evidence of when LedgerForce held
   the note. A note recorded after a lodgement is not counted for that lodgement, even if its
   printed date is earlier. This is conservative: it can only defer a decrease to a later BAS (pay
   GST earlier), never claim one that was not held (RQ-0245 Finding 2's direction).
3. **Comparable systems (S6, S7).** Neither keeps a separate "held at lodgement" test; both rely on
   locking the filed period so a later document cannot change the filed figures, and report a
   later document in the next return. LedgerForce does not change journals here (goldens stay), so
   it needs its own record of the lodgement to reproduce the lodged view.
4. **What to record (Q3).**
   - **Issue time:** already recorded: `adjustment_note.created_at` (set by the database at insert,
     immutable). The day it was recorded is `created_at` in the company's report time zone
     (`app.sod_report_timezone()`, the same zone the issue-date window uses).
   - **BAS lodgement:** a new immutable tenant-owned record per company and BAS period: the period
     (from, to), the day the BAS was lodged (after the period end and not later than today in the
     company time zone), an optional lodgement reference, who recorded it and when. One record per
     period; a period overlapping a recorded one is refused; a repeat with the same day returns the
     record (replay). Not a ledger table: nothing posts.
   - **The test:** for a period with a lodgement, a note is held when it was recorded on or before
     the lodgement day (day granularity: a note recorded on the lodgement day counts, as S1–S3 do
     not distinguish times within a day). For a period without one, T-0414's as-at test stays (a
     preview of "if I lodge on the as-at date"); its tests (SS-PLAT-386/387) are unchanged.
5. **Where to show it (Q4).** No API route or screen prepared a BAS before this task. The lodgement
   warning must be where the preparer decides to lodge: a read-only BAS preparation route
   (`GET /tax/bas/single-supply`) and a minimal screen under Reports that shows the labels, the
   lodgement (if recorded) and each warning prominently beside them, with the listed decreases.

## Conclusion / decision

- Lodged period: a note is held when `created_at` (company report time zone) is on or before the
  recorded lodgement day. Unlodged period: T-0414's as-at test, unchanged (DL-1561).
- The printed issue date keeps T-0414's window; it is not the held test for a lodged period (DL-1561).
- New immutable `app.bas_lodgement` record and the tax module's `recordBasLodgement` (DL-1562,
  migration 0108 locally; ADR-0140 amendment A2).
- Read-only preparation route and screen showing the warnings; recording a lodgement over HTTP
  with an Idempotency-Key and audit (DL-1563, DL-1564).
- Applying R6 to the labels (exclude and carry forward) stays with T-0427, which now has the
  lodgement record it needs.

## Confidence

- Q1, Q3: **high** on the reading of S1–S3 (three consistent extracts) and conservative in effect.
- Q2: **medium**: comparable-system behaviour is from the builder's knowledge, not re-read; the
  choice is reversible and does not affect any posting.
