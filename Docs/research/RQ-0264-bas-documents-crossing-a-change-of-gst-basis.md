---
id: RQ-0264
title: BAS after a change of GST basis — which documents cross the change, how LedgerForce reports them today, and what may be done before the transition rule is sourced
status: answered for T-0499 (one GST basis per company, Finding 8); open for T-0509 (transition rule)
opened: 2026-12-24
resolved: 2026-12-25 (T-0499 refusal; Q3 open for T-0509)
opened_by: claude
linked_tasks: [T-0499, T-0509, T-0456, T-0464, T-0505]
linked_adrs: [ADR-0146 (to be written for T-0509)]
superseded_by:
---

# RQ-0264: documents crossing a change of GST basis

## Questions

- **Q1.** After a change of GST basis, which documents does the BAS report twice or never, in each
  direction? (T-0499 AC-1)
- **Q2.** Until the transition rule is known from a source, how can preparation avoid giving a
  wrong figure without warning? (AC-2, step 1)
- **Q3.** What is the transition rule: how is a document that crosses the change reported? (AC-3,
  step 2; **open**)

## Access to sources (2026-12-24)

- `www.ato.gov.au` answered **HTTP 403** to a plain request (as in RQ-0262).
- `www.legislation.gov.au` and `www.austlii.edu.au` were **refused by this session's proxy**
  (403, no rule allows the host). No attempt was made to get round either refusal.
- So neither the GST Act nor ATO guidance on a change of basis could be read. **GST Act
  Division 159** (changing accounting bases) is named by the accounting reviewer and by the builder
  **from memory only**. Nothing in this record quotes it, and nothing below depends on what it says.

## Sources

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | RQ-0153 S1, Finding 1; RQ-0223 S5 (ATO extracts recorded there) | 2026-12-24 | primary (extract, via RQ) | Cash basis is allowed below $10m aggregated turnover, or with permission. A change of basis or reporting cycle applies from the start of a tax period. |
| S2 | Accounting review 1 of T-0456 (`.agent/evidence/T-0456/accounting-review-1.md`) | 2026-12-24 | review | Reproduced: accruals → cash counts a GP-044a refund and a paid invoice twice; cash → accruals never reports an invoice unpaid at the change. Names Division 159 from memory and an ATO search extract (not page-verified): on the cash basis an adjustment leading to a payment is made in the period of payment. |
| S3 | `packages/modules/tax/src/bas.ts` (`basLabels`) | 2026-12-24 | source | The labels of a period follow the period's basis only. Accruals: entries by entry date. Cash: a document with open items counts by the share of cash allocations in the period; without items, on its date. No record of an earlier basis is consulted. |
| S4 | `packages/modules/tax/src/bas-preparation.ts` | 2026-12-24 | source | Preparation refuses a period across which the basis changes (`BASIS_CHANGED_IN_PERIOD`); nothing is said for periods after the change. |
| S5 | `packages/db/migrations` (`tax_settings`, `allocation`), `SOURCE_TYPES` | 2026-12-24 | source | `tax_settings` keeps one row per effective month. Allocations reference subledger entries, with negative rows for reversals. No source type posts a supplier credit. |
| S6 | `.agent/evidence/T-0499/red.txt`; `packages/modules/tax/src/bas-basis-change.db.test.ts`; `packages/modules/ar/src/bas-basis-change-credit.db.test.ts` | 2026-12-24 | test (real postings) | The figures below, measured on real postings (GP-001, GP-008, GP-024, GP-026, GP-029, GP-044a). |
| S7 | `feat/T-0464-entered-bas` (5cf4cd32), read only | 2026-12-24 | source | T-0464 builds the entry of lodged figures that differ from preparation. Not merged; not depended on. |

## Findings

1. **Q1 — measured (S3, S6).** Change on 1 October, monthly.
   - accruals → cash: every document dated before the change and settled after it is counted
     again as it is settled. Invoice paid in part before and the rest after: the rest is counted
     again (G1 825, 1A 75). Invoice with a credit allocated after: counted again on payment, net of
     the credit (1A 105). Credit note refunded after: 1A −20 again. Supplier bill paid after: 1B 250
     again. GP-044a cancellation (note held) refunded after: 1A −1,000 again.
   - cash → accruals: the share not settled at the change is never reported (the November payment
     of an invoice adds nothing; 1A 125 only from a new document).
   - Bad debt written off before the change and recovered after: reported once on both paths
     (GP-024 and GP-026 are journal-dated adjustments).
   - A credit allocated to an invoice moves no cash and by itself changes nothing.
   - Supplier credits: no product path posts one (S5). Recorded, not tested.
