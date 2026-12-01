---
id: RQ-0212
title: credit_note_bas company setting — where it lives, which lines carry GST-ADJ, the same-period rule, interaction with BAS preparation
status: answered
opened: 2026-11-30
resolved: 2026-11-30
opened_by: claude
linked_tasks: [T-0283, T-0293, T-0218]
linked_adrs: [ADR-0124, ADR-0071, ADR-0089, ADR-0125]
superseded_by:
---

# RQ-0212 — `credit_note_bas` setting (T-0283)

## Question

Approved GP-029 offers two BAS presentations of a sales credit note in a later BAS period: the
default `credit_note_bas = net` (G1 −220.00, 1A −20.00) and `ato_adjustment` (1B +20.00, worksheet
G18, G1 unchanged). GP-041/GP-042/GP-044/GP-045/GP-057 say that with `ato_adjustment` "the GST
collected line(s) carry GST-ADJ". The setting exists in no schema or code (T-0232 accounting review
finding 4, DL-1181, T-0293). Before code:

- **Q1** Where does the setting live (table, effective dating, default) and who reads it when?
- **Q2** Which journal lines carry GST-ADJ so that the unchanged code-driven BAS query (`bas.ts`)
  reports exactly GP-029's figures (1B +20.00, **G1 unchanged**, 1A unchanged)?
- **Q3** When does a decrease (or increase) stay netted under `ato_adjustment` — GP-029's "same BAS
  period as the invoice: G1/1A net under both settings"? What is "the invoice's period" for a
  single supply (GP-044/045/057), and what is a BAS period?
- **Q4** Cash basis?
- **Q5** Interaction with T-0218's G18/G7 presentation.
- **Q6** Which events are in scope for T-0283, which go to cards?
- **Q7** Can the primary law be read?

## Sources

1. Approved GP-029, GP-005, GP-024, GP-026, GP-041, GP-044, GP-045, GP-057 (`Docs/accounting/postings.md`).
2. `packages/modules/tax/src/bas.ts` (T-0035, RQ-0097, DL-0264): a line on the GST collected/paid
   account is the *tax line*, any other coded line a *base line*. Base lines of taxable codes give
   G1 (net + GST) and 1A (GST); the tax line of a taxable code is ignored. For `adjustment` codes
   (GST-ADJ) on the accruals basis only the tax line counts (debit → 1B, credit → 1A) and the base
   line is ignored; on the cash basis only the base line counts, as a sale (G1/1A) by cash share.
3. Code today: credit notes (`credit-notes.ts`), single-supply cancellation/refund
   (`single-supply-cancel.ts`), final invoice (`single-supply-final.ts`) and variation
   (`single-supply-variation.ts`) code the base line with the contract's/invoice line's taxable code
   and tax amount, and leave the GST collected line **uncoded** (GP-005 shape). The write-off
   (`write-off.ts`, GP-024) codes only the GST collected line GST-ADJ; its base line is uncoded.
4. Research report "AASB decisions confirmed by law" Q4 (RQ-0096,
   `Docs/research/reports/AASB decisions confirmed by law.md`): a price reduction or refund on an
   earlier sale is a decreasing adjustment at 1B (worksheet G18) in the period the supplier becomes
   aware of it (ATO "How to make adjustments", cited there); Xero/QuickBooks/Zoho post credit notes
   as negative sales on the sales code in the note's period (default `net`); the setting is "where
   the note relates to a sale attributed to an earlier lodged period, report its GST at 1B (G18)
   and leave G1 untouched"; "tax code mapping becomes period-relative"; a later-period debit note
   is an increasing adjustment at 1A. Same-period netting (no adjustment arises within the period
   of attribution) is marked there as prior knowledge of Div 19 / s 29-20, unverified.
5. RQ-0206 source 1 (Odoo 17.0 l10n_au tax report, read 2026-11-30, copy in
   `.agent/evidence/T-0218/primary-source-probe.txt`): worksheet G7 (sales-side adjustments) →
   G8 → G9 = G8/11 = 1A; G18 (purchase-side adjustments) → G19 → G20 = G19/11 = 1B. G7/G18 are
   GST-inclusive worksheet amounts; the lodged labels are G1, 1A, 1B (and G2/G3/G10/G11 on full BAS).
6. ADR-0071 / migration 0067: `app.tax_settings` is effective-dated from the 1st of a month, one
   row per company and month, RLS, lf_app SELECT/INSERT/UPDATE; `taxSettingsOf(date)` returns the
   row in force. BAS frequency monthly | quarterly | annual is stored there.
7. ATO BAS periods (prior knowledge, consistent with every BAS in the repository's goldens and
   tests): monthly = calendar month; quarterly = Jul–Sep, Oct–Dec, Jan–Mar, Apr–Jun; annual =
   financial year 1 July – 30 June.
8. Primary-source probe 2026-11-30T21:28Z: ato.gov.au "how to make adjustments" HTTP 403;
   legislation.gov.au GST Act connection refused (`.agent/evidence/T-0283/primary-source-probe.txt`).
   Nothing below claims primary text.

## Findings

