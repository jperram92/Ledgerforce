---
id: RQ-0206
title: Single-supply BAS preparation — presentation of a netted negative label (G18/G7), basis guard, aged unbilled GST report, supply patterns, error-correction labelling, slice
status: answered
opened: 2026-11-30
resolved: 2026-11-30
opened_by: claude
linked_tasks: [T-0218, T-0283, T-0284]
linked_adrs: [ADR-0089, ADR-0071]
superseded_by:
---

# RQ-0206 — Single-supply BAS preparation (T-0218 first slice)

## Question

T-0218 carries T-0204 AC-4, AC-7, AC-9 (presentation), the `credit_note_bas` setting, the rest of
AC-5 and AC-11. Before code:

- **Q1** How does BAS preparation present a label that the code-driven BAS query (`bas.ts`) nets
  below zero — G18/1B, or refuse and require `credit_note_bas = ato_adjustment`? Exactly which
  amounts move where, and what about the purchases side and labels with no adjustment line?
- **Q2** What does "refuses or flags a basis different from the basis in force for the period"
  mean for a period with no setting, or one whose basis changes inside it?
- **Q3** Aged unbilled report: which balance, aged from which date, "older than 90 days" as at
  when?
- **Q4** "Each contributing prepayment's supply pattern": which records, which pattern names?
- **Q5** AC-9 presentation: which reversals are labelled an error correction?
- **Q6** Slice: what is built on this branch, what goes to new cards?
- **Q7** AC-11: can the primary law be read now?

## Sources

1. Odoo 17.0 `addons/l10n_au/data/account_tax_report_data.xml` (read 2026-11-30, HTTP 200; lines
   and formulas copied to `.agent/evidence/T-0218/primary-source-probe.txt`): the GST calculation
   worksheet G1…G20 — G6 = G1 − G5 (G5 = G2 + G3 + G4), **G7 adjustments on the sales side**,
   G8 = G6 + G7, G9 = G8 / 11 = 1A; G12 = G10 + G11, G17 = G12 − G16, **G18 adjustments on the
   purchases side**, G19 = G17 + G18, G20 = G19 / 11 = 1B; payment = 1A − 1B.
2. Approved GP-029 (credit note in a later BAS period): `credit_note_bas = ato_adjustment` gives
   "1B +20.00 (worksheet G18)"; default `net` gives G1 −220.00, 1A −20.00.
3. Approved GP-044 Tax/BAS: "A netted label below zero is presented by BAS preparation as a
   decreasing adjustment (G18/1B), never as a negative G1 (T-0204)."
4. ADR-0089 addendum A, R10 extended: "BAS preparation never presents a negative label (G18/1B
   instead)."
5. Independent accounting review `.agent/evidence/T-0168/accounting-review-20261116.md` finding 11
   (ATO BAS instructions, web-search extract, not primary): do not report negative figures;
   decreasing adjustments go to worksheet G18 / 1B.
6. RQ-0171 "Cash basis" finding: the BAS function must refuse a basis that differs from the basis
   in force for the period, or flag it; a basis change while a contract has an unbilled
   attribution is refused for that contract until researched.
7. ADR-0071 / `tax-settings.ts`: GST basis and BAS frequency are effective-dated from the 1st of a
   month.
8. Migrations 0042 (`customer_prepayment.supply_type`), 0076 (`single_supply_*`, contract
   dimension on every CUSTOMER_PREPAYMENTS / GST_ATTRIBUTED_UNBILLED line), 0085
   (`single_supply_receipt_reversal.bas_treatment`, `single_supply_attribution_renewal`).
9. Primary-source probe 2026-11-30: ato.gov.au 403, legislation.gov.au and aasb.gov.au CONNECT
   refused (`.agent/evidence/T-0218/primary-source-probe.txt`; earlier probes
   `.agent/evidence/T-0204/ac11-primary-source-probe.txt`).

## Findings

**Q1 — presentation.** The ATO worksheet (source 1) has no negative path for sales: decreases of
sales GST are decreasing adjustments, reported at G18 and so in 1B (source 1: G18 feeds G19 → G20
= 1B), which is exactly GP-029's `ato_adjustment` presentation (source 2) and what GP-044 and
ADR-0089 R10 already require (sources 3, 4). Symmetrically a net decrease of purchases (supplier
credit notes above purchases) is an increasing adjustment at G7 and so in 1A. Presenting rather
than refusing keeps the default `net` setting usable (a company cannot lodge until it changes a
setting otherwise) and changes nothing payable: 1A − 1B is unchanged by the move. Rule, applied to
the raw labels of one period at once:

- Taxable sales T = G1 − G2 − G3 − G4. If T < 0: G18 += −T and G1 := G2 + G3 + G4 (only the
  taxable part moves; GST-free and input-taxed sales stay in G1).
- If 1A < 0: 1B += −1A, 1A := 0.
- For G10 and G11 each: if negative, G7 += −x and x := 0.
- If 1B < 0: 1A += −1B, 1B := 0.
- The moves use the raw values (no cascade). Any label still negative after the moves (G2, G3,
  G4, G13, G14, W1, W2 — no BAS adjustment line exists for them) is refused with
  `NEGATIVE_LABEL_UNPRESENTABLE` naming the labels; nothing is presented, nothing silently lost.
- Each move is returned as a presentation note (`from`, `to`, amount) so the screen can explain
  it. The raw query output is unchanged (SS-PLAT-135 keeps asserting raw labels).

Refusing and requiring `ato_adjustment` (the card's alternative) is rejected: it blocks lodging on
the default setting for a routine cancellation (finding 11), and the setting is not built yet.

**Q2 — basis guard.** BAS preparation takes the basis in force (`tax_settings`) on the period's
first day. It refuses `NO_TAX_SETTINGS` when none is in force, `BASIS_CHANGED_IN_PERIOD` when a
row with a different basis takes effect inside the period, and `BASIS_MISMATCH` when the caller
asks for a basis different from the one in force (a what-if over the other basis is not BAS
preparation; `basLabels` stays available for analysis). It flags (not refuses) every single-supply
contract whose recorded basis differs from the period basis (`basisFlags`), because RQ-0171 only
refuses such a contract's own documents.

**Q3 — aged unbilled.** The balance is the ledger balance (debit − credit) of the
GST_ATTRIBUTED_UNBILLED role account on lines carrying the contract's `supply_contract` dimension
value, over posted (non-draft) entries dated on or before the period end — the ledger, not the
contract record, so finalisation, cancellation and reversal are reflected exactly. It is aged from
the latest attribution date (first attribution or renewal after a reversal, 0085) on or before
the period end — the date the current unbilled balance arose. Listed when the balance is non-zero
and (period end − that date) > 90 days.

**Q4 — supply patterns.** Contributing prepayments are those received in the period:
`customer_prepayment` rows (pattern = their `supply_type`: progressive_periodic, unknown_total,
gst_free, security_deposit) and `single_supply_receipt` rows (pattern `single_supply`, with the
contract reference and basis and whether the receipt was later reversed).

**Q5 — AC-9.** Rows of `single_supply_receipt_reversal` with `bas_treatment = error_correction`
and the reversal date in the period are listed as error corrections with the receipt date and the
receipt's BAS period end (T-0231 computes the treatment; BAS preparation only presents it).

**Q6 — slice.** Built here (T-0218): AC-4, AC-7, AC-9 presentation (step 2 of the card), one
read-only module, no migration, no posting change, no new golden (the Approved GP-044 text already
fixes the presentation; the test derives G18/1B from GP-044a alone in a period). Split: **T-0283**
— `credit_note_bas` setting (accounting ADR-0124, migration, GST-ADJ on credit notes, GP-045c,
GP-044 decreases and the final-invoice price reduction); **T-0284** — AC-5 rest (lifecycle
properties incl. cancellation and refund) and AC-11 (primary-law reading).

**Q7 — primary law.** Still unreachable (source 9). AC-11 stays open on T-0284; nothing here
relies on primary text beyond what the Approved goldens and ADR-0089 already state.

## Conclusion

Q1 present (G18/1B and G7/1A, taxable part only, refuse unpresentable negatives); Q2 refuse on
missing/changing/mismatched basis, flag contracts on another basis; Q3 ledger balance per contract
dimension aged from the latest attribution date, > 90 days at period end; Q4 both prepayment
tables with their pattern; Q5 error_correction reversals dated in the period; Q6 slice as above;
Q7 open. Decisions DL-1140…DL-1144.

Confidence: high for Q2–Q6 (repository facts); medium for Q1 (worksheet structure from a
comparable system and Approved goldens; the ATO instruction itself is an extract, primary text
unread).
