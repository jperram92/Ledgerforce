# Accounting review — T-0301 (GP-059 credit note on a single-supply final invoice; zero-GST cancellation guard)

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

- Scope: merge eab5987 against b976e2f: GP-059 (`Docs/accounting/postings.md`), RQ-0213, ADR-0124
  amendment A1, DL-1255..1259, `packages/modules/ar/src/credit-notes.ts`
  (`finalisedContractAttribution`, `creditNoteJournal`), `single-supply-cancel.ts` (zero-GST
  guard), `single-supply.ts` (comment move), `tax/src/credit-note-bas.ts` (doc only), tests
  `ar/src/credit-note-bas.db.test.ts` (SS-PLAT-258/259), `credit-note-bas.prop.db.test.ts`
  (two-line property), `tax/src/credit-note-bas-preparation.db.test.ts` (SS-PLAT-260).
- Builder: claude. Reviewer: a claude sub-agent acting as accountant-reviewer. Because the reviewer
  is the same provider family, this review is additional evidence only. It does **not** replace
  the cross-provider review.
- Branch claude/loving-lovelace-nozqpk @ eab5987. Date 2026-12-06. Read-only. I ran no tests. I
  relied on the committed evidence in `.agent/evidence/T-0301/`: db 2082/2082, unit 1287/1287,
  targeted 16/16, RED captures for AC-1/AC-2.

## Verdict: PASS (no BLOCKER, no MAJOR, 5 MINOR)

M1 from T-0283 is fixed correctly. GP-059 re-derives exactly. The zero-GST guard is right on both
cancellation branches. GP-022a and the cash basis are unaffected by construction. The open points
are test coverage and wording, not treatment.

Not verified: primary law. My own attempt on 2026-12-06 failed the same way as the builder's: the
ATO "How to make adjustments" page returned HTTP 403, and www.legislation.gov.au did not resolve
(it is outside the allowed network domains). The legal points below rest on search-result extracts
and accounting inference, and are labelled that way.

## 1. Entity and assumptions

Demo Co is an Australian GST-registered company on the accruals basis. It lodges monthly with
`credit_note_bas = ato_adjustment`; the quarterly variant is the control case. The rate is 10%.
The contract is GP-040: 10,000.00 + GST 1,000.00, with the whole GST attributed at the first
receipt on 2026-11-10. The GP-045a final invoice INV-000171 was issued on 2026-12-15, and 6,600.00
had been received. BAS labels come from the stored tax codes (`bas.ts`). On accruals, the GST-ADJ
base line is ignored and the GST-ADJ tax line goes to 1B when it is a debit.

## 2. Re-derivation of GP-059

The credit note is for 500.00 on line 1, and the GST is 500.00 × 10% = 50.00. Its accounts are
the same as GP-005's:

| # | Account | Dr | Cr | Code | Party |
|---|---|---:|---:|---|---|
| 1 | product:PROFESSIONAL_SERVICES.revenue | 500.00 | | GST-ADJ (tax 50.00) | Acme |
| 2 | tax:GST.collected | 50.00 | | GST-ADJ | — |
| 3 | system:AR_CONTROL | | 550.00 | — | Acme |
| | Total | 550.00 | 550.00 | | |

- Balanced. Matches the golden line for line.
- Subledger: INV-000171 had 4,400.00 open (GP-045a: 11,000.00 − 6,600.00). After the credit item of
  −550.00 it has 3,850.00 open, which is the same as the GP-045c open amount. ✓
- Attributed date: min(2026-12-15, 2026-11-10) = 2026-11-10. That is before the December period
  starts, so `adjustmentCoding` returns GST-ADJ.
- BAS for December, accruals:

  | Setting | G1 | 1A | 1B | 1A − 1B |
  |---|---:|---:|---:|---:|
  | `ato_adjustment` | 0 | 0 | +50.00 | −50.00 |
  | `net` (GP-005) | −550.00 | −50.00 | 0 | −50.00 |

  Net GST payable is identical under both settings. ✓
- Over both periods, G1 = 11,000.00 (November) and the 550.00 sits at worksheet G18. This is the
  ATO accounts-method presentation (from the T-0283 search extract, not primary text). G18 is still
  worksheet-only (T-0299).
- Consistency check: GP-045c (a reduction on the invoice date) gives December 1B +50.00 under
  `ato_adjustment` (GP-058c). The same reduction made as a credit note five days later now gives the
  same presentation. Before T-0301 it gave G1 −550 / 1A −50. ✓

## 3. Findings

