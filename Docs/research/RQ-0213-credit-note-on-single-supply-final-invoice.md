---
id: RQ-0213
title: Credit note on an invoice that finalises a single-supply contract — which date is "GST attributed" under credit_note_bas = ato_adjustment; zero-GST cancellation; mixed-month BAS
status: answered
opened: 2026-12-06
resolved: 2026-12-06
opened_by: claude
linked_tasks: [T-0301, T-0283, T-0298, T-0299, T-0312, T-0326]
linked_adrs: [ADR-0124, ADR-0089, ADR-0125]
superseded_by:
---

# RQ-0213 — Credit note on a single-supply final invoice (T-0301)

## Question

The AI accounting review of T-0283 (`.agent/evidence/T-0283/accounting-review-1.md`, finding 7,
MAJOR) found that ADR-0124 R4 dates a credit note's "GST attributed" by the credited invoice's
entry date. A GP-045 final invoice of a GP-040 single supply reports no new GST: the whole GST was
attributed at the first accruals receipt (GP-040a), often in an earlier month. So with
`credit_note_bas = ato_adjustment` a credit note on that invoice in the invoice's month is netted
(G1 −, 1A −) although the GST it reduces was reported in an earlier BAS period. Before code:

- **Q1** Fix by (a) dating the attribution of such a credit note by the earlier of the invoice
  entry date and the contract's attribution date, or (b) refusing credit notes on final invoices
  and routing reductions through the GP-045/GP-057 paths?
- **Q2** Which invoices are "final invoices of an attributed contract", and which attribution
  date counts (first attribution, renewal after a reversed receipt)?
- **Q3** A final invoice that also carried a price increase (GP-045b): part of its GST was
  attributed on the invoice date, not at GP-040a. Is the earlier date still right?
