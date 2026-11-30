---
id: RQ-0207
title: Single-supply contract variation agreed before the final invoice - journal, timing, varied total for receipts, final invoice and cancellation after a variation, refusals and the record
status: answered
opened: 2026-11-30
resolved: 2026-11-30
opened_by: claude
linked_tasks: [T-0232, T-0204, T-0217, T-0205, T-0218]
linked_adrs: [ADR-0089, ADR-0125]
superseded_by:
---

# RQ-0207 — Single-supply contract variation dated at agreement

## Question

T-0232 (T-0204 AC-6 rest, accounting review of T-0168 finding 7): on the accruals basis a price
change is attributed to the period in which the supplier becomes aware of it, so a variation agreed
before the final invoice belongs to the period of agreement, not to the invoice period. Today
`finaliseSingleSupply` refuses a final price that differs from the contract unless the variation
was agreed on the invoice date (VARIATION_NOT_ON_INVOICE_DATE). The card's open questions:

- **Q1** What does the variation itself post on an accruals contract whose GST is already
  attributed (GP-040a)? Does the delta GST move through GST_ATTRIBUTED_UNBILLED? Revenue or the
  contract liability?
- **Q2** In which period is it reported, and what does a decrease need (adjustment note)?
- **Q3** What is posted when nothing is attributed yet (accruals before any receipt, or after the
  attributing receipt was reversed) or on the cash basis?
