# Accounting review — T-0283 (`credit_note_bas` setting, ADR-0124, GP-058)

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

- Scope: merge 994ddcf against its first parent (ADR-0124, GP-058a–d, RQ-0212, DL-1200..1207,
  migration 0095, `tax/src/credit-note-bas.ts`, `tax-settings.ts`, AR credit-note and single-supply
  builders, tests `ar/src/credit-note-bas*.test.ts` and `tax/src/credit-note-bas*.test.ts`).
- Builder: claude. Reviewer: claude sub-agent acting as accountant-reviewer. This is the same
  provider family as the builder, so it is additional evidence only. It does **not** replace the
  cross-provider (Codex) review.
- Branch claude/loving-lovelace-nozqpk @ 994ddcf. Date 2026-11-30. Read-only: I ran no tests. I
  relied on the committed evidence (golden runner 16/16, db project 2056/2056, BAS preparation 5/5).

## Verdict: PASS WITH MAJORS (1 MAJOR, 6 MINOR, no BLOCKER)

The journals in GP-058a–d re-derive exactly and balance. Coding both the base line and the GST line
GST-ADJ is the right way to get GP-029's "1B +GST, G1 unchanged" from the code-driven `bas.ts`.
1A − 1B (net GST payable) is the same under both settings. The open MAJOR is the attribution-date
proxy for credit notes raised on single-supply final invoices.

Unverified: I could not read any primary law or ATO text (see §5). The legal points below come
from search-result extracts and my own accounting inference, and are labelled that way.

## 1. Entity and assumptions

Demo Co, an Australian GST-registered company on the accruals basis, lodging monthly (GP-058
scenario). GP-029 itself uses a quarterly lodger. Rate 10%. The setting is in force from the 1st of
a month (ADR-0071). BAS labels come from tax codes stored on posted lines (`bas.ts`). GST-ADJ is of
kind `adjustment`, with sales → 1A and purchases → 1B (`au-tax-codes.ts:110-117`). On the accruals
basis `bas.ts` reads only the GST-ADJ **tax** line: a debit goes to 1B and a credit to 1A. It
ignores the GST-ADJ base line.

## 2. Re-derivation of GP-058

| Table | My derivation | Ledger effect | Accruals BAS (event month) | `net` equivalent | Match |
|---|---|---|---|---|---|
| 58a | Dr Revenue 200.00 (GST-ADJ, tax 20.00) / Dr GST collected 20.00 (GST-ADJ) / Cr AR 220.00 (Acme) | revenue −200, GST liability −20, AR −220 | 1B +20.00; G1, 1A nil | G1 −220, 1A −20 | yes, balanced 220 |
| 58b | Contract 10,000 + 1,000 attributed at GP-040a; received 3,000 + 300. Dr Prepay 10,000 (GST-ADJ, tax 1,000) / Dr GST coll 1,000 (GST-ADJ) / Cr Prepay 7,000 / Cr Unbilled GST 700 / Cr AR 3,300 | prepay nets to 0 (−3,000 balance cleared), unbilled 700 cleared, GST −1,000, refund owed 3,300 | 1B +1,000.00 | G1 −11,000, 1A −1,000 | yes, balanced 11,000 |
| 58c | Price 10,000 → 9,500; received 6,600. Dr AR 10,450 / Dr Prepay 6,000 / Dr Revenue 500 (GST-ADJ, tax 50) / Dr GST coll 50 (GST-ADJ) / Cr Revenue 10,000 / Cr Unbilled 400 / Cr AR 6,600 | revenue 9,500 net; GST 950 net; AR open 3,850 = 10,450 − 6,600 | 1B +50.00 | G1 −550, 1A −50 | yes, balanced 17,000 |
| 58d | +500 + 50. Dr Prepay 500 / Dr Unbilled 50 / Cr Prepay 500 (GST-ADJ, tax 50) / Cr GST coll 50 (GST-ADJ) | unbilled +50, GST +50 | 1A +50.00 (worksheet G7 550) | G1 +550, 1A +50 | yes, balanced 550 |

