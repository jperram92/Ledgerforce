---
id: RQ-0222
title: Single-supply variation follow-ups - which event orderings are a real hazard, and how a variation's GST is measured (corrected minus previous GST)
status: answered
opened: 2026-12-07
resolved: 2026-12-07
opened_by: claude
linked_tasks: [T-0292, T-0232]
linked_adrs: [ADR-0125, ADR-0089]
superseded_by:
---

# RQ-0222 — Single-supply variation: ordering refusals and the GST of a change

## Question

The AI accounting review of T-0232 / GP-057 (DL-1181) passed with majors, carded as T-0292:

- **Q1 (finding 1, ordering).** DL-1153 refuses a variation dated before the contract's last
  receipt or last variation, and a receipt, final invoice or cancellation dated before the last
  variation. The reviewer says this forces re-dating (wrong BAS period, broken bank
  reconciliation) and that the only real hazard is a first, GST-attributing receipt dated before a
  variation that posted nothing. Which orderings are hazardous, which are not?
- **Q2 (finding 2, change GST).** The GST of a variation is today the GST on the change |Δ|,
  rounded separately per variation, so two +0.05 variations on 10,000.00 give 1,000.02 instead of
  round(10% × 10,000.10) = 1,000.01. What does the law measure, and does the same hold for the
  change on a final invoice (GP-045b/c)?
- **Q3 (minors).** A ±0.04 change (GST rounds to 0.00); variations in single-supply BAS
  preparation; how increases read in journal lists; ADR-0125/RQ-0207/DL-1154 cite migration 0093
  while the file is `0092_ar_single_supply_variation.sql`; a variation dated in a locked period
  (finding 10).
- **Q4.** Can the primary law (GST Act s 19-50, s 19-55, s 29-20) be read from the build
  environment now?

## Sources

| # | Source | Date read | Type | What it says |
|---|---|---|---|---|
| S1 | Probe, `.agent/evidence/T-0292/primary-source-probe.txt` | 2026-12-07 | environment | legislation.gov.au, austlii.edu.au (s 19-50, s 19-55, s 29-20 URLs), jade.io, the Open Australian Legal Corpus mirror, Xero and Odoo help: no response through the proxy (curl exit 56); ato.gov.au law view for s 19-50 / s 19-55: HTTP 403 refusal page. **No primary text was read.** |
| S2 | *A New Tax System (Goods and Services Tax) Act 1999* Div 19 (s 19-10 adjustment events; s 19-50 decreasing adjustment = previous GST amount − corrected GST amount when the previous exceeds the corrected; s 19-55 increasing adjustment = corrected − previous when the corrected exceeds the previous; s 195-1 definitions of *previous GST amount* (the GST on the supply as previously taken into account) and *corrected GST amount* (the GST that would have been payable had the adjustment events been taken into account)); s 29-20(1) adjustment attributed to the period in which the supplier becomes aware of it | — | primary law, **prior knowledge, not re-read** (S1) | The adjustment is a difference between two GST amounts on the whole supply, not GST computed on the change in consideration. |
| S3 | ADR-0089 R11 (Accepted) | 2026-12-07 | ADR (repo) | Per contract invariant: "GST reported on the contract = GST on the final consideration". |
| S4 | GP-057 (Approved), GP-045 (Approved), GP-040 (Approved) — `Docs/accounting/postings.md` | 2026-12-07 | golden (repo) | GP-057 Generalisation: "δ the GST on \|Δ\| by the company rounding rule"; 45b/c post the GST of the change; GP-045 balances: "GST collected for the contract = 10% of the final price". All worked figures use whole-dollar changes (500.00 → 50.00), where both measures agree. |
| S5 | Accounting review of T-0232 as summarised on card T-0292 and in DL-1181 | 2026-12-07 | independent review (repo) | Finding 1 (ordering) and finding 2 (change GST, +0.05 twice → 1,000.02 vs 1,000.01, "use corrected GST minus previous GST", the same for GP-045b/c); minors listed in Q3; the reviewer re-derived GP-057 and found its figures unchanged under the corrected measure. |
| S6 | `single-supply.ts`, `single-supply-variation.ts`, `single-supply-final.ts`, `single-supply-cancel.ts`, `single-supply-reversal.ts`, migration `0092_ar_single_supply_variation.sql` | 2026-12-07 | code (repo) | Attribution (GP-040a) = GST on the known net by `computeTax` (one line, company rounding); a variation posts `gstOn(|Δ|)`; the final invoice change posts `gstOn(|Δ|)`; row CHECK `sign(change_tax) * sign(change_net) >= 0`, `change_tax = 0 OR entry_id IS NOT NULL`. The file is 0092 (0093 is `ap_inbound_delivery_receipt`). |
| S7 | `packages/ledger/src/period.ts` (`resolvePostingDate`, lock-date policy) and `period-matrix.ts` | 2026-12-07 | code (repo) | A posting dated in a period that does not allow its source type is refused PERIOD_LOCKED under the default `reject` policy (or moved to the first open date under `post_to_first_open_date_with_note`); the database trigger is the last line of defence. |
| S8 | Comparable systems (public help as known to the builder; not re-fetched, S1) | — | prior knowledge | Xero, MYOB, QuickBooks Online and Odoo compute the GST of a credit note or additional invoice on its own lines (the change), rounded per document; none keeps a single attributed GST figure for a contract before invoicing. SAP SD re-prices the whole billing document and posts the difference of the condition values. LedgerForce's GP-040 register keeps one attributed GST figure per contract, so the statutory difference (S2) and R11 (S3) apply directly; the per-document rounding of other products is the reason their totals can drift by a cent. |