| # | Item | Verdict | Severity | Source | Reasoning | Proposed action |
|---|---|---|---|---|---|---|
| 1 | Q1: date by min(invoice entry date, contract attribution) | CONFIRMED | — | GP-040a, GP-045, GP-058c; ADR-0124 R2/R4; `credit-notes.ts:302-315,390-405`; `single-supply-reversal.ts:166` (receipt reversal refused once finalised); `single-supply-variation.ts:119`; ATO search extract (adjustments 1A/1B); inference that a Div 19 adjustment is measured against the "previously attributed GST amount" (not read) | The GST a credit on a GP-045 invoice reduces is the contract's GST, which GP-040a attributed. The invoice is not a new attribution. Comparing the contract's attribution with the credit's BAS period is the same test R4 uses for cancellation, refund, final-invoice change and variation. The selection condition (`gstBasis = accrual && attributedTax !== null`) is the same predicate `single-supply-final.ts:240` uses to choose GP-045 over GP-022a. A finalised contract can no longer have its receipts reversed or be varied, so this predicate and the attribution date are frozen at finalisation. That means re-reading them at credit-note time is stable. For GP-045 the attribution always precedes the invoice, so `min` always resolves to the attribution. Keeping `min` as a defensive form is harmless. The quarterly control (same quarter → GP-005) is right. | None |
| 2 | Q3 simplification: a credit on a final invoice that carried a price increase is also dated by attribution | CONFIRMED (acceptable; arguably the correct reading, not only a simplification) | — | GP-045b, GP-058c/d; RQ-0213 Q3; inference | Take the mixed case: attribution in November; final invoice on 15 Dec with +500/+50 (coded GST-ADJ, so 1A +50); credit on 20 Dec of 200/20 (coded GST-ADJ, so 1B +20). The payable is +30, the same as netting would give. The alternative is a single 1A +30 adjustment. Both are adjustments to one supply whose GST was first attributed in November, so reporting each event under the accounts method is defensible. The cases where the attribution and the increase fall in the same BAS period net throughout. Splitting a credit note by GST origin would add a sub-line rule with no BAS payable effect. | None. If T-0299 ever nets same-supply adjustments in one period, revisit together with T-0283 finding 9. |
| 3 | Q5: zero-GST guard on cancellation | CONFIRMED on both branches | — | DL-1207, DL-1256; `single-supply-cancel.ts:232-282`; SS-PLAT-259 | Each guard tests the GST of its own decrease: agreed → `attributed` (= `decreaseTax`), undecided → `unbilled` (= `decreaseTax`). In the undecided branch, `unbilled < 0` and `notReceived ≤ 0` are already refused, and the both-zero case posts nothing. So the guard is reachable exactly when `notReceived > 0 && unbilled = 0`, and the decrease then keeps GST code / tax 0.00, which reduces G1 by its net and matches the GP-040a G1 it reverses. The GST_COLLECTED line is zero and dropped by `signed`, so no orphan GST-ADJ line can remain. The test fixture (0.04 net, 0.02 received) leaves attributed 0.00 and unbilled 0.00, and covers both branches. | None |
| 4 | Q4: GP-022a and cash basis | CONFIRMED by construction; **not regression-tested** | MINOR | `credit-notes.ts:302-315`; `single-supply-final.ts:22-27,240`; `credit-note-bas.ts:89` | A cash contract makes `finalisedContractAttribution` return null, and `adjustmentCoding` returns null on cash anyway. Accruals with nothing attributed (no receipt, or its only attributing receipt reversed before finalisation) make the lateral join return no row. `attributedTax` is then null, so the invoice entry date applies, which is right because GP-022a attributes its GST on its own date. Ordinary invoices have no finalisation row, so they are unchanged (the SS-PLAT-252 regressions pass). No test pins the GP-022a cases, however. The most valuable one is a contract whose November attributing receipt was reversed: its stale `single_supply_attribution` row must not date a December credit to November. | Add DB cases to SS-PLAT-258: (a) accruals contract, November receipt reversed in November, GP-022a final invoice 15 Dec, credit 20 Dec → GP-005 coding; (b) a cash-basis contract on the same dates → GP-005 coding. Draft DL-1265. |
| 5 | GP-059 "Documents" bullet: the credit note "names … the contract's GST attribution of 2026-11-10" | Not implemented or tested | MINOR | GP-059; `credit-notes.ts` (no document change in the diff); `apps/web/src/sales/CreditNotePage.tsx` (no attribution field); ATO adjustment-notes search extract (an adjustment note must identify the adjustment; the attribution date is not a listed particular, inference) | The journal and BAS are unaffected. Citing INV-000171 is probably enough for adjustment-note purposes (unverified). The golden promises a document particular that the code does not produce, so a reader of GP-059 would expect a field that does not exist. | Approved text may not be edited. Either implement the reference (credit-note view/PDF shows "adjusts GST attributed 2026-11-10 on contract <ref>" when `finalisedContractAttribution` is non-null), or record in the next golden successor that the attribution reference is optional and not yet rendered. Draft DL-1266. |
| 6 | Two-line property (review minor 6 / finding 13) | Partially addressed | MINOR | `credit-note-bas.prop.db.test.ts:146-241`; T-0283 finding 13 | The new property uses two *taxable* product lines (services, subscription). It does prove the per-line zero-GST rule and the identical 1A − 1B. Finding 13 asked for a taxable + GST-free mix, where the GST-free line keeps its code and can push G3 negative (`NEGATIVE_LABEL_UNPRESENTABLE`). That case is still uncovered. DL-1259 describes it as "minor 6" without noting the gap. | Carry the GST-free mixed generator to T-0299 explicitly. Draft DL-1267. |
| 7 | RQ-0213 comparable-systems evidence | Weak | MINOR | RQ-0213 source 6; AGENTS.md §6 delegation conditions | The comparison with SAP/Oracle-style "tax point of the reference document" comes from prior knowledge and was not re-checked. RQ-0213 labels it that way and does not rely on it. The delegation asks the research to cover how comparable systems behave. | When primary access is available, re-check one vendor doc (for example SAP S/4HANA tax reporting date on credit memos referencing the billing document) and amend RQ-0213. No code change. |
| 8 | ADR-0124 amendment A1 (strike-through of the "Bad" consequence, R4 refinement) | CONFIRMED | — | ADR-0124 A1; DL-1258 | The decision and rules text are untouched. The withdrawn text is kept, and the refinement is additive and backed by GP-059. This is consistent with the repo's addendum practice (ADR-0089 addendum A). | None |
| 9 | Q6 mixed-month BAS (SS-PLAT-260) | CONFIRMED | — | `bas-presentation.ts`; test | Raw G1 −220 / 1A −20 / 1B +20 is presented as G1 0 / G18 220 / 1B 40. 1A − 1B is −40.00 before and after presentation. G18 omits the GP-058a 220.00 (T-0299, known). | None |