**Q1 — where.** The setting is a BAS presentation choice of the company, like the GST basis and
BAS frequency it depends on, so it is an additive column on the effective-dated `app.tax_settings`
(ADR-0071): `credit_note_bas text NOT NULL DEFAULT 'net' CHECK IN ('net','ato_adjustment')`.
Existing rows become `net` (GP-029 default). It is read **at posting time**, on the adjustment
event's date, because `bas.ts` is code-driven: the presentation is fixed by the tax codes stored on
the posted lines (source 2), so a BAS period stays reproducible after a setting change. Saving
settings without naming it keeps the value in force on that month (no silent reset to `net`).
Alternatives: `ar_settings` (rejected: AR has no effective dating and the rule is a BAS rule shared
by AR and the single-supply documents); a BAS-time parameter (rejected: the query cannot tell an
adjustment from a sale without the code, and the figures of a lodged period would change).

**Q2 — which lines.** With only the GST collected line coded GST-ADJ (the literal reading of
GP-041 "line 4 of 41c carries GST-ADJ instead"), `bas.ts` would report the coded base line as a
negative sale (G1 −550.00, 1A −50.00) **and** the tax line at 1B +50.00 — the decrease twice,
contradicting GP-029's "G1 unchanged". GP-029's figures follow only when the **base line of the
adjustment carries GST-ADJ too** (with its tax amount, as Approved GP-007 and GP-026 code both
lines GST-ADJ): on the accruals basis the base line is then ignored and the tax line's debit is a
decreasing adjustment at 1B (credit: increasing at 1A). The GST collected line is coded GST-ADJ
(it is uncoded in the `net` form, which `bas.ts` ignores either way). Uncoded lines and lines of
non-taxable codes (GST-free credit note lines) are unchanged: they still reduce G1 (G3) because no
GST adjustment exists for them. A new golden GP-058 states these tables with their tax codes; it
changes no Approved journal (accounts, amounts and parties are identical) and makes the
"carry GST-ADJ" sentences of GP-029/041/042/044/045/057 precise.
Addendum (build, DL-1207): an adjustment whose GST is 0.00 (rounding) adjusts no GST and keeps
the taxable coding under both settings.

**Q3 — same period.** GP-029 keeps a credit note in the same BAS period as its invoice netted
under both settings, and source 4 describes the adjustment as arising for a sale attributed to an
*earlier* period. Rule: under `ato_adjustment` the lines are coded GST-ADJ only when the date the
adjusted GST was attributed lies **before the first day of the BAS period containing the event
date**; otherwise they keep the taxable code (net). The BAS period is computed from the frequency
in force on the event date (source 7). The attribution date is:
- credit note: the posted entry date of the invoice it credits (the BAS query reads entry dates);
- single supply (GP-044a/c/d, GP-045b/c, GP-057a/b): the contract's attribution date (GP-040a, the
  first accruals receipt), which is the earliest GST reported on the contract. A later variation
  or renewal does not move it: as long as any GST of the contract was reported in an earlier
  period, a change to it is an adjustment.
"Earlier lodged period" (source 4) is approximated by "earlier BAS period": LedgerForce does not
record lodgement; an earlier period that is not yet lodged is the rare case and the payable amount
(1A − 1B) is identical under both codings.

**Q4 — cash basis.** On the cash basis GST is attributed when paid and a refund is reported when
paid; `bas.ts` already reports a GST-ADJ base line as a sale by cash share, i.e. exactly the `net`
figures. To keep cash-basis ledgers unchanged the setting applies only when the basis in force on
the event date is **accrual**; on the cash basis lines are coded as today. (The single-supply
documents are accruals-only where they post adjustments.)

**Q5 — presentation (T-0218).** With `ato_adjustment` the raw 1B already carries the decrease and
G1/1A are not reduced, so `presentBas` moves nothing for it; a netted negative from other lines
(e.g. a same-period or GST-free credit) is still presented at G18/1B. 1A − 1B is identical under
both settings for every event (property). The worksheet amounts G7/G18 for code-driven adjustments
(GST-ADJ tax lines, including the existing GP-024 write-off and GP-026 recovery) are not computed by
`bas.ts`; they are worksheet-only, not lodged labels (source 5). Recorded, not built here.

**Q6 — scope.** T-0283 builds: migration (column), tax-settings read/write, the period-relative
code choice, and its use on credit notes (GP-029), single-supply cancellation and refund
(GP-044a/c/d), final-invoice price change (GP-045b/c, the T-0204 reduction) and contract variation
(GP-057a/b — finding 4 of the T-0232 review). Cards: **T-0298** expose `credit_note_bas` over
`PUT/GET /setup/tax` and setup wizard step 3 (public API + UI evidence); **T-0299** a GP-019 void
of an invoice in a later BAS period follows the setting (GP-029 "a GP-019 void in a later period
follows the same BAS setting"; the reversal engine copies tax codes) and the G7/G18 worksheet
amounts. The adjustment-note document and the over-$75 flag stay on T-0293.

**Q7 — primary law.** Unreachable (source 8). The decision rests on Approved goldens, the earlier
law-checked research report (source 4) and the repository's BAS query; confidence medium, as RQ-0206.

## Conclusion

Column `tax_settings.credit_note_bas` (`net` default, effective-dated, read on the event date);
under `ato_adjustment` on the accruals basis, an adjustment whose attributed GST lies in an earlier
BAS period codes **both** its coded base line and its GST collected line GST-ADJ (1B for a
decrease, 1A for an increase, G1 unchanged); same period, cash basis and `net` keep today's coding.
Golden GP-058 (Approved under DL-0263) fixes the tables. ADR-0124 records it. Decisions
DL-1200…DL-1205.