2. **Q2 — decision (inference, not law).** A figure known to be wrong must not be given without
   warning. Every BAS on the new basis lists the documents dated before the change that were open
   at it and are still open at the period start or settled in the period, with the amount and GST
   open at the change and the GST settled in the period. Recording the lodgement of such a period
   is refused unless the preparer states that they adjusted the figures. The settings screen lists
   the same documents before the basis is changed. This changes no posting and no golden: it reads
   only. (DL-1762, DL-1763.) **Superseded by Finding 4 (DL-1786):** the B1 build of this decision
   failed its accounting review (BASs wrong while the list was empty) and is kept, not merged, on
   `feat/T-0509-basis-change-transition` as the start of T-0509.
3. **Q3 — open.** How a crossing document is reported (once, in which period, and whether the
   unsettled share is reported in the last period before the change or the first after) cannot be
   read here. The extract in S2 is about adjustments on the cash basis, not about a change of basis,
   and is not page-verified. **Step 1 stays the release behaviour** until step 2 sources the rule
   or a registered tax or BAS agent confirms it (ADR-0146, Proposed, step 2). Now: until T-0509,
   the refusal of Finding 4 is the release behaviour.

## What a registered agent must confirm (for step 2)

- accruals → cash: that GST already reported on accruals for a document is not reported again when
  it is paid or refunded after the change (and for a part-paid document, only the unreported share).
- cash → accruals: in which period the GST on the share not paid at the change is reported.
- Whether bad debts and decreasing adjustments (GP-044a) follow the same rule.
- Whether the rule is written in GST Act Division 159 and the ATO's guidance on changing your
  accounting method, and the section numbers.

## Added 2026-12-25 (T-0499 redefined after the B1 accounting review; DL-1786)

### New questions
- **Q4.** Until LedgerForce can move documents between the methods (T-0509), what stops a BAS from
  being wrong after a change of basis?
- **Q5.** The questions the B1 reviewer lists (`.agent/evidence/T-0499/accounting-review-b1.md`),
  for T-0509 and a registered agent:
  - a change dated back over a recorded BAS (blocker case 1): refused, or every document in a
    recorded BAS treated as reported on that BAS's basis?
  - a debt written off after the change and recovered later; a receipt reversed after the change
    and paid again; an old credit note set against a new invoice (blocker cases 2 to 4): which
    period reports what?
  - a decrease left out for lack of an adjustment note before the change (M1): first reported
    when refunded after it?
  - two changes (M2): does the basis on the document's own date decide, and what was reported since?
  - cash → accruals (M3): is the whole amount open at the change reported in the first BAS after it
    (ATO extract S9), including the balance of part-paid sales?
  - credits, write-offs and bad debt relief after the change on a crossing document (M6), and open
    single-supply contracts (M7).
- **Q6.** How do comparable systems treat a change of basis?
- **Q7.** What can a company do that must change method (for example because its turnover reaches
  $10 million) while LedgerForce refuses the change?

### More sources (search extracts only: ato.gov.au answered 403 and myob.com and quickbooks.intuit.com do not resolve in this session; not page-verified)

| # | Source | Accessed | Kind | What the extract says |
|---|---|---|---|---|
| S8 | ATO, "Choosing an accounting method for GST" (ato.gov.au, search extract) | 2026-12-25 | primary (extract) | When changing method, report the GST on sales invoiced before the change but not yet paid, and account for the balance of GST on sales partly accounted for before the change. Contact the ATO (or have an accountant do so) to change. |
| S9 | ATO, "Choosing an accounting method" (search extract) | 2026-12-25 | primary (extract) | A change from the cash to the non-cash method takes effect only on the first day of a tax period; in the first tax period after it, account for sales or purchases not previously accounted for or claimed. Aggregated turnover under $10 million may use either method; most larger businesses must use the non-cash method. |
| S10 | MYOB support, "Changing your accounting basis" (myob.com/au, search extract) | 2026-12-25 | vendor documentation (extract) | Warns that invoices unpaid during cash-basis periods can drop out of accrual-based BAS when paid after the switch, and in the other direction can be counted again; "care needs to be taken that some figures are not left out of BAS/GST reporting after the transition date". |
| S11 | Xero glossary and product-ideas forum; Actionstep support article on Xero (search extracts) | 2026-12-25 | vendor and third-party (extract) | No Xero help article on the transition was found. Xero describes switching report views between cash and accrual; a third-party note says past reports keep the earlier selection. |
| S12 | BDO, "GST turnover thresholds: are your reporting methods still fit for purpose?" (search extract) | 2026-12-25 | secondary commentary | Says that from 1 July 2026 the ATO may move businesses to the method it considers correct. Not checked against the ATO. |
| S13 | Inland Revenue NZ, "Change your GST accounting basis" (search extract) | 2026-12-25 | foreign primary (extract), for comparison | New Zealand makes the transition as a calculated adjustment on the return (IR372). |