Accounts, amounts and parties are the same as the Approved GP-029/044a/045c/057a tables. Only the
tax codes differ, so GP-058 rightly supersedes nothing. Party tagging is right: the control-account
and contract lines carry Acme, and the GST lines carry no party.

## 3. Findings

| # | Item | Verdict | Severity | Source | Reasoning | Proposed action |
|---|---|---|---|---|---|---|
| 1 | Q1: code both the base line and the GST line GST-ADJ | CONFIRMED | — | `bas.ts:148-160`; GP-029; GP-007/026; ATO search extracts (accounts method: increases at 1A, decreases at 1B; worksheet G7/G18) | If only the GST line were coded, the taxable base line would still give G1 −/1A −, and the tax line would give 1B +, so the decrease would be counted twice. Coding both leaves G1 untouched and puts the GST at 1B (or 1A for an increase). That is GP-029's `ato_adjustment` figure, and it matches the ATO accounts-method placement in the search extract. Keeping the tax amount on the base line costs nothing on accruals. | None |
| 2 | Q2: same-period rule | CONFIRMED (with wording fix, see #6) | — | GP-029 "same BAS period: net under both settings"; RQ-0096 report Q4 | An adjustment presupposes GST attributed to an **earlier** tax period. Within one period, netting is how the GST for that period is worked out. The period comes from the frequency in force on the event date, and attributedOn < period start is the right test (`credit-note-bas.ts:78`). The quarter arithmetic (`m − ((m−1) % 3)`) and the 1 July financial year are correct. | None |
| 3 | Q3: cash basis has no effect | CONFIRMED as a design choice; legal nuance noted | MINOR | DL-1204; `bas.ts:153-158` (inference: Div 29 cash attribution) | On the cash basis the BAS query reports a GST-ADJ base line as a sale by cash share, so the figures would match `net` anyway. Accounting inference: a refund of a fully paid cash-basis sale reported in an earlier period is arguably also a decreasing adjustment in law. LedgerForce presents it netted, and then at G18/1B through `presentBas`. Payable is unaffected. The real gap is in the UI: a cash-basis company can save `ato_adjustment` and it is silently ignored. | T-0298: show that the setting applies to accruals only, or refuse/warn when basis = cash (draft DL-1226) |
| 4 | Q4: zero-GST rounding keeps the taxable code | CONFIRMED for credit notes, final invoice, variation and refund; **not applied to cancellation** | MINOR | DL-1207; `single-supply-cancel.ts:238,266` | `cancelSingleSupply` calls `contractAdjustmentCoding` with no check that the GST is zero. The refund path does check (`tax.isZero() ? null`). If `attributed` (agreed branch) or `unbilled` (undecided branch) rounds to 0.00 on a tiny contract, the base line gets GST-ADJ with tax 0.00. G1 then silently stays at the reduced sale, which is exactly what DL-1207 rejects. Only reachable with contracts of a few cents (contracts must be taxable, `single-supply.ts:294`), but it breaks the stated rule. | Guard both branches: `const adj = X.isZero() ? null : await contractAdjustmentCoding(...)` with `X` = `attributed` (agreed branch) or `unbilled` (undecided branch). Add a property or unit case. Draft DL-1224 |
| 5 | Q5: interaction with `presentBas` (T-0218) | CONFIRMED by construction; untested for mixed periods | MINOR | `bas-presentation.ts`; `credit-note-bas-preparation.db.test.ts:111-131` | A GST-ADJ base line adds nothing to G1, and its tax line adds only to 1B or 1A, so `presentBas` has no negative G1 or 1A from it to move. No double count. A netted negative from other lines (a same-period or GST-free credit) is still moved to G18/1B on its own. The tests cover each GP-058 table only *alone* in its month. No test has a period holding both a netted negative credit and an `ato_adjustment` credit. Also, presented G18 holds only `presentBas` moves and leaves out GST-ADJ adjustments (T-0299), so G18/11 ≠ the adjustment part of 1B when both exist. This is worksheet-only. | Add one preparation test: in one month, a same-month credit note (net, G1 negative) plus a GP-058a credit. Expect G1 = 0 / G18 = netted gross / 1B = netted GST + 20.00 / 1A − 1B unchanged. Keep the G18 completeness on T-0299 |
| 6 | "Earlier lodged period" called an approximation | Wording | MINOR | ADR-0124 Consequences "Bad"; RQ-0212 Q3 (inference: s 19 / "previously attributed GST amount" is tied to attribution to a tax period, not lodgement; not verified) | Attribution, not lodgement, is probably the correct legal trigger. If so, "earlier BAS period" is not an approximation but the better test. As written, the "Bad" consequence suggests a defect that likely does not exist. | When ADR-0124 is next superseded or amended, reword. Draft DL-1225 (records the interpretation; no code change) |
| 7 | R4 attributed date for credit notes = the credited invoice's entry date | Incomplete for credit notes on single-supply final invoices | **MAJOR** | ADR-0124 R2/R4; `credit-notes.ts:325-329,371-375`; `single-supply-final.ts:401-416` (final-invoice lines carry the contract's taxable tax code, so they are creditable); GP-040a/045 | A GP-045 final invoice reports no new GST: its GST was attributed at GP-040a, often in an earlier month. Nothing stops a credit note on that invoice (`credit-notes.ts` has no contract check). With `ato_adjustment`, take contract attributed Nov, final invoice Dec 15, credit note Dec 20 (monthly). The credit nets in Dec (G1 −, 1A −), although the GST it reduces was attributed in Nov. That is the presentation the company opted out of. Payable is unaffected, and the same coding as GP-045c is untouched. | Either (a) for an invoice that finalises a single-supply contract, use `attributedOn = min(invoice entry date, contract.attributionDate)`, or (b) refuse credit notes on final invoices and route reductions through the GP-045/057 paths. Add a GP-058 golden variant line and a DB test. Draft DL-1224 (combined) or a new card |
| 8 | Setting/frequency changes inside a BAS period | Edge | MINOR | ADR-0071 (month effective dating); `adjustmentCoding` reads the setting on the event date | A quarterly lodger switching `credit_note_bas` on 1 Feb gets both presentations inside Jan–Mar. Payable is unaffected, but one BAS mixes methods. A frequency change in mid-quarter would also shift the period boundary used in the test. | Validate that `credit_note_bas` changes take effect at the start of a BAS period under the frequency in force (T-0298 when the API is exposed) |
| 9 | Reversal of a GP-058 entry in the same period | Presentation | MINOR | Reversal engine copies codes (RQ-0212 Q6) | A same-period void of a GP-058a credit gives 1B +20 and 1A +20 instead of nil. In a later period, reversal as an increasing adjustment at 1A is correct. Payable is right either way. | Track under T-0299 (voids follow the setting); optionally net same-period adjustment pairs in BAS preparation |
| 10 | Doc comment misplaced | Code hygiene | MINOR | `single-supply.ts:118-138` | `/** The contract and its running totals, or UNKNOWN_CONTRACT. */` now sits above the new `contractAdjustmentCoding` JSDoc, so `singleSupplyContract` has lost its comment. | Move the line back above `singleSupplyContract` |
| 11 | Migration 0095 | CONFIRMED | — | migration file; DL-1206 | Additive column, NOT NULL DEFAULT 'net', named CHECK, RLS untouched, forward-only. | None |
| 12 | Settings write keeps the in-force value when the field is omitted | CONFIRMED | — | `tax-settings.ts:109-112`; SS-PLAT-251 | Stops a silent reset to `net`. | None |
| 13 | Property SS-PLAT-253 | CONFIRMED, narrow | MINOR | `credit-note-bas.prop.db.test.ts` | Covers a single taxable line only. It has no mixed taxable + GST-free credit note, where the GST-free line keeps its code and can make G3 negative. That is an existing `presentBas` refusal (`NEGATIVE_LABEL_UNPRESENTABLE`), not new here. | Add a generator for mixed lines when T-0299 touches this area |

