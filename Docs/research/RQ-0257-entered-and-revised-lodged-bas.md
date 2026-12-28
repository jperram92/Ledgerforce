---
id: RQ-0257
title: Entered, revised and corrected lodged-BAS records — how the figures actually lodged are recorded when they differ from the preparation
status: answered
opened: 2026-12-23
resolved: 2026-12-23
opened_by: claude
linked_tasks: [T-0464, T-0457, T-0488]
linked_adrs: [ADR-0140]
superseded_by:
---

# RQ-0257 — Entered, revised and corrected lodged-BAS records

## Question

`recordLodgedBas` stores LedgerForce's preparation at recording time as an immutable snapshot of
what a BAS reported (ADR-0140 A4). The snapshot can differ from what was lodged (a late record,
figures edited before lodging, a claim added by hand), the BAS can later be revised with the ATO,
and the record itself can be mistyped (lodgement day, a wrong tick on the confirmation form).
Today none of these can be recorded: the lodgement and its snapshot are immutable, one per
period, and a decrease is claimed at most once (migrations 0109, 0116, 0117).

- **Q1** What does the ATO allow: correct on a later BAS, revise the earlier one, and with which limits?
- **Q2** How do comparable systems record a statement lodged or revised outside them?
- **Q3** What should LedgerForce store, given "posted = immutable" and "never delete"?
- **Q4** Who may record it?
- **Q5** How does carry-forward and the STORED_CLAIM_AFTER_LODGEMENT_DAY warning follow it?

## Sources

`www.ato.gov.au` answers 403 to this environment; the ATO extracts below come from search-result
extracts (the same approach as RQ-0254 and the T-0457 reviews), not from the live pages.

1. ATO, *Revising an earlier activity statement* — online services list processed statements with
   a Revise button "only if a revision is possible"; paper revisions on the revised form; tax
   professionals revise through Online services for agents or the practitioner lodgment service,
   "even if the original activity statement or the previous revision was not made through the
   PLS". https://www.ato.gov.au/General/Fix-a-mistake-or-amend-a-return/Correct-an-activity-statement/Revising-an-earlier-activity-statement/
2. ATO, *Fixing BAS mistakes or making adjustments* — fix a mistake in the next BAS or revise the
   original; a GST error "can't be corrected more than once" (revised earlier → not again later);
   revising can attract penalties or GIC; four-year period of review.
   https://www.ato.gov.au/businesses-and-organisations/preparing-lodging-and-paying/business-activity-statements-bas/fixing-bas-mistakes-or-making-adjustments
3. ATO, *Revising activity statements* (tax professionals) — lodge a revision only after the
   original was lodged and processed; a second statement with the same DIN gives wrong balances.
   https://www.ato.gov.au/tax-and-super-professionals/for-tax-professionals/support-and-communication/in-detail/practical-tips/revising-activity-statements
4. Xero product ideas, *Activity Statement – ability to revise through Xero* — users revise with
   the ATO and cannot update Xero: no revise or retract, no record of the amendment in Xero.
   https://productideas.xero.com/forums/967133-reports-tax/suggestions/45555121-activity-statement-ability-to-revise-through-xer
5. QuickBooks Online AU, *How to unlodge a BAS* — a BAS marked as lodged is unlodged by Intuit
   support (not self-service), newest period first, then edited and marked as lodged again; or an
   adjusting journal flows into the next BAS.
   https://quickbooks.intuit.com/learn-support/en-au/help-article/taxation/unlodge-bas/L11yMn7FQ_AU_en_AU
6. MYOB community, *Revise a lodged BAS in MYOB* — a lodged BAS can be revised in MYOB; for a prior
   period a journal that creates an "amendment" in the next BAS was advised.
   https://community.myob.com/discussions/tax_bas_gst_eofy/revise-a-lodged-bas-in-myob/908410
7. Odoo 19 documentation, *Tax return (VAT report)* — a submitted return can be reversed or reset
   to draft after removing the tax lock date through an exception; a hard lock cannot be undone;
   resetting does not recompute the carry-over unless the return itself is re-submitted.
   https://www.odoo.com/documentation/19.0/applications/finance/accounting/reporting/tax_returns.html
8. RQ-0254 (lodged-BAS snapshots, carry-forward from what each BAS reported) and ADR-0140 A4–A9.

## Findings

**F1 (Q1).** The ATO offers two corrections: a later BAS (credit errors within the four-year period
of review; debit errors within time and value limits) or a revision of the earlier BAS, which
replaces its figures for that period. An error is corrected once only (source 2). A revision is a
new version of the same period, lodged after the original was processed (source 3); the original
stays on the ATO's record as what was first lodged.