- **Q4** How is the varied total recorded for receipts (ADR-0089 R5, review finding 7 "allow R5 to
  use the varied total", T-0205)?
- **Q5** What does the final invoice post after a variation?
- **Q6** What does a cancellation post after a variation?
- **Q7** What is refused?
- **Q8** Source types, the record and the document particulars.
- **Q9** Can the primary law be read from the build environment now?

## Sources

| # | Source | Date read | Type | What it says |
|---|---|---|---|---|
| S1 | GP-040, GP-044, GP-045 (Approved), GP-029 — `Docs/accounting/postings.md` | 2026-11-30 | golden (repo) | 40a attributes the whole GST by a coded line on CUSTOMER_PREPAYMENTS with an uncoded contra for the consideration not yet received and the GST not received on GST_ATTRIBUTED_UNBILLED; 44c removes unbilled attribution by the mirror shape with adjustment-note particulars; 45b/c post a price change agreed on the invoice date as a coded revenue line with its GST; GP-045 says "A variation agreed on an earlier date is posted by a contract-variation document on its own date". |
| S2 | Accounting review of T-0168, `.agent/evidence/T-0168/accounting-review-20261116.md`, finding 7 (and 8, 15) | 2026-11-30 | independent review (ATO web extracts) | "on accruals you report an adjustment in the period you become aware of it (s 29-20(1))"; "If the variation was agreed in an earlier period, the adjustment belongs to that earlier period"; recommends "a contract-variation document dated at agreement that posts the delta adjustment lines on that date" and "Allow R5 to use the varied total". Finding 8: adjustment note not required at or under $75 GST (s 29-80), harmless to issue. Finding 15: a price below the cash received has no golden. |
| S3 | ADR-0089 R2, R5, R6, R7, R11 and addendum A; RQ-0171 + addendum A; RQ-0178 Q4 (particulars); RQ-0184 (cancellation) | 2026-11-30 | ADR / research (repo) | R5 refuses receipts above the contract total; R6 (addendum A) a price change only for a variation agreed on the invoice date, other dates need the variation document; R11 per-contract invariant Σ unbilled = attributed GST − GST received − GST cleared, GST reported = GST on the final consideration. |
| S4 | `Docs/research/research_notes/AASB decisions confirmed by law/gst_decisions.md` (lines 150–160) | 2026-11-30 | repo research notes | Comparable software (Xero, QBO, Zoho) dates a credit note on its own date and reduces G1/1A in the credit note's period regardless of the original invoice's period. |
| S5 | `Docs/research/research_notes/AASB alignment of LedgerForce postings/revenue_and_receivables.md` (GP-005 row) | 2026-11-30 | repo research notes | Price concessions and scope reductions are variable consideration or contract modifications (AASB 15), not impairments. |
| S6 | AASB 15 paras 18–21 (contract modifications), 31/38 (revenue when, or as, a performance obligation is satisfied), 106 (contract liability) | — | prior knowledge, **not re-read** (host unreachable, S8) | A price change on a contract whose single performance obligation is not yet satisfied is accounted for as part of the existing contract; revenue is recognised when the obligation is satisfied (here at completion, point in time). |
| S7 | Comparable systems (public help documentation as known to the builder; not re-fetched, S8) | — | prior knowledge | Xero, MYOB, QuickBooks: a change to a document already reported for GST is a new dated document (credit note or additional invoice) in its own period, never an edit of the earlier one; money received in advance is shown on the final invoice. Odoo: an increase on a confirmed order is a new order line invoiced later, a decrease after invoicing is a credit note dated on its date. SAP SD billing plans: a price change before final billing changes the final bill; down-payment requests keep their own tax. None has an accruals-basis "whole supply attributed before invoice" register, so the variation's journal follows LedgerForce's own GP-040/GP-044 mechanism. |
| S8 | Probe, `.agent/evidence/T-0232/primary-source-probe.txt` | 2026-11-30 | environment | ato.gov.au 403; legislation.gov.au, aasb.gov.au, austlii.edu.au, Xero and Odoo help: no response through the proxy. |

## Findings

**Q1 — journal after attribution.** At GP-040a the whole GST on the known total was reported and the
consideration not yet received was carried as an uncoded contra on CUSTOMER_PREPAYMENTS, the GST
not yet received on GST_ATTRIBUTED_UNBILLED. A variation changes the consideration that is not yet
received (R5 forbids receipts above the total, so the change is always unreceived when agreed).
The same mechanism expresses it without new accounts or codes:

- increase Δ with GST δ: Dr CUSTOMER_PREPAYMENTS uncoded Δ (consideration not yet received) /
  Dr GST_ATTRIBUTED_UNBILLED δ / Cr CUSTOMER_PREPAYMENTS coded Δ (tax δ) / Cr GST collected δ —
  the 40a shape without cash;
- decrease Δ with GST δ: Dr CUSTOMER_PREPAYMENTS coded Δ (tax −δ) / Dr GST collected δ /
  Cr CUSTOMER_PREPAYMENTS uncoded Δ (consideration never to be received) /
  Cr GST_ATTRIBUTED_UNBILLED δ — exactly the 44c shape for a part of the price.

So yes, the delta GST moves through GST_ATTRIBUTED_UNBILLED: it is reported but not yet received,
which is what that account holds (R11). The card suggested the GP-045b/c delta lines (coded
**revenue**). Revenue is not used: the single performance obligation is satisfied only at
completion (S6), the final invoice recognises the whole varied price as revenue (Q5), and revenue
at agreement would recognise revenue before performance and force the final invoice to split
revenue already recognised from the rest. The coded line therefore sits on CUSTOMER_PREPAYMENTS,
net zero on that account, as at 40a. The BAS effect is identical to 45b/c (code-driven: the coded
line gives G1 ±(Δ + δ), 1A ±δ), only dated at agreement. The CUSTOMER_PREPAYMENTS balance stays
equal to the net received; GST_ATTRIBUTED_UNBILLED becomes (T + δ) − GST received.

δ is the GST on |Δ| by the company's rounding rule, as GP-045b/c compute the change's GST; the
contract's attributed GST becomes T + δ and is "fixed" from then on (the final invoice shows it).

**Q2 — timing and the decrease's note.** The adjustment is attributed to the period in which the
supplier becomes aware of it (S2, s 29-20(1) per the ATO extract): the variation date, the date the
parties agree the change. A decrease is a decreasing adjustment, needing an adjustment note above
$75 GST (s 29-20(3)/s 29-80, S2); as for 45c and 44a/c (AC-10) the document carries the
particulars also within the threshold: title "Adjustment note", reason, decrease net/GST/gross,
the earlier document it adjusts (the contract's attribution), whether it is within the threshold.
The supplier identity/ABN and the recipient are on the company and the contract (RQ-0178 Q4).

**Q3 — nothing attributed, or cash basis.** Nothing has been reported on the contract price:
accruals before any receipt (or after the attributing receipt was reversed, T-0231) reports GST at
the first receipt on the then-known total; the cash basis reports GST only on money received
(GP-020) and the final invoice is GP-022 on the final price. A variation then has no GST effect and
**posts no journal**; it only changes the known total, as DL-1040 already treats a change on the
GP-022 paths ("the price is simply the price", no adjustment-note particulars). The next first
receipt attributes GST on the varied total (GP-040a), the cash-basis final invoice applies GP-022.

**Q4 — varied total for receipts.** The contract's known total is the original total plus the
signed changes of its variations; its attributed GST is the attribution's GST plus the GST of the
posted variations. Receipts are limited by the varied gross total (R5 as the review asks), and the
receipt that reaches it takes the remaining varied GST (no residue, R11).

**Q5 — final invoice after a variation.** The invoice lines equal the varied known total, so there
is no price change on the invoice: GP-045a with the varied amounts — Dr AR the whole tax invoice
(varied net + fixed GST T + δ) / Dr CUSTOMER_PREPAYMENTS (net received) / Cr revenue uncoded (the
varied net) / Cr GST_ATTRIBUTED_UNBILLED (its actual balance) / Cr AR (cash received, allocated):
"the final invoice then shows the varied price with no further GST" (card). A further change
agreed on the invoice date still posts 45b/c on top of the varied total.
VARIATION_NOT_ON_INVOICE_DATE stays for a final price that differs from the (varied) contract
total without being agreed on the invoice date — the variation document is the way to record an
earlier agreement; the error message now says so.

**Q6 — cancellation after a variation.** GP-044a/c are stated with N the known net, T the attributed
GST, Rn/Rt/Rg the received amounts and U the unbilled balance (RQ-0184 Q3). With N and T the
varied values the same lines remove exactly what was reported (original attribution + variation)
and leave every contract balance at zero (44a) or the cash held (44c). No new journal shape.

**Q7 — refusals (nothing written).** A variation on a finalised or cancelled contract
(CONTRACT_NOT_OPEN, card AC-3); a varied gross total below the cash received (BELOW_CASH_RECEIVED,
card AC-3 — "until a golden covers it": the refund of the difference would need a credit/refund
golden); no change, a varied net ≤ 0 or not whole cents, a reason not 1–500 characters, a date
before the contract, its last receipt or its last variation (INVALID_SINGLE_SUPPLY); a basis in
force on the variation date that differs from the contract's (BASIS_CHANGED, R8). Because a variation
is then the latest dated event on the contract, receipts, the final invoice and the cancellation
are dated on or after the last variation (otherwise a later-recorded earlier-dated receipt would
attribute the varied total in an earlier period). Reversing the attributing receipt after a posted
variation is refused (VARIATION_AFTER_ATTRIBUTION): the reversal mirrors 40a only, the variation's
GST would stay reported with nothing attributed, and the next receipt would attribute the varied
total again; no golden covers undoing both. A variation is corrected by a further variation.

**Q8 — source types and record.** Increase: source `ar.prepayment` (stored `ar_prepayment`,
source id the contract) — it is an attribution on the contract like 40a, with no AR line.
Decrease: source `ar.credit_note` — the adjustment-note document, as 44a/c. A new immutable
tenant-owned table `app.single_supply_variation` (migration 0093) holds one row per variation:
date, signed net change, signed GST posted (0 when no journal), entry (NULL when no journal),
reason, idempotency key, creator; RLS ENABLE + FORCE, lf_app SELECT/INSERT only, UPDATE/DELETE
raise, CHECKs for whole cents, non-zero change, sign of GST = sign of change, an entry
whenever GST is posted (a change whose GST rounds to 0.00 on an attributed contract still posts
its coded line on CUSTOMER_PREPAYMENTS so G1 carries it, and keeps its entry). The contract view derives the varied totals from it.

**Q9 — primary law.** Not readable (S8): s 29-20, s 19-10, s 29-80, AASB 15 remain unread from this
environment; the findings rely on the review's ATO extracts (S2) and the Approved goldens' own
reasoning, not on a new reading. Recorded, not claimed; the AC-11 primary-law reading stays with
T-0218.

## Conclusion

A contract variation is a document dated at agreement. On an accruals contract with the GST
attributed it posts GP-057a (increase, 40a shape without cash, `ar.prepayment`) or GP-057b
(decrease, 44c shape, `ar.credit_note`, adjustment-note particulars even within $75), reported in
the variation's period. Without attribution, or on the cash basis, it posts nothing and changes
the known total. Receipts, the final invoice (GP-057c/d = GP-045a with the varied totals) and the
cancellation (GP-044 with N, T varied) use the varied totals. Refusals as Q7. Golden GP-057
approved under DL-0263 (DL-1151); ADR-0125 records the treatment (DL-1150).