## 4. Proposed superseding journals

None. GP-058a–d are correct for their stated assumptions. If finding 7 is fixed by option (a), add a
**GP-058e** (new Approved entry, superseding nothing):

Scenario: GP-040a attributed 2026-11-10 (contract 10,000 + 1,000); GP-045a final invoice INV-000171
on 2026-12-15 at the full price; CN on INV-000171 for 500.00 + 50.00 issued 2026-12-20; monthly,
accruals, `ato_adjustment`.

| # | Account | Debit | Credit | Tax code | Party |
|---|---|---:|---:|---|---|
| 1 | product:PROFESSIONAL_SERVICES.revenue | 500.00 | | GST-ADJ (tax 50.00) | Acme |
| 2 | tax:GST.collected | 50.00 | | GST-ADJ | — |
| 3 | system:AR_CONTROL | | 550.00 | — | Acme |
| | **Total** | **550.00** | **550.00** | | |

BAS Dec 2026 (accruals): 1B +50.00, G1 unchanged (under `net`: G1 −550.00, 1A −50.00). Cash basis:
Approved coding.

Draft decision entries (report only; for the builder to adopt):

- **DL-1224** — The zero-GST guard of DL-1207 also applies to single-supply cancellation (both
  branches). For credit notes on an invoice that finalises a single-supply contract, the attributed
  date is the earlier of the invoice entry date and the contract's attribution date (GP-058e).
  Why: findings 4 and 7.
