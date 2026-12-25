---
id: RQ-0268
title: Changes to a lodged BAS period after lodgement — how a change is identified, shown, and marked as dealt with
status: answered
opened: 2026-12-25
resolved: 2026-12-25
opened_by: claude
linked_tasks: [T-0465, T-0457, T-0464, T-0510, T-0499]
linked_adrs: [ADR-0140]
superseded_by:
---

# RQ-0268 — Changes to a lodged BAS period after lodgement

## Question

A lodged BAS keeps what it reported (ADR-0140 A4, A10, A11). The ledger of its period can still
change afterwards: an entry dated in the period posted later (T-0457 review 1 M1: a 750.00 + 75.00
decrease dated 20 Aug, posted after August was recorded), a reversal dated in the period, and on
the cash basis an allocation or an allocation reversal dated in the period while the document is
dated elsewhere (T-0510 review 1 M2: a refund's allocation reversed on 27 Oct, recorded after
October was lodged). Today the lodged period's page shows the recomputed labels and no page warns,
so the change is never reported to the ATO.

- **Q1** How do comparable systems treat changes to a filed period?
- **Q2** How is a change identified, so that it is named once and never confused with what the BAS
  already reported or with what T-0457/T-0464 already carry?
- **Q3** What does the lodged period's page show?
- **Q4** Where is "dealt with" stored, and what does each answer do?
- **Q5** How does it behave with revisions (A10/A11) and with the T-0499 basis-change refusal?
- **Q6** May LedgerForce say whether the correction is allowed on a later BAS?

## Sources

| # | Source | Read | Kind | What it says |
|---|---|---|---|---|
| S1 | RQ-0254 S6 — QuickBooks Online AU help and Intuit staff answers | 2026-12-21, search extract | secondary (vendor) | Each lodged BAS is kept as lodged; changes to a lodged period "automatically appear as amendments to the next BAS"; this cannot be turned off; a GST amendment report lists them. |
| S2 | RQ-0254 S7 — Xero product-ideas forum and digit.business *How to reconcile your BAS* | 2026-12-21, search extract | secondary (vendor forum / practitioner) | Each filed statement is kept as filed; changes show as prior-period variances / "unfiled amounts" on the next statement; practitioner advice is to find each variance and either revise the earlier statement or adjust it in the next BAS. |
| S3 | ATO, *Types of GST errors* and *Correcting GST errors* (search extracts, www.ato.gov.au refuses this environment, RQ-0257) | 2026-12-23, search extract | primary, not read in full | An error in an earlier BAS is either revised in that BAS or, within limits, corrected in a later one; credit and debit errors are treated differently. The limits are RQ-0257 U1–U5, unverified. |
| S4 | `.agent/evidence/T-0457/accounting-review-1.md` M1 and `.agent/evidence/T-0510/accounting-review-1.md` M2 (probe 3) | 2026-12-25 | internal review | The two RED examples with figures; on the cash basis compare by settlement, not only by entries posted into the period. |
| S5 | Code: `packages/modules/tax/src/bas.ts` (`basLabels`), migrations 0007 (`journal_entry.posted_at`, set exactly when not draft), 0028 (`allocation`, reversal = new negated row, `created_at`), 0116/0121 (snapshot and statements with `created_at`) | 2026-12-25 | code | Every input of the label query has a commit-time timestamp, so "what LedgerForce knew at time T" is computable without new data. |

## Findings

- **F1 (Q1).** Both comparable systems keep the filed statement as filed and surface the later
  change on the next statement (S1, S2). QuickBooks adds it automatically and without choice;
  Xero lets the preparer use or not use the "unfiled amounts"; the practitioner advice is a
  per-change decision: revise the earlier BAS or adjust in the next (S2). LedgerForce follows Xero
  and the practitioner advice: list every change, never add one silently, and let a person answer
  each one.
- **F2 (Q2).** A change is an *input of the period's labels committed after the baseline*:
  - accruals: a posted journal entry dated in the period with `posted_at` after the baseline
    (a reversal entry is such an entry; a reversal dated in a later period is not a change to this
    one); key `entry:<id>`;
  - cash: an allocation (or allocation reversal) dated in the period that releases cash on a
    document, with `created_at` after the baseline, key `allocation:<id>`; and an entry without
    open items dated in the period posted after the baseline, key `entry:<id>`.
  The *baseline* is the creation time of the record's version 0 (the 0116 snapshot or the preparer
  confirmation: what LedgerForce computed and stored then); for a lodgement recorded with neither,
  the lodgement record's creation time. Changes between the lodgement day and the record are
  already named by LODGEMENT_RECORDED_LATE (A5) and are not repeated.
  The effect of a change is computed by the label query itself, restricted to the change (entry
  ids, or the one allocation), on the lodged period's basis; GST payable moves by Δ1A − Δ1B
  (positive: GST under-paid; negative: over-paid).
- **F3 (Q2, no double reporting).** Excluded from the list: decreases over $75 that the
  adjustment-note machinery treats (T-0427/T-0457/T-0464: claimed, left out, carried in, claimed
  elsewhere) — they already move by their own rules; and entries already carried into a later
  BAS by that machinery. A test pins each.
- **F4 (Q3).** The lodged period's page shows the record's labels: an effective statement's
  presented labels, else version 0's labels presented, else "Not recorded". The current
  recomputation is shown only as "LedgerForce's figures today" beside the list of changes, never
  as what was lodged.
- **F5 (Q4).** "Dealt with" is a new append-only table (one row per answer, latest per change wins,
  never updated or deleted) keyed by lodgement and change key, with the answer, who, when and a
  reason:
  - `included_later` names the later BAS period (not yet lodged). That BAS's preparation then lists
    the change under "Changes to lodged periods included here" and adds its effect to the labels,
    as the preparer chose (Xero's unfiled amounts, S2). Recording that BAS stores it in its
    snapshot, so it is included once.
  - `revised` names a revision statement of the lodged BAS (A10/A11) recorded after the change was
    posted; the record's labels are then the revised ones.
  Until answered, the change warns on the lodged period and on every later BAS not yet lodged
  (as A10 R20), grouped by lodged period, one warning per period with the GST and direction.
- **F6 (Q5).** Revisions: a change posted after a revision is a new change (the baseline does not
  move; each change is answered once). A revision answer needs a revision statement recorded after
  the change. T-0499: the change's effect uses the lodged period's basis; T-0499 must not report
  an item again that is listed here (the change key is exported for it). A BAS whose recording
  T-0499 refuses is unaffected: an `included_later` target must be a period not yet lodged, so a
  refused recording leaves the answer pending.
- **F7 (Q6).** No. Whether a correction on a later BAS is allowed (time and value limits, credit or
  debit error) is not decided in the product: the messages say "where the ATO allows" and point to
  RQ-0257 U1–U5 for the registered agent.

## Conclusion

Build F2–F7 under ADR-0140 amendment A12. Migration: one append-only, tenant-scoped resolution
table with RLS ENABLE + FORCE and a `SET search_path`-pinned guard function; no ledger writes.