## Findings

**Q1 — ordering.** What each back-dated event actually does (S6):

1. *A first, GST-attributing receipt (accruals, nothing attributed) dated before a variation that
   posted nothing.* GP-040a attributes the GST on the contract's **current** known net, which
   already includes that later-dated variation: the receipt reports, in its own (earlier) period, a
   price that was not agreed until later. **Hazard — refused** (the reviewer's case).
2. *The mirror: a variation dated before the attribution date of a contract that is already
   attributed.* On its date nothing was attributed, so the law would have the attribution include
   it; the posted attribution (immutable) does not, and posting δ on the variation date reports
   GST in a period before the supply's GST was attributed at all. It is the same hazard seen from
   the variation (attribution and agreed price out of order). **Refused**; the correction is the
   existing path: reverse the attributing receipt (T-0231, allowed while no variation is posted),
   record the variation, re-record the receipt.
3. *A later receipt (GP-040b) or a cash-basis receipt (GP-020) dated before a variation.* Its GST
   is the GST part of the money received (receipt × rate / (1 + rate)); nothing in it depends on
   the variation except the R5 limit and the completing receipt's residue, both evaluated at the
   time of recording against the then-known total. **Not a hazard — allowed.**
4. *A variation dated before a later receipt (40b) but on or after the attribution.* It posts its
   own adjustment in the period of agreement (s 29-20(1)); the 40b receipts do not depend on it.
   **Allowed.** A variation dated before the contract's last variation: each posts its own
   difference on its own date; nothing earlier is recomputed. **Allowed.**
5. *A final invoice dated before a variation.* Its lines are the document's own figures and must
   equal the (varied) contract total (VARIATION_NOT_ON_INVOICE_DATE otherwise); GP-045a reports no
   new GST, GP-022a reports GST on its own lines. The variation's δ stays reported on its own date.
   **Allowed.** *A cancellation dated before a variation* removes N and T as they stand when it is
   recorded (GP-044), each entry in its own period. **Allowed.**
6. Unchanged: dates before the contract; reversing the attributing receipt after a posted
   variation (VARIATION_AFTER_ATTRIBUTION); a final invoice before the last receipt (pre-existing,
   not part of DL-1153).

**Q2 — change GST.** Under Div 19 (S2, unread, prior knowledge) the adjustment is the difference
between the GST on the supply as previously taken into account and the GST that would have been
payable on the corrected consideration. With T the contract's attributed GST (attribution plus
posted variations) and N + Δ the varied net:

  δ = round(rate × (N + Δ)) − T   (company rounding rule, one line)