- **DL-1225** — "Earlier BAS period" is the intended legal test (attribution, not lodgement). The
  ADR-0124 "Bad" consequence is reworded at the next supersession. Why: finding 6. Primary-text
  verification pending.
- **DL-1226** — `credit_note_bas = ato_adjustment` is shown as accruals-only. A cash-basis save
  warns (or is refused) when T-0298 exposes the API/wizard. Changes take effect at a BAS-period
  start. Why: findings 3 and 8.

## 5. Sources, access and limits

- Primary law: **not read.** `www.ato.gov.au` would not resolve from this session (ENOTFOUND,
  2026-11-30). The builder's probe got HTTP 403 (ato.gov.au) and connection refused
  (legislation.gov.au) (`.agent/evidence/T-0283/primary-source-probe.txt`). The allowed network
  domains would need to include ato.gov.au and legislation.gov.au.
- Search extracts only (not primary text), retrieved 2026-11-30:
  - ATO "How to make adjustments": https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/how-to-make-adjustments
    Extract: accounts method reports increasing adjustments at 1A and decreasing at 1B; worksheet
    method uses G7/G18; a valid adjustment note is needed for a decreasing adjustment unless the
    GST is $75 or less.
  - ATO "About GST adjustments": https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/about-gst-adjustments
  - ATO "Adjustment notes": https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/adjustment-notes?page=4
- Accounting inference (not verified): (i) attribution, not lodgement, triggers a later-period
  adjustment (GST Act Div 19, "previously attributed GST amount", s 195-1); (ii) the cash-basis
  refund nuance in finding 3; (iii) the ATO accepts the netted G1 presentation, the Approved GP-029
  default. Whether G1 may legally be reduced for later-period credit notes was not confirmed from
  primary text. Both presentations give the same payable.
- Follow-up checks: s 29-20 attribution of decreasing adjustments, and the adjustment-note holding
  rule for supplier-side decreases (T-0293). Is the credit-note issue date the right "aware" date,
  or should it be the agreement date? Confirm G1 wording in the current BAS instructions once
  ato.gov.au is reachable.