**F2 (Q2).** No comparable small-business product records an outside revision as a new version:
- Xero cannot record one at all (source 4).
- QuickBooks overwrites: support unlodges, the user edits and marks as lodged again, so the first
  lodged figures are lost (source 5).
- MYOB offers a revision or a journal into the next BAS (source 6).
- Odoo resets the closing entry to draft under a lock-date exception, and warns that the carry-over
  is not recomputed unless the return is re-submitted (source 7).
The common gaps: the figures first lodged are lost (unlodge, reset), and carry-over is not
recomputed. Neither fits LedgerForce's rules (posted = immutable, never delete).

**F3 (Q3), decision.** Store an append-only **statement** per lodgement, which supersedes the
previous one; nothing is updated or deleted:
- `entered`: what the BAS as lodged actually reported (labels, and the decreases it claimed or left
  out), when it differs from LedgerForce's preparation, or to state that the stored claims are what
  was lodged;
- `revision`: the BAS was revised with the ATO on a stated day; the statement holds the revised
  figures;
- `correction`: the record was mistyped (lodgement day, or the decreases ticked on the
  confirmation form).
Each statement names its version (1, 2, …), the reason, who recorded it and when. The latest
statement is the lodgement's **effective** record; the original snapshot and earlier statements
stay readable as superseded. A decrease is claimed at most once among effective records (F1: an
error is corrected once). The 0116 snapshot tables are kept and still written for ordinary
recordings; a recording whose claim was released by a statement elsewhere is stored as a statement
of its own origin, because the 0116 one-claim index counts superseded rows (forward-only: the index
is not dropped).

**F4 (Q4).** Recording or confirming a lodgement needs `tax.bas.prepare` (ADR-0140 A2, A4). A
statement records the same fact about the same lodgement (what was lodged), is append-only and
audited, and moves no money: it uses the same permission. Who may record a lodgement does not
change, so no security ADR is needed (the brief's condition for ADR-0144 is not met).

**F5 (Q5).** Carry-forward reads the effective records:
- a revision that leaves a decrease out releases it: the next BAS not yet lodged carries it (the
  T-0464 M4 example);
- an entered record saying September claimed nothing makes October carry it (the S3 example);
- STORED_CLAIM_AFTER_LODGEMENT_DAY replays only effective records stored at lodgement, so an
  entered record settles it. Until settled it now shows on every later BAS not yet lodged (re-review
  5, check 2), not only the next one.
A corrected lodgement day is the effective lodgement day: notes held, carry order and late-record
checks use it.

## Conclusion

Answered. Build append-only lodgement statements (`entered`, `revision`, `correction`) superseding
the snapshot, effective-record reads for carry-forward and warnings, the one-claim rule over
effective records, `tax.bas.prepare` as for recording, and keep the stored-claim warning on every
later BAS until an entered record settles it. Decisions DL-1739, DL-1740; ADR-0140 amendment A10.

## Addendum (2026-12-25, T-0464 accounting review 1): correction limits — open questions for the registered agent

The ATO's limits for correcting a GST error on a later BAS instead of revising the earlier one were
not read from a primary source: www.ato.gov.au refused every request from the build environment
(HTTP 403), and only search-result extracts were seen. LedgerForce therefore builds none of them
(ADR-0140 A11 R25, DL-1785); its messages say "where the ATO allows" and point to revising the
earlier BAS. The figures below are what the extracts and the reviewer recalled. **They are
unverified** and are listed for the registered (tax or BAS) agent to confirm or correct:

- U1. The time limit for correcting a debit error on a later BAS (extracts mention 18 months from
  the due date of the BAS in which the error was made, shorter for larger businesses).
- U2. The value limits for debit errors by GST turnover (extracts mention amounts such as $12,500
  for turnover under $20 million, more for larger turnovers) and whether they apply per error or in
  total per period.
- U3. Whether a credit error (GST overpaid) may always be corrected on a later BAS within the
  four-year period of review, as LedgerForce assumes when it carries an unclaimed decrease.
- U4. Whether a decrease claimed twice (a debit error) may be fixed by leaving it out of a later
  BAS, or must be corrected by revising one of the two BASs.
- U5. Whether the "error came from recklessness or intentional disregard" exclusion should be asked
  in the statement form before suggesting a correction on a later BAS.

Until these are answered, A11 stands: the record says what was lodged, LedgerForce warns, and the
preparer decides with the agent how the ATO is told.