- **Q4** How is the new journal recorded as a golden: "GP-058e" (the review's name) inside the
  Approved GP-058 entry, or a new entry?
- **Q5** Review finding 4 (minor 1): may a cancellation whose GST rounds to 0.00 code GST-ADJ?
- **Q6** Review finding 5 (minor 2): what does BAS preparation present for a month holding a
  same-month netted credit note and a GP-058a credit together?
- **Q7** Review finding 6: is "earlier BAS period" an approximation of "earlier lodged period"?
- **Q8** Can primary law be read now?

## Sources

1. Approved goldens in `Docs/accounting/postings.md`: GP-005, GP-029 (two presentations; "same
   BAS period: net under both settings"), GP-040a (whole GST attributed at the first accruals
   receipt), GP-045a/b/c (final invoice: no GST repeated; price change as an adjustment), GP-057
   ("Refused until researched: a variation on a finalised or cancelled contract"), GP-058a–d.
2. ADR-0124 (R2 rule, R4 attributed date), RQ-0212 Q3 (single supply: the contract's attribution
   date "is the earliest GST reported on the contract … as long as any GST of the contract was
   reported in an earlier period, a change to it is an adjustment").
3. Code: `packages/modules/ar/src/credit-notes.ts` `creditNoteJournal` (attributedOn = invoice
   entry date; no contract check), `single-supply-final.ts` (the final invoice is a normal
   `app.sales_invoice` linked by `app.single_supply_finalisation(contract_id, invoice_id)`; GP-045
   only when `gst_basis = accrual` and an attribution is in force, else GP-022a which attributes
   the GST on the invoice itself), `single-supply.ts` `singleSupplyContract` (the attribution in
   force: the first one or its renewal after the attributing receipt was reversed, T-0231) and
   `contractAdjustmentCoding`, `single-supply-cancel.ts` (no zero-GST check, refund path has one,
   DL-1207), `packages/modules/tax/src/bas.ts`, `bas-presentation.ts`.
4. The review's search extracts (not primary text, retrieved 2026-11-30 by the reviewer): ATO
   "How to make adjustments" — accounts method reports increasing adjustments at 1A and decreasing
   ones at 1B; worksheet G7/G18. ATO "About GST adjustments", "Adjustment notes".
5. The reviewer's accounting inference (labelled unverified): an adjustment follows attribution
   of the "previously attributed GST amount" (GST Act Div 19, s 195-1), not lodgement.
6. Comparable systems (prior knowledge, not re-checked this session, so used only as context):
   general-ledger products such as Xero, MYOB and QuickBooks Online report credit notes netted in
   G1/1A of their own period and have no "single supply attributed before invoice" concept; they
   cannot answer Q1 and nothing here relies on them. SAP/Oracle-style tax engines date an
   adjustment by the reference document's tax point, which for this supply is the GP-040a
   attribution (the final invoice is not the tax point) — consistent with option (a).
7. Primary-source probe 2026-12-06T03:08Z: ato.gov.au HTTP 403; legislation.gov.au refused by the
   egress proxy (`.agent/evidence/T-0301/primary-source-probe.txt`). Nothing below claims primary
   text.

## Findings

**Q1 — option (a).** Option (b) leaves no path at all for an ordinary business event: once the
contract is finalised, GP-057 refuses a variation ("Refused until researched: a variation on a
finalised … contract", source 1) and the GP-045b/c price change exists only on the invoice
itself. A credit after a dispute or discount on a final invoice is routine, and GP-005 already
posts it correctly; only the BAS coding date is wrong. Option (a) changes no account or amount:
the credit note keeps the Approved GP-005 accounts (revenue, GST collected, AR); under
`ato_adjustment` the GST it reduces is the contract's GST, which was reported when GP-040a
attributed it, so the adjustment test (ADR-0124 R2) must compare that date with the credit
note's BAS period. This is exactly R4's rule for every other single-supply adjustment (source 2),
so the two paths of reducing the same GST (GP-045c on the invoice, a credit note after it) now
code alike. Rule: for a credit note on an invoice that finalises a single-supply contract whose
GST was attributed (accruals, attribution in force), `attributedOn = min(invoice entry date,
contract attribution date)`. Every other invoice keeps its entry date.

**Q2 — which invoices, which date.** The link is `app.single_supply_finalisation.invoice_id`. The
contract counts only on the accruals path with an attribution in force (the condition
`single-supply-final.ts` uses for GP-045). A GP-022a final invoice (cash basis, or accruals with
nothing attributed) attributes its GST on its own date, so its entry date stays right. The date is
the attribution in force (`singleSupplyContract().attributionDate`): the first attribution, or its
renewal after the attributing receipt was reversed (T-0231), the same date
`contractAdjustmentCoding` uses for cancellation, refund, final-invoice change and variation.

**Q3 — price increase on the final invoice.** With GP-045b under `ato_adjustment` (later period)
the increase itself is posted as an increasing adjustment (GST-ADJ, 1A). A credit note reversing
part of it is then a decreasing adjustment (1B) — the same presentation family, so the earlier
date is consistent. Under GP-045b in the same BAS period as GP-040a everything is netted anyway.
The only mixed case is a contract attributed in an earlier period, a final invoice with an increase
coded GST-ADJ, and a credit for less than the increase: it reports 1B instead of netting 1A, which
is the presentation the company chose for adjustments of that contract. 1A − 1B is identical either
way (GP-029). Accepted; no split of the credit note by GST origin.

**Q4 — golden id.** The golden parser (`packages/ledger/src/golden/postings.ts`) identifies
entries by `## GP-NNN` and labels tables a, b, c … inside one entry. A fifth table "58e" would
have to be added inside GP-058, which is Approved and may never be edited (AGENTS.md §5,
`Docs/accounting/AGENTS.md`). The journal is therefore a **new entry GP-059** (the review's
working name "GP-058e" recorded in it). GP-059 is free: DL-1151 left GP-058…GP-060 unused and
GP-058 was taken by T-0283. GP-059 supersedes nothing and changes no Approved entry.

**Q5 — zero GST on cancellation.** DL-1207 states that an adjustment whose GST is 0.00 adjusts no
GST and keeps the taxable coding under both settings; credit notes, final invoice, variation and
refund apply it. Cancellation does not: on a contract of a few cents the agreed branch (attributed
GST 0.00) or the undecided branch (unbilled GST 0.00) codes the base line GST-ADJ with tax 0.00,
which removes the decrease from G1 although no GST is adjusted. Fix: the same guard
(`X.isZero() ? null : contractAdjustmentCoding(…)`), X = attributed (agreed) or unbilled
(undecided).

**Q6 — mixed month.** By construction (source 3): the GP-005 credit note (GST code, same month as
its invoice) gives raw G1 −220.00, 1A −20.00; GP-058a's base line is ignored and its tax line
gives 1B +20.00. `presentBas` moves the negative G1 to G18 and the negative 1A to 1B. Presented:
G1 0.00, 1A 0.00, G18 220.00, 1B 40.00; 1A − 1B = −40.00 raw and presented. G18 omits the GST-ADJ
adjustment's 220.00 (worksheet-only; T-0299 owns G7/G18 completeness).

**Q7 — wording.** Accepted (DL-1225): attribution, not lodgement, is the reviewer's reading of
the trigger, so "earlier BAS period" is the intended test, not an approximation. ADR-0124 is
Accepted and its Decision is unchanged; its "Bad" consequence is reworded by an amendment note
(the decision text and rules are not altered).

**Q8 — primary law.** Still unreachable (source 7). Confidence medium, as RQ-0212: the decision
rests on the Approved goldens, ADR-0124's own rule for single-supply adjustments and the review.

## Conclusion

(a) A credit note on the final invoice of an attributed accruals single-supply contract dates its
"GST attributed" by the earlier of the invoice entry date and the contract's attribution in force;
all other credit notes keep the invoice entry date. New golden **GP-059** (the review's GP-058e)
approved under DL-0263: Dr revenue 500.00 GST-ADJ (tax 50.00) / Dr GST collected 50.00 GST-ADJ /
Cr AR 550.00, December 1B +50.00. Cancellation applies DL-1207's zero-GST guard on both branches.
A mixed-month BAS preparation test pins Q6. ADR-0124's "Bad" bullet is reworded by an amendment
note. Decisions DL-1255…DL-1258.

## Addendum A1 — source 6 re-check (T-0312, 2026-12-06, DL-1297)

The T-0301 accounting review (finding 7) asked for one comparable-system vendor document to be
re-checked when access allows (for example SAP S/4HANA's tax reporting date on a credit memo that
references its billing document). Attempted 2026-12-06T09:50Z from the build session:
help.sap.com, docs.oracle.com, learn.microsoft.com (Dynamics 365 indirect taxes) and the odoo.com
documentation were all refused by the session's egress proxy (CONNECT 403, a policy denial, not
retried); ato.gov.au answered HTTP 403 and legislation.gov.au was refused
(`.agent/evidence/T-0312/vendor-doc-probe.txt`). **Nothing was read, so source 6 is unchanged:
it remains prior knowledge, labelled as such, and the conclusion does not rely on it.** The
re-check stays open for a session with web access (follow-up card T-0326); it changes no code.
The Findings and Conclusion above are not edited.
