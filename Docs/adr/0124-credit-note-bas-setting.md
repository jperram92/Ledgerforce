---
adr: 0124
title: "credit_note_bas company setting: an effective-dated tax setting that codes later-period sales adjustments GST-ADJ (base and GST lines) on the accruals basis (GP-058)"
status: Accepted
date: 2026-11-30
author: claude
category: accounting
human_gate: yes
supersedes: none
superseded_by: none
---

# ADR-0124: `credit_note_bas` setting — GST-ADJ coding of later-period sales adjustments (GP-058)

## Status
Accepted by claude under the product owner's standing accounting delegation (DL-0263, gate 1 and
the golden posting GP-058). Research: RQ-0212. Decisions DL-1200 to DL-1205. It changes the data
model (one column, migration 0095 locally; the lead renumbers at merge) and the BAS presentation of
sales adjustments (design §10.6). It extends ADR-0071 (tax settings) and ADR-0089/ADR-0125
(single-supply lifecycle); it supersedes nothing.

## Context and problem statement
Approved GP-029 (resolution of Q4, DL-0256) gives two BAS presentations of a sales credit note in a
later BAS period: default `credit_note_bas = net` (G1 −220.00, 1A −20.00, as Xero/QuickBooks) and
`ato_adjustment` (1B +20.00, worksheet G18, G1 unchanged). GP-041/042/044/045/057 refer to the
same setting. The setting exists in no schema or code (T-0232 accounting review finding 4,
DL-1181). The BAS query (`bas.ts`) is code-driven: it reads tax codes on posted lines, so the
presentation must be fixed when the adjustment is posted.

## Decision drivers
- GP-029 figures exactly, including "G1 unchanged" and "same BAS period: net under both settings".
- A lodged period must stay reproducible after the setting changes (no BAS-time reinterpretation).
- 1A − 1B identical under both settings; no cash-basis change; no new tax code.
- Additive, forward-only schema change; RLS already in place.

## Considered options
1. **Column `credit_note_bas` on effective-dated `app.tax_settings`, read at posting time;
   period-relative coding of base and GST lines** — chosen.
2. Column on `app.ar_settings` (no effective dating; single-supply documents are not AR-settings
   driven) — rejected.
3. A BAS-time parameter of `basLabels` (cannot tell adjustments from sales without codes; lodged
   figures would change with the setting) — rejected.
4. Code only the GST collected line GST-ADJ (literal reading of the GP-041 sentence) — rejected:
   the coded taxable base line would still report G1/1A, so the decrease is counted twice
   (RQ-0212 Q2).

## Decision
- **R1 — storage.** `app.tax_settings.credit_note_bas text NOT NULL DEFAULT 'net'
  CHECK (credit_note_bas IN ('net','ato_adjustment'))`, effective-dated with the GST basis and
  BAS frequency (ADR-0071). Existing rows are `net`. `setTaxSettings` accepts `creditNoteBas`;
  when omitted it keeps the value in force on `effectiveFrom` (`net` when none).
- **R2 — coding rule.** `adjustmentCoding(trx, {companyId, eventDate, attributedOn})` (tax module)
  returns the GST-ADJ tax code when, on `eventDate`, the setting in force is `ato_adjustment`, the
  basis in force is `accrual`, and `attributedOn` is before the first day of the BAS period that
  contains `eventDate` (frequency in force that day: calendar month; quarters Jul–Sep, Oct–Dec,
  Jan–Mar, Apr–Jun; financial year 1 July – 30 June). Otherwise it returns null and the caller
  codes lines as today. GST-ADJ missing or not in force → `ADJUSTMENT_CODE_NOT_IN_FORCE`, nothing
  posted.
- **R3 — which lines.** When R2 returns GST-ADJ, the coded taxable base line of the adjustment
  (credit-note revenue line, single-supply CUSTOMER_PREPAYMENTS / price-change revenue line) carries
  GST-ADJ with its tax amount, and the GST collected line carries GST-ADJ. Uncoded lines and
  non-taxable lines are unchanged. `bas.ts` (accruals) then reports the tax line's debit at 1B
  (decrease) or credit at 1A (increase) and ignores the base line: G1 unchanged (GP-058).
- **R4 — attributed date.** Credit note: the entry date of the credited invoice. Single supply
  (GP-044a/c/d, GP-045b/c, GP-057a/b): the contract's attribution date (GP-040a).
- **R5 — scope of documents.** Credit notes, single-supply cancellation and refund, final-invoice
  price change and contract variation. GP-019 voids and the worksheet G7/G18 amounts: T-0299.
  API and wizard exposure: T-0298. Adjustment-note documents and the over-$75 flag: T-0293.
- **R6 — presentation.** BAS preparation (T-0218) is unchanged: with `ato_adjustment` the raw 1B
  already carries the decrease and nothing is moved for it.

## Consequences
- Good: GP-029's figures; lodged periods reproducible; 1A − 1B identical (property-tested).
- Good: no new tax code; the existing GST-ADJ semantics of GP-024/GP-026 are reused.
- ~~Bad: "earlier lodged period" is approximated by "earlier BAS period" (no lodgement record).~~
  Withdrawn by amendment A1 (T-0301, DL-1225, DL-1258): "earlier BAS period" is the intended test.
- Bad: G7/G18 worksheet amounts are not computed yet (T-0299); the lodged labels are complete.
- Neutral: a setting change applies to adjustment events dated on or after its effective month.

## Confirmation
Migration DB test (column, default, CHECK, RLS unchanged); tax-settings DB tests; GP-058a–d golden
DB tests line for line with tax codes; BAS preparation of the same periods; fast-check property
that 1A − 1B is identical under `net` and `ato_adjustment`; golden runner green.

## Amendment A1 (2026-12-06, T-0301; DL-1255, DL-1258; RQ-0213)
- **Wording.** An adjustment follows the attribution of the GST to an earlier tax period, not its
  lodgement (DL-1225, the T-0283 accounting review's reading; GST Act Div 19 not read here), so
  "earlier BAS period" is the intended test, not an approximation. The "Bad" consequence above is
  withdrawn; its text is kept.
- **R4 refined for credit notes on single-supply final invoices.** When the credited invoice
  finalises a single-supply contract whose GST was attributed on the accruals basis (GP-045), the
  attributed date is the earlier of the invoice's entry date and the contract's attribution in
  force (GP-059, the review's "GP-058e"). Other credit notes keep the invoice's entry date.
- **Zero GST.** DL-1207 (an adjustment whose GST is 0.00 keeps the taxable coding) applies to
  single-supply cancellation on both branches too (DL-1256).
No other rule changes; the status stays Accepted.

## Links
RQ-0212 · RQ-0213 · GP-029, GP-058, GP-059 · ADR-0071 · ADR-0089 · ADR-0125 · DL-1181 · T-0283 · T-0293 · T-0298 · T-0299