which is the reviewer's "corrected GST minus previous GST" and is exactly what ADR-0089 R11
(S3) requires: after any sequence of variations the GST reported on the contract equals
round(rate × final net). For GP-057's figures (10,000.00 → 10,500.00 / 9,500.00, T = 1,000.00)
round(1,050.00) − 1,000.00 = 50.00 and round(950.00) − 1,000.00 = −50.00, unchanged; stacked
11,000.00 → 10,200.00 still gives −80.00. The +0.05 case: round(1,000.005) − 1,000.00 = 0.01, then
round(1,000.01) − 1,000.01 = 0.00 — final GST 1,000.01 (not 1,000.02). A change whose δ is 0.00
still posts its coded CUSTOMER_PREPAYMENTS line (tax 0.00) so G1 carries it (DL-1154).
The same measure applies to the change on the final invoice (GP-045b/c): the invoice's fixed GST
is round(rate × final net) and the change line carries round(rate × final net) − T; 45b/c figures
(50.00) are unchanged.
Edge: T is always round(rate × known net) for contracts built under this rule, so δ has the sign
of Δ or is zero. A contract whose T drifted under the old rule (pre-release data only) could give
a δ of the opposite sign; the row CHECK forbids that, and the variation then posts δ = 0.00 (its
coded line only) rather than a reversal of an earlier variation's rounding — recorded, not hidden.

**Q3 — minors.** (a) A ±0.04 change on 10,000.00: round(1,000.004) − 1,000.00 = 0.00 → the coded
line with tax 0.00 is posted, no GST lines, G1 ±0.04, 1A 0.00. (b) BAS preparation lists the
variations dated in the period (contract, previous and varied net, change, GST, whether a journal
was posted, the adjustment-note flag) so the preparer sees why G1/1A moved. (c) Journal lists show
the entry memo or line memo (GL detail, `ledger-detail.ts`); the source type of an increase is
`ar_prepayment`, which reads as a prepayment. Each variation line gets a line memo starting
"Contract variation" (and the entry memo keeps it), so every journal list names it. (d) Migration
number: the variation table is created by `0092_ar_single_supply_variation.sql`; ADR-0125, RQ-0207
and DL-1154 say 0093. Files are never renamed (directive 6); a DL entry records the correct number.
(e) Locked period: a variation that posts (attributed accruals contract) goes through the posting
engine, so under the default `reject` policy it is refused PERIOD_LOCKED with nothing written (the
row is inserted after the post in the same transaction); a variation that posts nothing changes no
reported figure and is accepted in a locked period (the later receipt or invoice reports it in its
own open period).

**Q4 — primary law.** Not readable (S1). The measure in Q2 rests on prior knowledge of Div 19,
the Accepted ADR-0089 R11 invariant and the independent review; this record does not claim a
reading. The reading is carded as T-0350 (with T-0284 AC-11, primary-law reading).

## Conclusion

Narrow DL-1153: refuse only (1) a first, GST-attributing receipt dated before a variation that
posted nothing and (2) its mirror, a variation dated before the attribution date of an attributed
contract; allow every other order (supersede DL-1153 by DL-1360). Measure a variation's GST, and
the change GST of GP-045b/c, as round(rate × varied net) − current attributed GST (DL-1361); a new
golden GP-060 states the measure with the +0.05 worked example (the zero-GST variation is a new
two-line table); GP-057 and GP-045 tables are unchanged. Minors as Q3 (DL-1362, DL-1363).

## Addendum A (2026-12-07) — accounting review 1 of T-0292

Source: `.agent/evidence/T-0292/accounting-review-1.md` (independent AI accounting review, FAIL on
B1–B3; C1–C6 confirmed, GP-060 re-derived exactly). The body above is not edited; this addendum
corrects it.