### Findings
4. **Q4: decision (inference, not law; DL-1786).** S8 to S10 agree that a change of method needs a
   transition: unpaid or part-paid documents at the change must be brought in once, and the vendor
   guidance (S10) leaves it to the user to avoid double counting or omission. LedgerForce cannot do
   that yet. So a change of GST basis is **refused** once the company has anything a BAS reports
   (a posted coded line, a posted payment or refund including a deposit, a single-supply contract,
   or a recorded BAS), in the module under the BAS recording fence and in the database. The only
   exception corrects a basis chosen wrongly at set-up for the whole history while no BAS is
   recorded, no contract exists and no line is coded GST-ADJ: every row changes together, so no
   document crosses a change. A company whose settings already contain a change cannot record a
   BAS for a period that ends on or after it. Checked: contracts (they store the basis, refused even
   for the correction), deposits (history without a tax code), T-0475 snapshots (they exist only
   once a BAS is recorded, which refuses the correction).
5. **Q5: open**, for T-0509 and a registered agent (listed above).
6. **Q6: comparable systems (extracts only).** MYOB documents the risk and leaves the adjustment to
   the user (S10); for Xero no transition behaviour was found (S11); New Zealand's IRD uses an
   explicit adjustment on the return (S13). None was found that converts documents automatically.
   Refusing until LedgerForce can is stricter than these, and avoids a silently wrong BAS.
7. **Q7: the honest way out (decision; text for the release notes, DL-1786; superseded by
   Finding 8, DL-1809).** "LedgerForce cannot
   yet change a company's GST accounting method once it has documents with GST, payments, a
   contract or a recorded BAS. If your company must change method (for example because its
   turnover reaches $10 million, or the ATO moves it), ask a registered tax or BAS agent before the
   change takes effect. Until LedgerForce supports the change, you can keep using it for invoices,
   payments and reports, but prepare and lodge the BAS for periods from the change outside
   LedgerForce with your agent." Nothing is promised about when T-0509 comes.

## Added 2026-12-27 (accounting review 2; DL-1809)

8. **Finding 8: one GST basis per company; the way out for a company on the wrong basis
   (decision, not law; supersedes Findings 4 and 7 for the first release).** Review 2 showed that
   refusing a change "once there is history" let a change be scheduled before the first document
   (GST over-reported by 100.00 when an August invoice is paid in October) and moved over a
   recorded BAS. In the first release a company therefore has one GST basis over its whole settings
   history. The basis is changed only by saving it from the first settings date, which applies it
   to every settings row; that is allowed while every recorded BAS, single-supply contract and line
   coded GST-ADJ was made on that basis (none at all counts as yes). Settings that already hold two
   bases (older data) prepare and record no new BAS from the change on; a BAS already recorded
   still opens, replays, shows what it stored and can be confirmed (accounting review 3 R1,
   DL-1823). Until the company has one basis again, LedgerForce's BASs from the change on must not
   be recorded or relied on.

   Release notes text (review 3 m5, m6, m7): "LedgerForce keeps one GST accounting method (cash or
   accruals) for each company. Choose it with care at set-up. You can change it in the tax settings
   only by saving the other method from the first month, which applies it to the whole history;
   that is possible until the company has a recorded BAS, a single-supply contract or a line coded
   GST-ADJ (a bad-debt write-off or an ATO adjustment of a credit note) made on the other method.
   After that: if the method was wrong from the start, do not record further BASs in LedgerForce;
   prepare and lodge them with a registered tax or BAS agent, and ask the agent whether BASs
   already lodged must be corrected with the ATO. If your company must change method from a date
   (for example because its turnover reaches $10 million, or the ATO moves it), its BASs for
   periods before that date stay right in LedgerForce; prepare those from the change with the
   agent. The agent can work from the company's documents and the general ledger detail report.
   You can keep using LedgerForce for invoices, payments and reports." Each step was checked in
   the product: the first-month save (`PUT /setup/tax`), not recording a BAS, the documents, and
   the general ledger detail report (`GET /gl/detail`; it shows no tax code and no allocation of
   payments to documents, so the agent needs the documents as well). Setting the company up again
   with the right method is **not** offered: LedgerForce has no way yet to create a company (T-0516),
   so the text does not suggest it. Nothing is promised about when T-0509 comes.

## Conclusion

Q1 and Q2 answered; Q2's B1 build is superseded by Finding 4 (the refusal, T-0499). Q3 and Q5 open
for T-0509: no transition rule is built until it is sourced.