## 4. Proposed superseding journals

None. GP-059 is correct as approved. No account, amount, party or code needs to change.

## 5. Draft decision-log entries (report only, not written to the repo)

- **DL-1265** (accounting/test): pin GP-022a and the cash basis for credit notes on final invoices.
  Add SS-PLAT-258 cases: an accruals contract whose attributing receipt was reversed before a
  GP-022a final invoice, and a cash-basis contract. Each credit in the invoice's month keeps the
  GP-005 coding. Why: finding 4. The rule depends on the lateral "attribution in force" filter, and
  no test ties it to credit notes.
- **DL-1266** (accounting/document): the GP-059 adjustment-note reference to the contract
  attribution is either rendered on the credit-note document/PDF when the credited invoice
  finalises an attributed contract, or declared optional in the next golden successor. Why:
  finding 5.
- **DL-1267** (test): the GST-free + taxable mixed credit-note generator (T-0283 finding 13) moves
  to T-0299 explicitly. DL-1259's "minor 6" is noted as covering taxable-only lines. Why: finding 6.

## 6. Sources, limits and follow-up

- Read directly: GP-005, GP-029, GP-040, GP-041, GP-045 and GP-058/059 in `postings.md`;
  RQ-0213; the ADR-0124 diff; DL-1255..1259; the code and tests listed in the scope; the T-0301
  evidence files; and the T-0283 accounting review.
- Primary law: not reachable. My attempts on 2026-12-06 were the ATO "how to make adjustments" page
  (HTTP 403) and the legislation.gov.au GST Act compilation C2004A00446 (DNS refused in this
  session). These search extracts were retrieved 2026-12-06 and were not verified against primary
  text:
  - The GST Act table of contents lists s 29-20 as "Attributing your adjustments".
  - Under s 29-20(3), a decreasing adjustment needs an adjustment note held before it is
    attributed, unless it is $75 or less. This concerns the timing of the note and not the BAS
    label.
  - [ATO adjustment notes](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/adjustment-notes)
  - [ATO making adjustments (legacy)](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/in-detail/managing-gst-in-your-business/reporting-paying-and-activity-statements/making-adjustments-on-your-activity-statements)
- Inference limits:
  - The reading that a Div 19 adjustment compares against the "previously attributed GST amount"
    by attribution period is my inference and is unverified.
  - A change of GST basis after finalisation (accruals contract, credit note on the cash basis) is
    a pre-existing edge. `adjustmentCoding` nets it. Transitional basis-change rules were not
    researched, and this is out of T-0301 scope.
- Follow-up checks:
  - Once legislation.gov.au is allowed, confirm the s 19-10 / s 195-1 wording in RQ-0212/0213.
  - Confirm the golden approval record (commit 66ccc60, DL-1255) reaches `main` before GP-059
    counts as approved under ADR-0047.