- **Q1 items 4 and 5 are withdrawn (B1–B3, DL-1406).** The varied net is an absolute figure
  measured against the net as recorded, so a variation dated before the last variation rebases on
  a later-agreed price (the final price would depend on recording order; its document would show a
  "previous net" that did not exist on its date). A final invoice or cancellation dated before a
  variation consumes N and T that include a later-agreed price (wrong BAS period and adjustment
  amount; e.g. a July cancellation removing GST that August reports). Restored invariant: every
  document's figures are the contract's figures as at its own date. Items 3 and the "variation
  after the attribution but before a later receipt" part of item 4 stand.
- **Q1 item 2, remedy (M1, DL-1407).** The remedy "reverse the attributing receipt, record the
  variation, re-record the receipt" needs every later receipt reversed last in, first out; it fails
  when the attribution's period is locked (PERIOD_LOCKED) and after any posted variation
  (VARIATION_AFTER_ATTRIBUTION). In law the attribution is then an error in its own period, not an
  adjustment (ATO "making adjustments" page, search extract only). The refusal stays; its message
  names these dead ends; posting the GP-057 lines dated at the attribution date as a correction is
  carded as T-0351 (needs the ATO correcting-GST-errors guidance and a golden).
- **Q3(e), lock policy (M2, DL-1408).** Under `post_to_first_open_date_with_note` the engine moves
  the entry; the GST-ADJ coding and BAS preparation now follow the entry's date (`movedFrom` names
  the variation date). Under `reject` the finding stands.
- **Q2 edge, drift (m1, DL-1414).** The 0.00 fallback is no longer silent: the residue is refused
  GST_DRIFT and listed in BAS preparation. A residue cannot arise in current data (monotone
  rounding; one immutable tax-code row per contract, migration 0032), only from pre-T-0292 data.
- **m2 (R5 limit).** A receipt dated before a later increase is limited by the total as recorded
  (the varied total), not as at its date. Accepted: the cash is real, R5 protects against receipts
  above the contract, and a receipt cannot be refused for a price agreed later.
- **m4.** On the GP-022 paths the change GST recorded on the finalisation row (`price_change_tax`)
  stays the GST on |Δ|; it is not posted or printed as the change's GST (indicative only). The
  posted figure on the attributed path is the DL-1361 difference.
- **m5.** The corrected GST uses the contract's tax-code row, whose rate cannot change (a rate
  change is a new row and id; the variation then refuses "tax code not in force").
- **m3, section numbers (note).** S2 above says s 19-50 is the decreasing and s 19-55 the
  increasing adjustment. The reviewer recalls increasing adjustments for supplies at s 19-40 (amount
  s 19-45) and decreasing at s 19-50 (amount s 19-55). Neither reading was verified against the
  Act; the citations in S2 and Q2 are to be read as "Div 19 (s 19-40 to s 19-55)" until T-0350
  reads the text. The measure (previous vs corrected GST amount) is unaffected.

## Addendum B (2026-12-15): Div 19 read from search extracts of the statute (RQ-0246, T-0350)

RQ-0246 read search extracts of the statute and the ATO rulings; the full text was still
unreachable. The body and Addendum A are not edited. Corrections and confirmations:

- **Section numbers.** s 19-40 says where an adjustment arises and defines the *corrected GST
  amount*. s 19-45 defines the *previously attributed GST amount*. s 19-50 is the **increasing**
  adjustment and s 19-55 the **decreasing** adjustment. S2 above had s 19-50 and s 19-55 the wrong
  way round and used the term "previous GST amount". Read S2 and Q2 with these numbers.
- **Measure.** The DL-1361 measure is confirmed. GP-060 stands.
- **Ordering.** DL-1360 as amended by DL-1406 and DL-1407 is confirmed by s 19-45 ("previously
  attributable") and s 29-20(1).
- **Decision.** DL-1546.
