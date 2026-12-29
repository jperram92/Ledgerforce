---
adr: 0140
title: "Adjustment notes are issued as numbered, dated, immutable documents from the credit-note series; single-supply BAS preparation flags every decrease with GST over $75 that has no issued note"
status: Accepted
date: 2026-12-13
author: claude
category: accounting
human_gate: yes
supersedes: none
superseded_by: none
---

# ADR-0140: Adjustment notes as issued documents; the over-$75 BAS-preparation flag

## Status
Accepted by claude under the product owner's standing accounting delegation (DL-0263, gate 1).
Research: RQ-0243. Decisions DL-1495 to DL-1499. It changes the data model (one table, migration
0104 locally; the lead renumbers at merge) and what BAS preparation reports (design §10.6). It
extends ADR-0089 (single-supply lifecycle), ADR-0125 (variations) and ADR-0124 (credit-note BAS
presentation); it supersedes nothing and changes no golden posting. An independent accounting
review follows the build.

## Context and problem statement
T-0232 review finding 3 (DL-1181): GP-044a/c (cancellation), GP-044d (contract refund), GP-045c
(final-invoice price reduction) and GP-057b (decreasing variation) reduce 1A on the document date,
and the module views return the *particulars* of an adjustment note, but nothing issues a numbered,
dated document to the customer. ATO guidance (RQ-0243 S3/S4) says a decreasing adjustment needs a
valid adjustment note before it is claimed unless the GST is $75 or less, and lists the content:
"adjustment note", supplier identity and ABN, date of issue, reason, the adjustment and its GST,
and the earlier document adjusted. The Act and GSTR 2013/2 were unreachable (RQ-0243 S1/S2).

## Decision drivers
- The customer must receive a document that carries every particular, and the supplier must be
  able to show which note supports which decrease.
- Approved goldens stay as they are: no change to when or how a decrease posts.
- One gapless sales-credit series, as every comparable system and our CREDIT_NOTE billing format.
- Issued documents are immutable (directive 6; the ledger's own posted-is-immutable rule).
- When the primary text is unread, prefer a reversible flag over a refusal.

## Considered options
1. **Separate issue step, credit-note series, immutable row; BAS preparation flags > $75 without a
   note** — chosen.
2. Issue the note automatically inside every decreasing posting.
3. Refuse to post (or move to a later period) any decrease over $75 until a note is issued.
4. A separate `ar_adjustment_note_document` number series.

### Option 1
- Good: mirrors credit notes (draft → approve → number) and comparable systems; the issue date is
  the real date of issue; nothing about the postings changes; the flag shows exactly what is open.
- Bad: a user can forget to issue — which is why BAS preparation flags it.

### Option 2
- Good: no forgotten notes.
- Bad: every existing posting path and its fixtures need a number series; the note date would be
  forced to the posting date; a decrease within $75 would always consume a number.

### Option 3
- Bad: changes the Approved goldens' attribution (needs superseding goldens) on a reading of
  s 29-20(3) that is unverified for the supplier side (RQ-0243 Finding 3).

### Option 4
- Bad: two series for one kind of document; the billing format already names the credit-note series.

## Decision outcome
Chosen option 1.

R1. `app.adjustment_note` holds one row per decreasing-adjustment source:
`(source_type, source_id)` unique per company, where source_type ∈ {`single_supply_cancellation`,
`single_supply_refund`, `single_supply_final_invoice`} (source_id = the contract) or
`single_supply_variation` (source_id = the variation). The row stores the note number, issue date,
source document date (issue date ≥ source date), contract, customer, the decrease entry, reason,
decrease net, GST and gross (gross = net + GST, net > 0, GST ≥ 0, whole cents) and the text of the
earlier document adjusted. It is immutable (UPDATE/DELETE raise), tenant-owned (RLS ENABLE + FORCE),
and `lf_app` may only SELECT and INSERT. It is not a ledger table and nothing posts.

R2. `issueAdjustmentNote` takes the particulars from the source's own view (the code that already
builds them), so the issued figures equal what was posted. It is refused NO_DECREASE when the source
has no posted decrease (cancellation without an entry, an increase, a final invoice without a price
decrease on an attributed accruals contract) and UNKNOWN_SOURCE when the source does not exist. A
repeat for the same source returns the issued note (`replayed`), whatever date is asked. It runs
under the contract's advisory lock, then draws the number from `ar_credit_note_document`
(`nextNumber`, gapless row lock), so a refused or replayed call burns no number.

R3. Issue publishes `ar.adjustment_note.issued` (aggregate `adjustment_note`) on the document outbox
in the same transaction — the credit-note path. Email delivery and a stored PDF are follow-up T-0406.

R4. `renderAdjustmentNoteHtml` prints: the title "Adjustment note"; note number; date of issue;
supplier legal name and ABN; customer name (and ABN when held); reason; the earlier document
adjusted; decrease net, GST and total; and the sentence that the GST is a decreasing adjustment.

R5. `prepareSingleSupplyBas` returns `missingAdjustmentNotes`: each decrease whose entry is dated in
the period (the four sources, same period rule as `variations`, `finalInvoices`, `cancellations`)
with GST greater than $75.00 and no `app.adjustment_note` row, as at preparation time. Exactly
$75.00 is not flagged (s 29-80 "or less"). Notes may still be issued for decreases within $75.

## Consequences

### Good
- Each decrease can be supported by a numbered, dated, immutable note; BAS preparation shows the
  ones that are not.
- No golden, posting path or existing fixture changes.

### Bad / accepted trade-offs
- The flag is advisory; lodging with an open flag is the preparer's call until primary law is read.
- The supplier and customer details are read at render time, as for invoices.

### Follow-ups
- T-0406: email delivery and stored PDF rendition of credit and adjustment notes.
- T-0407: read s 29-20(3)/29-75/29-80 and GSTR 2013/2; decide whether the supplier's own decrease
  must wait for the note.
- T-0206 already carries the variation-after-tax-invoice duty; it issues through `issueAdjustmentNote`.

## Compliance and verification

| Check | Where | Gate |
|---|---|---|
| Decrease > $75 without a note is flagged; with a note, or ≤ $75, it is not (all four sources) | `packages/modules/ar/src/adjustment-notes.db.test.ts` | `pnpm test:db` |
| Number from the credit-note series, idempotent, NO_DECREASE refusals burn no number, outbox event | same file | `pnpm test:db` |
| Row immutable, RLS forced, cross-tenant isolation | same file + `packages/db/src/testing/cross-tenant.ts` suite | `pnpm test:db` |
| Rendered note carries every particular | `packages/modules/documents/src/adjustment-note-html.test.ts`, `tests/e2e/documents/adjustment-note-pdf.spec.ts` | `pnpm test`, Playwright |

## Links
- Design: §3.8 row 4, §4.6, UC-04, UC-11
- Research: RQ-0243 (and RQ-0178 Q4, RQ-0184 Q5)
- Decision log: DL-1495 … DL-1499
- Related ADRs: ADR-0089, ADR-0124, ADR-0125, ADR-0136

## Amendment A1 (2026-12-15, T-0407): the supplier must hold the note at lodgement (R6)

Accepted by claude under the standing accounting delegation (DL-0263). Research: RQ-0245.
Decisions: DL-1544 and DL-1545. The rules above are not edited. This amendment supersedes only the
"advisory" consequence of R5 and the trade-off "lodging with an open flag is the preparer's call
until primary law is read".

**R6.** A decreasing adjustment from one of the four sources, with GST over $75.00, belongs to the
BAS of the period of its entry date only if the supplier holds an adjustment note for it when that
BAS is lodged. Otherwise it belongs to the first BAS lodged while the note is held. Sources:
GSTR 2013/2, the Commissioner's explanatory statement, GSTR 2000/29 and the ATO adjustment-notes
page, all read as extracts in RQ-0245. The journal entries do not change: GP-044a/c, GP-044d,
GP-045c and GP-057b stay as Approved and record the event on its date. R6 is a rule for presenting
the BAS only, so no golden is superseded.

**Until lodgement is recorded (T-0419), and R6 is applied to the labels (T-0427):**
- the prepared labels still include the unheld decreases;
- the ADJUSTMENT_NOTES_NOT_HELD lodgement warning (DL-1528) gives the totals to add back;
- the warning says the supplier must hold the note when it lodges, and that the amounts go to "the
  first BAS you lodge while you hold the note" (DL-1545, test in
  `adjustment-notes-review.db.test.ts`).

**T-0427 then:**
- excludes from a period's labels each decrease whose note was not held at that period's lodgement;
- carries it into the first later BAS lodged while the note is held, listed with its source period;
- shows a reconciliation line between the GST control account and 1A.

R5's flag stays. It is the list of decreases that R6 will move.

## Amendment A2 (2026-12-15, T-0419 and T-0420): held as at lodgement; the BAS lodgement record and route

Accepted by claude under the standing accounting delegation (DL-0263). Research: RQ-0247.
Decisions: DL-1561 to DL-1564. The rules above and amendment A1 are not edited. This amendment
supersedes only R5's phrase "as at preparation time" for a period whose lodgement is recorded
(review finding m7 of T-0293).

**R7.** `app.bas_lodgement` (migration 0109; 0108 is T-0402's) records one
lodged BAS per company and period: period, lodgement day (after the period end, not later than
today in the company's report time zone), optional reference, who recorded it and when. It is
immutable, tenant-owned (RLS ENABLE + FORCE), `lf_app` SELECT and INSERT only, and not a ledger
table. The tax module's `recordBasLodgement` replays a repeat with the same day and refuses
ALREADY_LODGED (another day) and PERIOD_OVERLAPS_LODGEMENT (an overlapping different period).

**R8.** For a period with a recorded lodgement, an adjustment note is held for that BAS only when it
was recorded (`adjustment_note.created_at`, as a day in the company's report time zone) on or before
the lodgement day. Its printed issue date (T-0414's window, unchanged) does not decide it, nor does
the as-at date. `prepareSingleSupplyBas` returns `lodgement` and `heldOn`; the warning carries
`lodgedOn` and names the lodgement. A period without a lodgement keeps the as-at test of DL-1526.

**R9.** The preparation and the warnings are available where a BAS is prepared: the read-only route
`GET /tax/bas/single-supply` (`tax.read`), `POST /tax/bas/lodgements` (`tax.bas.prepare`,
Idempotency-Key, audited) and the Reports screen "BAS preparation", which shows each lodgement
warning beside the labels with its totals and the listed decreases.

Journals and goldens are unchanged. T-0427 applies R6 to the labels using R7's record.

| Check | Where | Gate |
|---|---|---|
| Lodgement recorded once, replay, refusals, immutable, cross-tenant | `packages/modules/tax/src/bas-lodgement.db.test.ts`, `packages/db/src/rls.db.test.ts` | `pnpm test:db` |
| A backdated note recorded after lodgement does not clear the lodged period | `packages/modules/ar/src/adjustment-notes-lodgement.db.test.ts` | `pnpm test:db` |
| Route returns the warnings; permission, idempotency, tenant isolation | `apps/api/src/tax/bas.db.test.ts` | `pnpm test:db` |
| Screen shows the warnings at 1440 and 390, axe clean | `tests/e2e/web/bas-preparation.spec.ts` | Playwright |

## Amendment A3 (2026-12-21, T-0427): R6 applied to the prepared labels

Accepted by claude under the standing accounting delegation (DL-0263). Research: RQ-0253.
Decisions: DL-1616 to DL-1618. The rules above and amendments A1 and A2 are not edited. This
amendment replaces A1's interim list "Until lodgement is recorded (T-0419), and R6 is applied to
the labels (T-0427)": the prepared labels no longer include the unheld decreases.

**R10.** `prepareSingleSupplyBas` leaves each decrease in `missingAdjustmentNotes` out of the
period. The amount left out is its journal entry's own label contribution (`basLabels` with
`entryIds`), so under `ato_adjustment` the move is at 1B (GP-058). It carries a decrease into
period P when four things are true: the decrease's own period is lodged and the note was not held
then (R8); P starts after the own period ends; the note is held for P (R8); and no other lodged BAS
after the own period held the note first in lodgement order. For a P not yet lodged, any lodged
BAS counts as first. `raw` stays the ledger query. `reportedRaw` = raw − `excludedLabels` +
`carriedInLabels`, and `labels`/`moves` present it. `carriedIn` lists each carried decrease with
its source period and that period's lodgement day. `gstReconciliation` reconciles the GST
collected control movement to the reported 1A and lists the moved decreases. The route returns
`carried_in`, `carried_in_total` and `gst_reconciliation`. The BAS preparation screen shows them.
The ADJUSTMENT_NOTES_NOT_HELD warning says the figures leave the decreases out.

Journals and goldens are unchanged.

| Check | Where | Gate |
|---|---|---|
| Exclude, carry in, $75.00 never moved, lodged period stable, held before lodgement stays, reconciliation | `packages/modules/ar/src/bas-r6-labels.db.test.ts` | `pnpm test:db` |
| T-0218 presentation asserted once the note is held (DL-1618) | `packages/modules/ar/src/single-supply-bas.db.test.ts` | `pnpm test:db` |
| Route returns the carry-in and the reconciliation | `apps/api/src/tax/bas.db.test.ts` | `pnpm test:db` |
| Screen shows carried-in decreases and the reconciliation at 1440 and 390, axe clean | `tests/e2e/web/bas-r6-labels.spec.ts` | Playwright |

## Amendment A4 (2026-12-21, T-0457): carry-forward decided from what each lodged BAS reported

Accepted by claude under the standing accounting delegation (DL-0263). Research: RQ-0254.
Decisions: DL-1633 to DL-1636. Review: T-0427 accounting review M1 (DL-1625). The rules above and
amendments A1 to A3 are not edited. This amendment supersedes only the part of R10 that decides
carry-forward by recomputing from lodgement days, for lodgements that have a snapshot.

**R11.** `app.bas_lodgement_snapshot` (migration 0116, with `_label` and `_decrease`) stores what a
lodged BAS reported. `recordLodgedBas` (ar) records the lodgement (R7) and, in the same transaction,
an `at_lodgement` snapshot: the reported labels (`reportedRaw`) and each decrease with GST over $75
of its own period (`claimed_in_period` when the note was held, `excluded` otherwise) and each
carried in (`carried_in`). For a lodgement recorded without a snapshot (before T-0457, or through
the tax module alone), `confirmLodgedBasDecreases` stores a `preparer_confirmed` snapshot of the
decreases the preparer says that BAS claimed, without labels. Snapshots are immutable,
tenant-owned (RLS ENABLE + FORCE), `lf_app` SELECT and INSERT only, and not ledger tables. A
decrease is claimed (`claimed_in_period` or `carried_in`) by at most one snapshot per company; the
database refuses a second claim.

**R12.** Carry-forward: a lodged BAS with a snapshot carries exactly the decreases its snapshot
claims `carried_in`, and leaves out its missing-note decreases except those it claimed in period.
Otherwise a decrease of an earlier lodged period is carried into P when its own period left it out
(its snapshot lists it `excluded`, or, with no listing there, the note was not held at that
lodgement, R8), the note is held for P (R8), **no snapshot claims it**, and no lodgement *without* a
snapshot after its own period held the note first in lodgement order (R10, kept for those).

**R13.** Warnings, never refusals (`lodgedBasWarnings`, returned by the preparation and by
`recordLodgedBas`): LODGED_ATTRIBUTION_DIFFERS when the BAS the law attributes a decrease to (its own
if the note was held at its lodgement, else the first lodged after it while held) differs from the
snapshot that claims it, shown on the own, attributed and claiming periods with the amount and the
ATO correcting-GST-errors route (credit error: later BAS within the 4-year period of review; debit
error: time and value limits, else revise); LODGEMENT_RECORDED_LATE when a later period's lodgement
was recorded first (and whether it is backdated); EARLIER_PERIOD_NOT_LODGED for decreases over $75
in periods with no lodgement record before the latest lodged BAS; LODGEMENT_NEEDS_CONFIRMATION for a
lodgement without a snapshot. `POST /tax/bas/lodgements` returns `snapshot` and `warnings`;
`POST /tax/bas/lodgements/:id/confirmation` (tax.bas.prepare, Idempotency-Key, audited) records a
confirmation. The BAS preparation screen shows the warnings and the confirmation form.

Journals and goldens are unchanged. Known limitation (T-0464): a late record snapshots the
preparation as it stands when recorded, which may differ from the figures actually lodged.

| Check | Where | Gate |
|---|---|---|
| Snapshot stored, one claim, immutable; carry from snapshots; late record warns and loses nothing; missing records; confirmation | `packages/modules/ar/src/bas-lodged-snapshot.db.test.ts` | `pnpm test:db` |
| Cross-tenant isolation of the three tables | `packages/db/src/rls.db.test.ts` (generated) | `pnpm test:db` |
| Routes: snapshot and warnings; confirmation 201/200/409/422/404/403/400, audited | `apps/api/src/tax/bas.db.test.ts` | `pnpm test:db` |
| Screen at 1440 and 390, axe clean | `tests/e2e/web/bas-lodged-snapshot.spec.ts` | Playwright |

## Amendment A5 (2026-12-23, T-0457 review fixes): warnings for unrecorded periods, credit-error corrections, record-time "held", and a consistent snapshot

Status: Accepted under the standing delegations (accounting DL-0263; security DL-0691), on the
findings of the independent accounting review 1 and security review 1 of T-0457
(`.agent/evidence/T-0457/accounting-review-1.md`, `security-review-1.md`), which both re-review.
Decisions DL-1663..DL-1668. A4 is unchanged; A5 adds to R8, R11–R13.

**R8 (addition).** For a lodged BAS, a note recorded after the lodgement *record* was not held when
that BAS was lodged, even on the lodgement day (the lodgement happened before it was recorded). A
snapshotted BAS keeps the treatment it stored for its own decreases (left out stays left out,
claimed stays claimed) for its labels and for attribution; a decrease it does not list follows R8.

**R13 (additions).**
- CARRIED_PAST_UNRECORDED_PERIOD: a decrease carried into P whose own period and P are separated
  by BAS periods with no lodgement record warns on P, before and after it is lodged, naming those
  periods: a BAS lodged for one of them may already have claimed it (a double claim underpays GST).
- EARLIER_PERIOD_NOT_LODGED no longer needs a later recorded lodgement: every decrease over $75
  dated before P in a period with no lodgement record, and not claimed by any snapshot, warns on P,
  grouped by period. Periods with no such decrease are never named, so a company that starts
  recording mid-year is not warned about empty periods.
- CARRY_ASSUMED_BY_UNCONFIRMED: a decrease that P would carry but for a lodgement recorded without a
  snapshot that R10 assumes claimed it warns on P, naming that lodgement to confirm.
- LODGED_ATTRIBUTION_DIFFERS: when the attributed BAS was lodged first and did not claim the
  decrease, and a later BAS claimed it, the later claim is described as correcting a credit error
  of the attributed BAS ("no further action except records") on all three pages, not as a possible
  debit error. The debit-error text names the exclusion for recklessness or intentional disregard.
- Periods are derived from the BAS frequency in force (monthly: calendar month; quarterly:
  calendar quarter; annual: 1 July to 30 June); warnings carry them as `periods`, and the screen
  links each one. A lodged BAS says its stored figures are LedgerForce's preparation when the
  lodgement was recorded and may differ from what was lodged, and flags a record made after the
  lodgement day; the lodgement form says the preparation is stored permanently.

**R11 (additions, security).**
- Consistent snapshot: recording (`recordLodgedBas`, `confirmLodgedBasDecreases`, the tax module's
  `recordBasLodgement`) holds the company's lodgement lock in EXCLUSIVE mode before anything is
  read; every journal post and reversal (posting engine) and every adjustment note holds the same
  lock in SHARE mode until commit (the BAS recording fence). Every statement of a recording
  therefore sees one ledger. Each decrease's treatment comes from the "note held" flag read in the
  same statement, never from absence. REPEATABLE READ was not used: the posting engine and guards
  are written for READ COMMITTED, and the request transaction is already open.
- The preparation runs once while recording.
- Migration 0117: company-inclusive foreign keys (snapshot → lodgement, decrease → snapshot and
  journal entry); a trigger checks that a snapshot decrease is a real decrease of the company (the
  source id is polymorphic); one claim per decrease per tenant; a snapshot declares its row counts,
  no row can be added beyond them, and a deferred check at commit requires exactly that many.
- A confirmation is idempotent: the claimed list is a set, and the replay check runs under the lock.

Release conditions carded, not built here: T-0464 (enter the lodged labels; record a revised BAS
that releases a claim, review M4), T-0465 (show the stored labels on a lodged period and warn on
differences, review M1), T-0475 (stored labels in lodged form, whole dollars, review M2; G-label
movement for error corrections, m2; cash basis and `ato_adjustment` notice, m4), T-0476 (batch the
per-contract query loop, security L3).

| Check | Where | Gate |
|---|---|---|
| C1, C2 (incl. mid-year start), M6, M5, M7; fence race on two connections (both windows); one preparation; database guards of 0117 | `packages/modules/ar/src/bas-lodged-review.db.test.ts` | `pnpm test:db` |
| No posting commits while a BAS is recorded; posts do not wait for each other | `packages/ledger/src/bas-recording-fence.db.test.ts` | `pnpm test:db` |
| Warnings with `periods` in the API; confirmation 201+200 concurrently, set replay, 400 unknown source | `apps/api/src/tax/bas.db.test.ts` (SS-PLAT-474) | `pnpm test:db` |
| Screen at 1440 and 390, axe clean | `tests/e2e/web/bas-lodged-review.spec.ts` | Playwright |

## Amendment A6 (2026-12-23, T-0457 re-review fixes): gaps by day coverage; corrections only when the records support them

Status: Accepted under the standing delegations (accounting DL-0263; security DL-0691), on the
findings of the independent accounting re-review 2 and security re-review 2 of T-0457
(`.agent/evidence/T-0457/accounting-review-2.md`, `security-review-2.md`). Decisions DL-1672..DL-1674.
A5 is not edited: A6 supersedes two of its rules and adds to R10, R11 and R13.

**Supersedes A5 "Periods are derived from the BAS frequency in force".** A gap between two BASs is
any day that no recorded lodgement covers, whatever the frequency setting: BAS periods need not
line up with it (a quarterly company can prepare and record a month, and a frequency can start on
the first of any month). CARRIED_PAST_UNRECORDED_PERIOD warns when any day from the day after the
decrease's own lodged period to the day before P is uncovered. EARLIER_PERIOD_NOT_LODGED names each
decrease's uncovered days. The frequency only describes uncovered days, by cutting them at the
nominal period boundaries (calendar month, calendar quarter, 1 July to 30 June; calendar month
without a setting); a named range never contains a covered day or a day of P. The rule is a pure
function (`packages/modules/ar/src/bas-coverage.ts`) checked by a fast-check property against a
day-by-day oracle.

**Supersedes A5's credit-error rule (LODGED_ATTRIBUTION_DIFFERS).** LedgerForce knows what was
recorded, not what was lodged. The later claim is described as correcting a credit error of the
attributed BAS ("Nothing to correct: no further action except records") only when (a) the
attributed BAS's lodgement was recorded before the claiming BAS's snapshot, or the preparer
confirmed the attributed BAS's claims, and (b) lodgement records cover every day from the
decrease's own period to the claiming BAS. Otherwise all three pages say that LedgerForce has no
record of a claim in the attributed BAS but cannot rely on that (and why), ask the preparer to
check that BAS as lodged, and say that a decrease claimed in two BASs is a debit error. Other
statements about what a BAS claimed say "by its lodgement record".

**R13 (additions).**
- A decrease left out by a confirmed record although its note was held when the BAS was lodged is
  attributed to that BAS (a credit error), and is not listed as lacking a note (r1). It stays out of
  the labels and is carried.
- A decrease that a confirmed record says was claimed before its note was held is returned as
  `claimedBeforeNoteHeld` (API `claimed_before_note_held`); the page says so instead of "every
  decrease ... has its adjustment note held" (r2).
- CARRY_ASSUMED_BY_UNCONFIRMED also covers a decrease whose own lodgement, recorded without a
  snapshot, is assumed to have claimed it because its note was held (R10), on the next BAS only
  (no lodgement recorded between its period and P) (r3).

**Two inferences, stated (T-0428 must confirm both from the primary text).**
1. A decreasing adjustment not claimed in the BAS it was attributable to is treated as a **credit
   error**, corrected by claiming it in a later BAS within the period of review. RQ-0254 S3 says
   that claiming later a GST *credit* one failed to claim is not itself a credit error (credits
   have their own 4-year entitlement rule); a decreasing adjustment is not a credit, and ATO's
   credit-error definition (S1: an error that led to reporting or paying too much GST) fits it, but
   this is our reading of search extracts.
2. A note recorded after the lodgement **record** was not held when that BAS was lodged, even on the
   lodgement day (A5 R8). The record is the only time LedgerForce knows; a lodgement recorded days
   late can still count a note recorded on the lodgement day after lodging (flagged on the page;
   T-0464 lets the preparer correct it).

**R11 (additions, security).**
- A replayed recording (same period and lodgement day) or confirmation (same claimed set) writes
  nothing and answers before taking the exclusive lock, so a repeated request never holds the
  company's postings; the replay check is repeated under the lock for requests that race (201 and
  200 as before).
- Allocations and allocation reversals hold the fence in SHARE mode (cash-basis labels read them),
  taken before any idempotency or open-item lock. `account_system_role` changes are not fenced
  (T-0482).
- Migration 0117 validated its foreign keys as `lf_migrator` under FORCE RLS, which sees no rows,
  so rows stored under 0116 were not checked. 0116 and 0117 are not edited; any database that ran
  0116 before 0117 needs the superuser check in DL-1674.

Release conditions: T-0475's now include m4 (cash-basis and `ato_adjustment` notice); T-0464 gains
the late-record limit; T-0481 (default BAS period by frequency) and T-0482 (fence `account_system_role`)
are carded; T-0476 covers replays, confirmations and the per-final-invoice and per-decrease queries.

| Check | Where | Gate |
|---|---|---|
| Day coverage against a day-by-day oracle (fast-check, 400 runs each) and F3, F5, F6, F7 | `packages/modules/ar/src/bas-coverage.test.ts` | `pnpm test` |
| F3, F5, F6, F7; R2 wrong-order double claim; r1, r2, r3, r4; replay finishes while the fence is held | `packages/modules/ar/src/bas-lodged-rereview.db.test.ts` | `pnpm test:db` |
| Allocation waits for a recorder and holds no other lock while it waits | `packages/ledger/src/subledger.allocation.db.test.ts` (SS-PLAT-479) | `pnpm test:db` |
| Misaligned range and `claimed_before_note_held` in the API | `apps/api/src/tax/bas.db.test.ts` (SS-PLAT-474, 476) | `pnpm test:db` |
| Screen at 1440 and 390, axe clean | `tests/e2e/web/bas-lodged-review.spec.ts` (SS-PLAT-476, 477) | Playwright |

## Amendment A7 (2026-12-23, T-0457 re-review 3): later days without a record; overlapping preparations; what the records cannot show

A6 is not edited. A7 adds two warnings, tightens two A6 rules and states what LedgerForce cannot
know from its records. Accounting re-review 3: `.agent/evidence/T-0457/accounting-review-3.md`.
DL-1675, DL-1676.

**R14 (S1, LATER_PERIOD_NOT_RECORDED).** A decrease carried into the BAS being prepared may already
have been claimed by a *later* BAS that was lodged but not recorded. Example: July recorded without
the decrease; the note is issued; September is lodged claiming it and not recorded; August is then
prepared late and claims it again. When the preparation carries any decrease in, it warns and names
the days after its end that no lodgement record covers and that either
- lie in a calendar month that had ended on the preparation date (`asAt`; for an unlodged period
  the day it is prepared, for a recording the day recorded), or
- lie before the start of a later recorded lodgement.

A calendar month, not the frequency's period, decides "ended": a BAS range need not follow the
setting, so a quarterly company can lodge October as a month (found by the model test, M1 below).
The most recent ended period prepared on time names nothing: preparing September on 10 October
gives no warning, because October has not ended. The days are described by the frequency, as every
uncovered range is. `laterGapPeriods` in `bas-coverage.ts`, checked against a day-by-day oracle.

**R15 (S2, PERIOD_OVERLAPS_LODGEMENT on the preparation).** When any day of the BAS being prepared is
in a different recorded lodgement (July recorded; July to September prepared), the preparation warns
with the overlapping days and the recorded period. Recording such a BAS was already refused; the
warning comes before the preparer can lodge it. The same period is not an overlap (it is the lodged
BAS itself).

**R16 (tightened).** (s1) A confirmed lodgement counts as recorded in order for a decrease only if the
confirmation lists that decrease; otherwise the page gives the cautious "no record of a claim" text.
(s2) The "next BAS" of r3 ignores a lodgement recorded without a snapshot. (s4) The cautious text ends
with a short sentence on the ATO limits instead of the full general paragraph.

**What the records cannot show (not warned, stated here).**
1. *A BAS lodged over days of the BAS being prepared and never recorded.* LedgerForce has no trace
   of it, so it cannot tell that a decrease the preparation claims was claimed there, or that a
   decrease it leaves out was left out there too. R14 names unrecorded later days that have ended,
   which covers a later BAS; it cannot name an overlap that nothing records.
2. *A record whose figures differ from what was lodged.* When a BAS is recorded after something
   changed between lodging and recording (a note issued, or an earlier period recorded first: the
   review's S3), the stored claims are LedgerForce's preparation at recording time, not the lodged
   BAS. Later preparations follow the stored claims. The page says the stored figures may differ;
   T-0464 (a release condition) lets the preparer enter what was lodged.
3. *Order within one day.* A note and a lodgement on the same day are ordered by `created_at`; a
   lodgement recorded later than the real lodgement can count a note recorded after the real
   lodgement (A6 R10 point 2, T-0464).

**Model-based check (SS-PLAT-482).** `bas-history.model.prop.db.test.ts` generates short histories
of one company: decreases, notes, periods lodged or not, recorded or not, in any order, preparations,
and frequency settings that change during the year. It keeps the truth (what each lodged BAS claimed:
what LedgerForce prepared when it was lodged) apart from what LedgerForce is told, and asserts on
every preparation: (A) a decrease claimed here that a lodged BAS already claimed has a warning about
it; (B) a decrease left out here that no lodged BAS claimed and that belongs here has a warning about
it; (C) a history recorded on time and in order warns nothing. Histories that reach case 1 or 2
above are counted (`unknowable`, `diverged`) and not asserted. The decision logic is SQL inside the
preparation, so the property runs against the database; the pure day-coverage rules have their own
properties. Removing the C1, R1 or S1 fix makes the property fail
(`.agent/evidence/T-0457/mutation-check-model.txt`). It found one further silent case, fixed in R14:

- M1: quarterly setting; July recorded without a decrease; the note issued; October lodged as a month
  claiming it and not recorded; August to September prepared on 1 November claimed it again with no
  warning, because the quarter containing October had not ended.

| Check | Where | Gate |
|---|---|---|
| Later uncovered days against a day-by-day oracle (300 runs); s3 boundary examples | `packages/modules/ar/src/bas-coverage.test.ts` | `pnpm test` |
| S1, S2, s1+s4, s2 | `packages/modules/ar/src/bas-lodged-rereview3.db.test.ts` (SS-PLAT-480, 481) | `pnpm test:db` |
| Model-based property (A), (B), (C); C1, R1, S1, M1 as fixed histories | `packages/modules/ar/src/bas-history.model.prop.db.test.ts` (SS-PLAT-482) | `pnpm test:db` |
| Screen at 1440 and 390, axe clean | `tests/e2e/web/bas-lodged-review.spec.ts` (SS-PLAT-480, 481) | Playwright |

## Amendment A8 (2026-12-23, T-0457 re-review 4): stored claims that rest on later records

A7 is not edited. A8 supersedes A7 "What the records cannot show", point 2, and adds R17.
Accounting re-review 4: `.agent/evidence/T-0457/accounting-review-4.md`. DL-1678..DL-1680.

**A7 point 2 superseded.** A7 said a record whose figures differ from what was lodged cannot be
seen from the records. That is false when the lodgement is recorded after its lodgement day: the
records then show which claims could not have been made on the lodgement day (re-review 4 T1).
Point 2 now reads: *a record made on the lodgement day can include something recorded that day
after the BAS was lodged; LedgerForce cannot tell the order within a day* (with A7 point 3, the
same-day case). Everything else in A7 stands.

**R17 (T1, STORED_CLAIM_AFTER_LODGEMENT_DAY).** A lodgement recorded on a later day than its
lodgement day stores what LedgerForce prepared when it was recorded. For each such lodgement with
a snapshot stored at lodgement (a preparer's confirmation states what was lodged and is not
replayed), LedgerForce replays its lodgement day: it prepares the period as not lodged, knowing
only the lodgement records, snapshots and adjustment notes recorded, and the journal entries
posted (by the time their source row, which is written with the posting, was recorded),
before the end of the lodgement day (report time zone). Where the stored claims differ
from the replay, it warns:
- a decrease stored as claimed that the replay does not claim (the reviewer's example: July and
  August recorded in one batch on 23 December; August is stored as claiming the July decrease,
  but July was recorded only after August was lodged): if the BAS as lodged did not claim it, it
  has never been claimed (GST overpaid, a credit error);
- a decrease stored as left out that the replay claims (an earlier BAS recorded in the same batch
  took the carry): if the BAS as lodged claimed it, a later claim is a debit error.

The warning names the decrease, the BAS, its lodgement and recording days, and the later records
it rests on (lodgements recorded or confirmed after the lodgement day; the decrease's own record if
after it). It appears on the BAS's own page; on the next BAS not yet lodged (no BAS with a
snapshot lodged after that record lies in between, as r3 limits its warning); and on any BAS not
yet lodged that carries the decrease. Postings and notes:
- A note recorded after the lodgement day was already never held at that lodgement (A5 R8, A6
  R10 point 2), so a stored claim cannot rest on one.
- A decrease's note follows its posting, so a decrease posted after the lodgement day cannot be
  stored as claimed by that lodgement either; the replay checks postings anyway.
- Labels posted after the lodgement day and before recording are in the stored labels: that
  difference is T-0465's (changes after lodgement), a release condition.
T-0464 is still needed to correct the record.

**R16 (additions, t1, t2).** LATER_PERIOD_NOT_RECORDED on a BAS already lodged says to record the
later lodgement and check both BASs as lodged, not "before you lodge" or "leave it out". Days in a
quarterly or annual period of the setting that has not ended are said to matter only if a BAS was
lodged for some of them on their own (for example a monthly BAS).

**Screen (release conditions added by re-review 4, done here).** The BAS page says LedgerForce
knows only the lodgements recorded in it. The recording form says what to do when the lodged
figures differ, until T-0464 is done: record the lodgement anyway on the day it was lodged, keep
the BAS as lodged, correct the difference with the ATO, and expect later BASs to assume the
stored figures.

**Model test on true days (SS-PLAT-484).** The model test now plays histories on their true days:
decrease records, notes and lodgement records are moved to the simulated moment (test database only), lodgements
are recorded with their true lodgement day, and batches of late records are generated. Assertions
are strict: the warning must list the decrease and name a BAS that claimed it (A), or its own days
or the BAS stored as claiming it (B), and must not say "Nothing to correct"; a record that differs
visibly warns on its own page (R). Only two kinds of history are excluded: a preparation over days
of a lodgement never recorded (A7 case 1) and a record that differs for a same-day reason (point 2
above). A preparation over days of a recorded lodgement must not be lodged at all: only its
S2 warning is asserted there. Removing R17 or making S1 name wrong dates fails it, as do the C1, R1 and S1 removals
(`.agent/evidence/T-0457/mutation-check-4.txt`).

| Check | Where | Gate |
|---|---|---|
| T1 batch, reverse, controls; t1, t2 | `packages/modules/ar/src/bas-lodged-rereview4.db.test.ts` (SS-PLAT-483, 485) | `pnpm test:db` |
| Model on true days; T1 as a fixed history | `packages/modules/ar/src/bas-history.model.prop.db.test.ts` (SS-PLAT-482, 484) | `pnpm test:db` |
| Screen at 1440 and 390, axe clean | `tests/e2e/web/bas-lodged-review.spec.ts` (SS-PLAT-483, 485) | Playwright |

**Note to A7 and A8 (accounting re-review 5, PASS, 2026-12-23, DL-1699).** Both amendments are
accepted under the DL-0263 delegation, A7 as superseded in part by A8, with these corrections:
1. R17, earlier BAS: an unlodged BAS whose period is before the claiming BAS is not warned. Under
   R10 the decrease belongs to the first BAS lodged while the note was held (the claiming BAS), so a
   missed claim is corrected in a later period, where the warning does show. T-0488 adds the warning
   there too.
2. R17, later BASs: once the next BAS has shown the warning and is recorded, BASs after it are
   silent, although the decrease may still be unclaimed. The warning stays on the claiming BAS's own
   page. T-0464 will let the preparer settle it and keep it on later BASs until then.
3. Model test: "only two kinds of history are excluded" is too strong. Checks (A) and (B) are also not
   asserted for a decrease already warned about once, nor over days of a recorded lodgement. Check
   (B) names the wrong BAS for period orders with a gap (point 1), which it rarely generates; T-0488
   corrects it.

## Amendment A9 (2026-12-23, T-0488): a BAS between the decrease and the claiming BAS; warning and form text; replay cost

Status: **Accepted** (category accounting, DL-0263 delegation; DL-1704..DL-1710, DL-1742, DL-1747, DL-1755). Source:
accounting re-review 5 of T-0457 (`.agent/evidence/T-0457/accounting-review-5.md`, U1 to U4 and
"not verified: speed"), and accounting review 1 of T-0488
(`.agent/evidence/T-0488/accounting-review-1.md`, V1 to V4) and its re-review 1
(`.agent/evidence/T-0488/accounting-review-2.md`, W1 to W5) and re-review 2
(`.agent/evidence/T-0488/accounting-review-3.md`, X1 to X9), which corrected the warning text below
before this amendment reached `main`.

**R17 (addition, U1).** A lodgement recorded after its lodgement day for a period *after* the BAS
being prepared is also replayed. When it is stored as claiming a decrease dated before the BAS
being prepared, that BAS (not yet lodged) lies between the decrease's own period and the claiming
BAS. Under R10 the decrease belongs to the first BAS lodged while its note was held (the claiming
BAS), so it is not claimed in the BAS in between either way, and a missed claim is corrected in a
BAS after the claiming one. The BAS in between now shows STORED_CLAIM_AFTER_LODGEMENT_DAY naming
the claiming BAS and saying it is not claimed here either way. This corrects point 1 of the note
to A7 and A8 (an earlier BAS prepared late gave no warning). Point 2 (BASs after the next are
silent once it is recorded) stands until T-0464.

**Warning text (U3, U4; corrected by review V1 to V3, DL-1709, re-review 1, DL-1742, and
re-review 2, DL-1747).** STORED_CLAIM_AFTER_LODGEMENT_DAY, headed "Check a BAS that was recorded
late", has four parts: the consequence and the amount; which decrease it is for; what to do; and,
after "Why:", the one record that matters. Calendar months are written "August 2026".

*The decrease* is identified by its contract reference and date, "the RH-1 decrease of 20 Jul
2026", and then called "this decrease" (X1): a contract reference names the contract, and one
contract can have two decreases, one claimed and one not. A reference is not unique either (two
contracts may share it), and two decreases can share reference, date and GST (re-review 3 Y1,
DL-1755). So when the company has more than one decrease with that reference on that day, each is
named by its adjustment note number, which is unique per company and printed on the note: "the
RH-1 decrease of 20 Jul 2026 (adjustment note CN-000002)". Only a decrease with no note is named by
its GST instead ("with GST of $85.01"). Several decreases are listed "RH-1 decrease of 20 Jul 2026,
$75.01; RH-2 decrease of 22 Jul 2026, $75.01" (the GST is not repeated when the name carries it).

*Never claimed* (one decrease; the reviewer's text, re-review 2):
"GST of $75.01 may never have been claimed (GST overpaid, a credit error). It is for the RH-1
decrease of 20 Jul 2026. Check the BAS for August 2026 as lodged. If neither that BAS nor any other
has claimed this decrease, add $75.01 to 1B on this BAS and keep a note. Claim it once only. Why:
the BAS for August 2026 was lodged on 21 Sep 2026 and recorded on 2 Nov 2026. It is stored as
claiming this decrease, but LedgerForce would not have claimed it on the lodgement day, because the
BAS for July 2026 was not recorded until 2 Nov 2026."
- own page: "this BAS" for the BAS and "on your next BAS";
- a BAS in between: "It is not claimed in this BAS either way." ("They are" for several) before
  "Check", and "on a BAS for a later period than September 2026" (X4);
- several decreases: "For each decrease that neither that BAS nor any other has claimed, add its
  GST to 1B on this BAS and keep a note. Claim each once only.";
- the reason is the BAS of the decrease's own period ("was not recorded until" or "was not confirmed
  until"), else the decrease's own late posting, not every later record (X5).
The condition makes the text right when both BASs missed the decrease (add it once), when only the
BAS named claimed it, and when only another claimed it.

*Claimed twice* (one decrease): "GST of $75.01 may be claimed twice (GST underpaid, a debit error).
It is for the RH-1 decrease of 20 Jul 2026. Check the BAS for September 2026 as lodged. The BAS for
August 2026 is stored as claiming this decrease. If both BASs claimed it, correct the BAS for
September 2026 with the ATO: it was lodged later. If only one claimed it, nothing needs
correcting. If either claimed it, do not claim it again. Why: LedgerForce would have claimed this
decrease in the BAS for September 2026 on its lodgement day, 21 Oct 2026. It was left out when that
BAS was recorded on 2 Nov 2026, because the BAS for August 2026 was already recorded as claiming
it." The BAS to correct is named: the one lodged later (under R10 the decrease belongs to the first
BAS lodged while the note was held), whichever was lodged first; on a same-day tie, the BAS for the
later period ("both were lodged that day, and it is for the later period") (W1, X3). On its own page
it is named by its period with "(this BAS)". Where no other BAS stores the claim: "If it claimed
this decrease, leave it out of this BAS" (this BAS carries it) or "do not claim it again". With
several decreases: "If either BAS claimed a decrease, do not claim it again."; with two claiming
BASs, "the BAS for August 2026 and the BAS for September 2026 were already recorded as claiming
them" (re-review 3).

A form for one decrease runs to 130 words at most (the longest: claimed twice, both BASs lodged on
one day, seen from the next BAS, 129; a BAS in between, 122; several late records, 116, was 128
before X5); every one-decrease form is tested against that ceiling. A list of decreases has no
ceiling (134 to 166 words in the reviewer's probes): the action comes early and each decrease is
named with its GST (re-review 3, DL-1755). This supersedes the texts quoted under DL-1709 and
DL-1742.

ADJUSTMENT_NOTES_NOT_HELD now ends "LedgerForce carries them into that BAS's preparation, so do not
add them by hand." (re-review 1, check 1).

**The warning can repeat after a BAS that already made the claim (corrected by W5).** LedgerForce
stores what its own preparation claimed. A claim the preparer adds to a later BAS by hand is not
stored. The warning shows again on later BASs not yet lodged, and on the claiming BAS's own page,
until a BAS lodged on a later day than the late record is itself recorded with a snapshot; it
repeats when that BAS was lodged on the same day as the late record or is not yet recorded. The
condition and "once only" make following it again harmless. T-0464 ends the repetition: an entered
record that shows the claim settles the warning.

Dates are written ("21 Oct 2026"), not ISO.

**Recording form (U2).** The notice no longer says when to record or to "correct the difference".
It says to check the figures against the BAS lodged; if they differ, still record it with the day
it was lodged and keep a copy; then two cases: the lodged BAS was wrong (correct it with the ATO in
a later BAS or a revision) or right (nothing needs correcting, but check each later BAS, because
LedgerForce assumes the figures shown). This supersedes the A8 "Screen" paragraph's form text.

**Replay cost (AC-5).** Each preparation replays every lodgement recorded late. Measured for 60
late lodgements: median 1.6 s against 0.16 s recorded on time. The candidate query now marks a late
lodgement as able to differ only when its stored snapshot claims a decrease, or a decrease over the
limit, posted before the end of the lodgement day, had a note held then and is dated in that period
or in a period lodged and recorded by then (a superset of what the replay can claim). Other late
lodgements are not replayed. After: 0.12 to 0.30 s; worst case (a noted decrease in every period,
so all 60 replay) 0.5 s. A test keeps a 5 s ceiling.

**Model test (AC-2).** Catch-up histories also lodge with a gap (July then September, July then
October, and others). Check (B) is stated for them: when LedgerForce stores a later BAS as claiming
the decrease, the BAS in between must list it and name that later BAS. The A8 model paragraph's
"only two kinds of history are excluded" is corrected as the note to A7 and A8 says: (A) and (B)
are also not asserted for a decrease already warned about once, nor over days of a recorded
lodgement (only the S2 warning is). Review V4 (DL-1710): gap histories shaped like U1 are
generated with weight 2 of 11, and the property asserts at least one BAS in between per 20 runs
(`betweenClaims`), so the case cannot fall to zero unnoticed.

| Check | Where | Gate |
|---|---|---|
| U1 history, control, own-page text | `packages/modules/ar/src/bas-stored-claim-t0488.db.test.ts` (SS-PLAT-503, 504) | `pnpm test:db` |
| Review V1 to V3: the condition and "once only" on October, November (October recorded or not) and August; V2 correction | `packages/modules/ar/src/bas-stored-claim-review1-t0488.db.test.ts` (SS-PLAT-503, 504) | `pnpm test:db` |
| Re-review 1 W1 to W4: both lodgement orders by meaning, action first, word ceiling on every form, two decreases | `packages/modules/ar/src/bas-stored-claim-rereview1-t0488.db.test.ts` (SS-PLAT-503, 504) | `pnpm test:db` |
| Re-review 2 X1 to X6: one contract with two decreases, same-day GST, amount, later period, BAS to correct and same-day tie, one cause, ceiling | `packages/modules/ar/src/bas-stored-claim-rereview2-t0488.db.test.ts` (SS-PLAT-503, 504) | `pnpm test:db` |
| Form text; a BAS between, at 1440 and 390, axe clean | `tests/e2e/web/bas-lodged-review.spec.ts` (SS-PLAT-505, 506) | Playwright |
| 60 late lodgements, timing ceiling | `packages/modules/ar/src/bas-stored-claim-timing-t0488.db.test.ts` (SS-PLAT-507) | `pnpm test:db` |
| Model with gap orders; U1 as a fixed history | `packages/modules/ar/src/bas-history.model.prop.db.test.ts` (SS-PLAT-508) | `pnpm test:db` |

## Amendment A10 (2026-12-24, T-0464): what was actually lodged, revisions and corrections

Status: **Accepted** (category accounting, DL-0263 delegation; DL-1739, DL-1740, DL-1741).
Source: RQ-0257; the release conditions of T-0464 (T-0457 accounting review 1 M4 and M3,
re-review 2, re-review 3 S3, re-review 5 check 2; T-0488 review 1 item 5).

**Context.** The snapshot stored with a lodgement (A4 R11) is LedgerForce's preparation when the
lodgement is recorded. A late record, a BAS edited before lodging, a revision with the ATO, a
mistyped lodgement day or a wrong tick on the confirmation form leave the stored claims different
from what the ATO holds, and nothing could correct them: the snapshot is immutable and a second
lodgement of the period is ALREADY_LODGED.

**Decision.**
- R18. A lodged BAS has a record in versions. Version 0 is the 0116 snapshot (stored at lodgement
  or by the preparer's confirmation). Each later version is an append-only *lodgement statement*
  (migration `ar_bas_lodgement_statement`): `entered` (the BAS as lodged differs from the stored
  figures), `revision` (revised with the ATO; needs the revision day, on or after the lodgement day) or `correction` (the record
  was mistyped; may give the true lodgement day, after the period end and not in the future). Each
  carries a reason (1 to 500 characters), the labels as lodged and the decreases with GST over $75
  it claimed. Nothing stored is updated or deleted; the latest version is the *effective record*.
- R19. Everything that reads a lodgement reads the effective record: carry-forward (R10), notes held
  on the lodgement day (the effective lodgement day), the one-claim rule (a decrease is claimed by
  at most one effective record, checked at commit), the late-record checks and the replay of A8.
  A revision or entered record that leaves a decrease out releases it to the next BAS not yet
  lodged (the M4 example); an entered record saying September claimed nothing makes October carry
  the decrease (the S3 example).
- R20. STORED_CLAIM_AFTER_LODGEMENT_DAY replays only effective records stored at lodgement
  (`at_lodgement`). An entered, revised or corrected record is the preparer's statement of what was
  lodged and settles the warning. Until it is settled, the warning shows on every later BAS not yet
  lodged, not only the next one (re-review 5 check 2; A9 "the warning may repeat" ends here).
- R21. The same permission as recording a lodgement, `tax.bas.prepare`, records a statement
  (`POST /tax/bas/lodgements/:id/statements`, idempotent, audited); an auditor sees every version
  but no form. No security ADR is needed: who may record a lodgement does not change (RQ-0257 F4).
- R22. The page names a decrease in the statement form as the warnings do (A9, DL-1755): "the RH-1
  decrease of 20 Jul 2026", with its adjustment note when another decrease shares reference and
  date.

**Consequences.** Journals and goldens are unchanged: a statement changes what LedgerForce
believes the ATO holds, not the ledger. A statement cannot claim a decrease another effective
record claims (ALREADY_CLAIMED); the preparer first corrects the other record. Another module can
require a statement of the lodged figures by calling `recordLodgedBasStatement` after
`recordLodgedBas` in the same transaction, and can test for one with `lodgedBasSnapshot(...)
.origin` (`entered`, `revision` or `correction`) and `.history`.

| Covered by | Test | Command |
|---|---|---|
| Revision releases a claim; corrected lodgement day; wrong confirmation corrected | `packages/modules/ar/src/bas-lodged-statement.db.test.ts` (SS-PLAT-530) | `pnpm test:db` |
| Entered labels and claims; carry-forward follows them | same file (SS-PLAT-531) | `pnpm test:db` |
| Warning stays on every later BAS until settled; entered records settle it | same file (SS-PLAT-532) | `pnpm test:db` |
| Refusals, replay, immutability (even for the table owner) | same file (SS-PLAT-533) | `pnpm test:db` |
| Route, form, versions table; naming as the warnings | `apps/api/src/tax/bas.db.test.ts`, `tests/e2e/web/bas-lodged-statement.spec.ts` (SS-PLAT-534) | `pnpm test:api-db`, Playwright |
| Model with confirmations, entered records and revisions (to nothing or a partial set); warned decreases asserted on every later BAS, a common case | `packages/modules/ar/src/bas-history.model.prop.db.test.ts` (SS-PLAT-482) | `pnpm test:db` |

## Amendment A11 (2026-12-25, T-0464 accounting review 1): record what was really lodged, and warn until it is dealt with

Status: **Accepted** (category accounting, DL-0263 delegation; DL-1783, DL-1784, DL-1785).
Superseded in part by A13 (R23's label check, R24's order check, the minor 5 consequence).
Supersedes A10 where they differ: R19 (the one-claim rule), R20 (what settles the warning) and the
ALREADY_CLAIMED consequence. R18, R21 and R22 stand.
Source: T-0464 accounting review 1 (`.agent/evidence/T-0464/accounting-review-1.md`: B1, B2, M1 to
M6, minors 1 to 8); RQ-0257 (addendum: correction limits as open questions).

**Context.** Review 1 found that the statement form could not submit (B1: raw signed labels against
presented ones), that a later BAS's entered claim led to an unwarned second claim and an
unrecordable period (B2), that a statement could not record a real double claim (M4), and that
warnings were settled by unrelated statements or by prefilled ticks (M1 to M3).

**Rule.** The record says what was really lodged, even when that was wrong, and LedgerForce warns
until the error is dealt with. It never refuses the truth and never advises a false entry.

**Decision.**
- R19a (supersedes R19's one-claim rule). A record built from LedgerForce's own preparation
  (`at_lodgement`, `preparer_confirmed`) still claims a decrease no other effective record claims
  (checked at commit). A statement (`entered`, `revision`, `correction`) may claim a decrease
  another BAS's record claims: that is a recorded double claim. It warns on both BASs
  (DECREASE_CLAIMED_TWICE: claimed twice, GST under-paid by that amount; revise one with the ATO,
  or correct it on a later BAS where the ATO allows) until one is revised or corrected.
- R19b (B2). A decrease of a period that another BAS's effective record claims is believed: the
  preparation of that period leaves it out (CLAIMED_IN_ANOTHER_BAS, naming the BAS), and recording
  that period stores it as excluded. Where several records claim one decrease, every reader takes
  the first lodged as "the" claimer and DECREASE_CLAIMED_TWICE names the others.
- R20a (supersedes R20). A warning about a decrease is settled only by an explicit answer for that
  decrease: a statement row the preparer checked (`checked`), or a preparer confirmation (which
  answers every row), in the record of the BAS concerned, with the treatment the effective record
  still has. A prefilled tick left unchanged answers nothing (M3); an entered record that checks a
  decrease as not claimed settles it as a confirmation does (M2). STORED_CLAIM_AFTER_LODGEMENT_DAY
  applies to every lodgement whose record was stored at lodgement, whatever statements followed,
  and drops each decrease so answered. The order check of A6 uses when the claiming BAS first
  stored the claim, not its latest version (M1).
- R23 (B1, M5). Statements hold the labels as presented on the BAS (the page's 14 labels, G7 and G18
  included; whole dollars or dollars and cents; never negative), and only the labels given
  (`label_form = presented`). A statement without labels keeps an earlier statement's labels, never
  LedgerForce's prepared figures; with none, the labels are "Not recorded". Every version's labels
  are shown on the page (also to an auditor) and put in the audit entry. 1A or 1B a dollar or more
  away from LedgerForce's figures for the record's claims warns (STATEMENT_LABELS_DIFFER) and is
  not refused.
- R24 (M6). LedgerForce sends nothing to the ATO. A revision is recorded only with the preparer's
  confirmation that it was lodged with the ATO (`lodged_with_ato`), its revision day and an
  optional ATO reference. A correction keeps the revision day and cannot move the lodgement day
  past it (minor 1). A revision recorded after another but revised earlier warns
  (REVISIONS_OUT_OF_ORDER, minor 2).
- R25. The ATO's limits for correcting an error on a later BAS (the period, the value thresholds)
  are not built into LedgerForce: the sources could not be read (www.ato.gov.au refused). They are
  open questions for the registered agent in RQ-0257; the messages say "where the ATO allows".

**Consequences.** Journals and goldens are unchanged. The API has no ALREADY_CLAIMED for statements;
the preparer confirmation keeps it, with advice to enter a statement if both BASs claimed it. A
correction on a later BAS that adds back a wrong claim (a debit error corrected on a later BAS)
has no field of its own: the labels carry it and LedgerForce goes on treating the decrease as
claimed by the earlier BAS (minor 5, documented; a field for it would be a new card).

| Covered by | Test | Command |
|---|---|---|
| Presented labels, only those given, refusals of negatives and over cents, labels that differ warn | `packages/modules/ar/src/bas-lodged-statement-review.db.test.ts` (SS-PLAT-560) | `pnpm test:db` |
| B2 claim in another BAS believed and recorded as excluded; M4 double claim recorded and warned on both until revised | same file (SS-PLAT-561) | `pnpm test:db` |
| M1 first claim; M2/M3 explicit answers; M6 ATO confirmation; minors 1 and 2 | same file (SS-PLAT-562) | `pnpm test:db` |
| The form's 14 labels, answers, ATO confirmation over HTTP; audit entry with labels | `apps/api/src/tax/bas.db.test.ts` (SS-PLAT-560) | `pnpm test:api-db` |
| The page against the real API (no fake): form accepted, versions with labels, revision confirmation | `tests/e2e/web/bas-lodged-statement-real-api.spec.ts` (SS-PLAT-560, SS-PLAT-562) | Playwright |
| Model: statements record double claims and claims of earlier unrecorded periods; answers; twice invariant | `packages/modules/ar/src/bas-history.model.prop.db.test.ts` (SS-PLAT-482) | `pnpm test:db` |

## Amendment A13 (2026-12-27, T-0464 accounting re-review 2): a warning ends when its own remedy is followed

Status: **Accepted** (category accounting, DL-0263 delegation; DL-1807, DL-1808).
Supersedes A11 where they differ: R23's label check (1A and 1B one by one) and the minor 5
consequence ("no field of its own"); R24's order check. A11 R19a, R19b, R20a, R24 (the ATO
confirmation) and R25 stand. A12 is reserved for T-0465 (changes to a lodged period after
lodgement), which uses the correction table of this amendment.
Source: T-0464 accounting re-review 2 (`.agent/evidence/T-0464/accounting-review-2.md`: R1 to R4,
m1 to m6); RQ-0257 (correction limits stay open questions).

**Context.** Re-review 2 found warnings that accused a correct BAS (R1, R3), a correct remedy that
could not be recorded (R2, the A11 minor 5 consequence) and a warning that outlived its remedy
(R4).

**Rule.** A warning ends when its own remedy has been followed, and a correct BAS that followed
LedgerForce's advice never warns.

**Decision.**
- R23a (R1, m3; supersedes R23's check). STATEMENT_LABELS_DIFFER compares the GST entered as lodged,
  1A less 1B (a label not entered is nil), with LedgerForce's 1A less 1B for the record's claims
  plus the corrections of earlier BASs the record includes. A difference of a dollar or more warns
  with the amount and the direction (over-paid or under-paid), and both remedies: if the BAS as
  lodged was wrong, report that amount less GST (over-paid: a credit error) or more GST (under-paid:
  a debit error, where the ATO allows; ask the registered tax or BAS agent) on a later BAS and record
  it with that BAS, or revise this BAS and record the revision; if LedgerForce's figures are wrong,
  correct this record. The text says the G and W labels are not compared. A later BAS's label
  correction for this BAS settles the difference it covers.
- R26 (R2; supersedes A11's minor 5 consequence). A statement may include corrections of earlier
  lodged BASs of the company: `double_claim` (a decrease the earlier BAS's record claims, paid back
  with its GST) and `labels` (a GST difference of the earlier BAS's labels, signed: positive is more
  GST on this BAS). They are stored with that statement in `app.bas_lodgement_included_correction`
  (the statement declares how many; immutable; RLS; audited with the statement) and post nothing.
  A double claim is open while its claims less its paybacks are two or more. One table serves
  T-0465's changes to a lodged period too (item keys `entry:` and `allocation:`): one mechanism for
  "a later BAS dealt with an earlier BAS's GST".
- R27 (R3). Before any text tells the preparer to add or claim a decrease, it asks whether another
  effective record claims it (`claimersOf`, the one function every such text uses). If one does,
  nothing is to be added: a second claim is DECREASE_CLAIMED_TWICE, whose text names each claimer:
  "If the BAS for … did not claim it, correct its record."
- R24a (R4; supersedes R24's order check). REVISIONS_OUT_OF_ORDER warns only while the effective
  version is a revision with an earlier revision day than a revision recorded before it, and not
  confirmed by the preparer as the latest the ATO holds (`latest_confirmed`, revision only).
  Recording the later revision again, or this one again as the latest, ends it.
- R28 (m1, m2). A correction without `checked` or `corrections` keeps those of the version it
  corrects; only a correction keeps earlier labels when none are given (an entered statement or a
  revision without labels stores none).
- R29 (m4, m5). A BAS not yet lodged after every claimer of an open double claim shows
  DECREASE_CLAIMED_TWICE with the pay-back remedy. A BAS not yet lodged that would carry a decrease
  a later BAS's record claims says so (CLAIMED_IN_ANOTHER_BAS), unless a stored-claim warning on it
  already questions that claim. A label difference stays on the lodged BAS it concerns (its text
  names the later BAS as the remedy); listing it on every later BAS would prepare every earlier BAS
  (answered, DL-1808).

**Consequences.** Journals and goldens are unchanged; nothing posts. The statement API takes
`corrections` and `latest_confirmed`; the preparation of a lodged BAS lists `correction_sources`.
A property test follows every advice text that gives an amount and asserts the warning ends. m6
(migration `ar_bas_lodgement_statement` shared a number with T-0499) is settled at merge: it is 0122 after T-0500 took 0121, and 0123 after T-0499 took 0122 (2026-12-28).

| Covered by | Test | Command |
|---|---|---|
| R23a net comparison, amount, direction, both remedies end it; R26 pay back settles both BASs; R27 one claimer per text; R24a remedies end it; R28; R29 | `packages/modules/ar/src/bas-lodged-statement-rereview2.db.test.ts` (SS-PLAT-560, 561, 562) | `pnpm test:db` |
| Every amount advice followed literally leaves no warning (property, fixed seed, every kind) | `packages/modules/ar/src/bas-advice.prop.db.test.ts` (SS-PLAT-560) | `pnpm test:db` |
| Correction rows: only with their statement, never changed; cross-tenant isolation | same file; `packages/db/src/rls.db.test.ts` | `pnpm test:db` |
| `corrections`, `latest_confirmed`, `correction_sources` over HTTP, audited | `apps/api/src/tax/bas.db.test.ts` (SS-PLAT-561/562) | `pnpm test:api-db` |
| The form records October's correction of September against the real API | `tests/e2e/web/bas-lodged-statement-real-api.spec.ts` (SS-PLAT-560) | Playwright |

### A13, re-review 3 (2026-12-27): one claim count; labels not known; answers kept by corrections

Status: **Accepted** with A13 (DL-1836). Source: `.agent/evidence/T-0464/accounting-review-3.md`
(S1 to S3, m1 to m6). Supersedes, where they differ: R23a "a label not entered is nil"; R24a's
"effective version is a revision"; R26's "open while claims less paybacks are two or more" as the
only payback rule.

- R30 (S1). **One count per decrease.** For each decrease an effective lodged BAS record claims or
  pays back, the count is how often the effective records claim it less how often they pay it back
  (a revision that leaves it out is already in the effective record). Exactly once is right. Two or
  more is DECREASE_CLAIMED_TWICE (R26, R27, R29), which takes its paybacks from this count. Below one
  after a payback is DECREASE_CLAIM_COUNT: one warning per decrease, with the claims, the paybacks,
  the count, every BAS by lodgement day (claimers, then paybackers), the GST over-paid (a credit
  error: its GST times one less the count) and both remedies: take a payback that was not on the
  BAS as lodged out of that record, or claim the decrease on a later BAS and record it there. It
  shows on each BAS in the count and on a BAS not yet lodged after all of them. A count of nought
  with no payback is not this warning: the carry and attribution rules (A5, A6, T-0460's waiting
  list) treat a decrease not yet claimed. Neither is refused: it may be what was lodged. The form
  offers to pay back only an open double claim (two or more, not counting the paybacks of the record
  being corrected); the API takes any claim the earlier record holds.
  - R30c (S1e). A label correction of an earlier BAS with no entered 1A or 1B warns on the BAS that
    records it (LABEL_CORRECTION_UNCHECKED): it names that BAS, the amount and the missing figures,
    and asks for that BAS's labels as lodged, or for this record to be corrected.
  - The waiting list's "claimed now in" names the first lodged claimer, as the warnings do (m2).
- R23b (S3; supersedes R23a's nil). An empty 1A or 1B is not known, never nil; a nil label is typed
  as 0. With only one of them entered, STATEMENT_LABELS_INCOMPLETE says which is missing and that the
  GST cannot be compared, and states no payment. With neither entered there is no check. Negative
  amounts read "-$75.01" (m3).
- R24b (S2; supersedes R24a's trigger). A correction keeps the revision day and the answer of the
  version it corrects. REVISIONS_OUT_OF_ORDER judges the version the head keeps: it warns while that
  revision has an earlier day than a revision recorded before it and was not confirmed as the latest
  the ATO holds; only a new revision answers it, never an unrelated correction.
- m1. The form sends the `checked` list only when the person changed an answer; otherwise the module
  keeps the answers of the corrected version (R28).
- m4 (answered, DL-1836). A label difference stays on the BAS it concerns: the preparer sees it when
  entering the labels, and it stays until corrected. It is listed in the release notes as a known
  limit; the next BAS does not repeat it.
- m5. T-0465 takes three conditions from this review: its `entry:`/`allocation:` items need an amount
  the 1A less 1B check can count; the form must keep them when a record is corrected; and an item
  can only be stored with a statement, not with the record made at lodgement (T-0465 card).

| Covered by | Test | Command |
|---|---|---|
| R30 count below one after a payback (S1a to S1d), both remedies end it; R30c; R24b; R23b; m2; m3 | `packages/modules/ar/src/bas-lodged-statement-rereview3.db.test.ts` (SS-PLAT-560, 561, 562) | `pnpm test:db` |
| R30 property: random claims, paybacks and revisions; a warning iff the count is not one; following it brings it to one | `packages/modules/ar/src/bas-claim-count.prop.db.test.ts` (SS-PLAT-561) | `pnpm test:db` |
| m1 the form sends no answers it did not change | `tests/e2e/web/bas-lodged-statement-real-api.spec.ts` (SS-PLAT-560) | Playwright |

### A13, re-review 4 (2026-12-28): the facts, then only the next step

Accounting re-review 4: `.agent/evidence/T-0464/accounting-review-4.md`. DL-1840.

- R30d (T1, T2; corrects R30's remedy text). Both claim count warnings (DECREASE_CLAIM_COUNT below
  one after a payback, DECREASE_CLAIMED_TWICE at two or more) follow one rule. The text states the
  fact: how often the decrease is claimed and paid back, in words; each lodged BAS once, first lodged
  first, with "twice" when one record pays back twice; and the GST over- or under-paid "in all",
  which compares the records (its GST times the count) with the true total from the documents: its
  GST once when its adjustment note is held, nothing before (R6, GST Act s 29-20(3)). Then it gives
  only the next step, and the count is taken again after it:
  - below one, no note held: "get the adjustment note first"; the decrease is on the waiting list
    while its claims less paybacks are below one, whatever its records claimed;
  - below one, note held: "claim $X on the next BAS you lodge", X its GST once (a BAS claims a
    decrease once), or, on an open BAS that already carries it, "this BAS already claims it: lodge
    it"; a payback that was not on the BAS as lodged is taken out of that record instead;
  - two or more: pay back one claim (its GST once) on the next BAS, or revise one of the BASs; with
    no note held, get it as well;
  - "then check here again" while more than one step remains.
- R24c (u4; corrects R24b's answer). REVISIONS_OUT_OF_ORDER judges the last revision; neither a
  correction nor an entered statement answers it, only a new revision or the confirmation that this
  revision is the latest the ATO holds.
- u2. Every lodged-BAS warning code has a heading on the page; the claim count warnings name their
  other BASs as "the other lodged BASs in the count", not as periods without a record.
- u3. The statement form is offered every payback the record being corrected holds, and shows a held
  payback even when it is not offered: it never sends what it does not show.

| Covered by | Test | Command |
|---|---|---|
| R30d T1 (both histories), T2, u1, u5, R24c, u3 (offer) | `packages/modules/ar/src/bas-claim-count-advice.db.test.ts` (SS-PLAT-561) | `pnpm test:db` |
| R30d property: only the next step, accruals and cash, with and without the note; ends at count one with the true total, amounts never a multiple | `packages/modules/ar/src/bas-claim-count-next-step.prop.db.test.ts` (SS-PLAT-561) | `pnpm test:db` |
| u2 every code has a heading | `packages/modules/ar/src/lodged-warning-titles.test.ts` | `pnpm test` |
| u2, u3 on the page, real API | `tests/e2e/web/bas-claim-count-real-api.spec.ts` (SS-PLAT-561) | Playwright |

### A13, re-review 5 (2026-12-28): one carry rule; the lodged BAS's next step; the note that never comes

- **R30e (v1).** One function (`carryOf`) decides whether a decrease whose note is held is carried
  in by LedgerForce (no effective lodged record claims it) or claimed by hand (a record still
  claims it). The waiting list and the claim count warnings both read it; a waiting row claimed by
  hand says to get the note and then check the claim count, and promises no carry.
- **(v2).** On a lodged BAS, a decrease no record claims, with its note held: "the next BAS you
  lodge already carries it in: lodge it as prepared". No text says to claim it as well.
- **(v3).** No note held and a count of one: the lodged BASs add "If you cannot get the note, pay
  back the last claim too" (a claim count warning after a payback; the attribution warning of a
  single claim made before any note was held). The statement form offers that claim for payback.
- Tests: `bas-claim-count-review5.db.test.ts` (5), the next-step property (lodged BASs' texts,
  the waiting list's carry, the note that never comes), Playwright on the real API (DL-1847).

## Amendment A12 (2026-12-29, T-0465): changes to a lodged period after its record

- **What a record included.** A lodged BAS's record stores its inputs with their counts
  (migration 0127); a change of its period is an input today's preparation has that the record did
  not include. Older records fall back to the time of posting and say the list may show too much.
  A change with no label effect is not a change; a change and its own reversal need no answer.
- **Shown, never applied.** The lodged page shows what was lodged and each change with the GST it
  makes under- or over-paid; later BASs not yet lodged warn LODGED_PERIOD_CHANGED until every
  change is answered (DL-1798).
- **Answers (DL-1799).** Included in a named later BAS not yet recorded, where the ATO allows
  (changeable until that BAS is recorded, then final; "left it out" when its record leaves it
  out), or the BAS revised (a revision recorded after the change; one step offered when the
  revision equals today's figures). The later BAS adds the change's label moves, lists it and
  explains it in the GST reconciliation; its record stores it. LedgerForce sends nothing to the ATO.
- **One count (DL-1800).** As R30 (DL-1836): once by an effective record or a revision; twice warns.
  The 1A less 1B check counts each included change's effect from the ledger; statements keep the
  included changes they do not send; the record made at lodgement stores them with its inputs.
- Tests: `bas-lodged-changes.db.test.ts` (module and API), the T-0488 timing test, the cross-tenant
  suite, Playwright on the real API (`bas-lodged-period-changes-real-api.spec.ts`).
