# Accounting review — T-0292 (single-supply variation follow-ups), answering the T-0232 review (DL-1181)

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

- Scope: RQ-0222; GP-060 (and its effect on GP-057 / GP-045b/c); ADR-0125 amendment A1; DL-1360..DL-1364;
  `packages/modules/ar/src/single-supply-{change-gst,variation,single-supply,final,cancel,bas}.ts` and tests
  (SS-PLAT-300..302; the superseded SS-PLAT-236 / 237 / 159 assertions).
- Builder: claude (T-0292). Reviewer: claude, accountant-reviewer role, independent sub-agent, read-only.
  This is NOT the cross-provider review; it is additional evidence only.
- Reviewed commit: 3a78206 (merge of feat/T-0292 on claude/loving-lovelace-nozqpk). Date: 2026-12-07.
- Entity/assumptions: AU GST-registered company, 10 % GST, accruals basis unless stated (cash where stated),
  monthly BAS, single (non-progressive) supply under GP-040, company rounding `total_invoice` or
  `per_line_2dp` (identical for a single line).
- The original T-0232 accounting-review report file is not in `.agent/evidence/T-0232/`; its findings were read
  only as summarised in DL-1181, the T-0292 card and RQ-0222 S5.

## Overall verdict: FAIL

The change-GST measure (question 1) is right and GP-060 re-derives line for line. But the narrowed ordering
rules (DL-1360) allow three orders that misstate the contract price, the BAS period or the adjustment amount
(findings B1–B3). They are BLOCKERs by this role's definition. The fix is small: restore three of the DL-1153
refusals that RQ-0222 Q1 removed. The remaining findings are MAJOR or MINOR.

Not verified: no primary law text was read (see section 5). The Div 19 and s 29-20 points rely on
prior knowledge and search extracts. AASB 15 points are accounting inference. No tests were run in this
review; I read the builder's evidence files and the test sources only.

## Findings (ranked)

| # | Item | Verdict | Severity | Source | Reasoning | Proposed action |
|---|---|---|---|---|---|---|
| B1 | Variation dated before an earlier-recorded variation (DL-1360 allows it; SS-PLAT-300 test "ord-2a/2b") | Wrong | **BLOCKER** | Code `single-supply-variation.ts` (Δ = variedNet − current known net); test lines 302-315 | Input is an **absolute** varied net, measured against the net *as recorded*, not *as at the variation date*. V1 recorded first, dated 07-12, sets 10,500. V2 recorded second, dated 07-06, sets 10,400. The system posts −100 / −10 on 07-06 and leaves the contract at **10,400**. In date order the price was 10,000 → 10,400 (07-06) → 10,500 (07-12), so the final price should be **10,500**. The final price therefore depends on the order of data entry, not on the agreements. The 07-06 document and BAS prep show a "previous net 10,500" that did not exist on 07-06. Its adjustment-note particulars (decrease 100 / 10) describe a decrease that never happened; in date order 07-06 was an increase of 400 with GST 40. This misstates revenue, GST and the document. | Restore the DL-1153 refusal: a variation may not be dated before the contract's last variation (INVALID_SINGLE_SUPPLY). If back-dating is wanted later, it needs a design change: signed-Δ input, previous net computed as at the date, and no re-basing of posted later variations. That needs its own RQ. |
| B2 | Final invoice dated before a variation (allowed; SS-PLAT-300 "ord-4") | Wrong | **BLOCKER** | `single-supply-final.ts` (lines must equal the current known net; unbilled cleared "by actual balance"); GP-045; s 29-5 / s 29-20 (prior knowledge); AASB 15 para 18-21 (inference) | The invoice dated F must carry the price agreed at V > F, a price that did not exist on F. A real F invoice at the old price is refused (VARIATION_NOT_ON_INVOICE_DATE), so the user must record a fictitious document. **Attributed contract:** the invoice clears GST_ATTRIBUTED_UNBILLED by its actual balance, which already includes the later-dated δ. Between F and V, unbilled is a *credit* (asset negative) and AR holds GST that 1A does not report until period(V). If F and V fall in different BAS periods, the tax invoice dated in period(F) states GST 1,050 while 1A for period(F) carries 1,000. Revenue 10,500 is recognised at F, before the modification is approved at V (AASB 15 para 18). **Accruals contract with nothing attributed (GP-022a path) or cash basis:** the invoice attributes or reports GST on the varied price in period(F), before agreement. This is the hazard DL-1360 refuses for a first receipt, so the rules are inconsistent. | Restore the refusal: the final invoice may not be dated before the last variation. A variation agreed after the invoice date is a post-finalisation change (credit or debit note), which is already refused or carded. |
| B3 | Cancellation dated before a variation (allowed; SS-PLAT-300 "ord-5") | Wrong | **BLOCKER** | `single-supply-cancel.ts` (removes N and T as recorded); GP-044; Div 19 decreasing adjustment = previous − corrected (prior knowledge) | Cancellation at C removes N and T **including** δ from a variation dated V > C. With C in July and V in August: July 1A = +1,000 − 1,050 = **−50** (the decreasing adjustment should be 1,000); August 1A = +50 on a contract that was already cancelled. The adjustment note at C overstates the decrease (10,500 / 1,050), and a variation of a cancelled contract cannot occur in fact. This is a cross-period BAS misstatement. | Restore the refusal: the cancellation may not be dated before the last variation. |
| M1 | Mirror refusal: variation dated before the attribution date of an attributed contract (DL-1360 case 2) | Refusal is safe but the remedy is inadequate | MAJOR | `single-supply-variation.ts` lines 139-147; `single-supply-reversal.ts` (LIFO, reversal dated today, VARIATION_AFTER_ATTRIBUTION); ATO "making adjustments" page (search extract: an adjustment concerns a figure that was correct when lodged; an error is a figure that was wrong) | Posting δ on V < A would be wrong: it reports GST in a period before the supply's GST was attributed. The builder is right not to do that, so the case should not be "an adjustment in the earlier period". In law the posted attribution T is an **error** in period(A): at A the price was already N + Δ. The stated remedy (reverse the attributing receipt, record the variation, re-record the receipt) (a) requires LIFO reversal of every later receipt, (b) fails with PERIOD_LOCKED when period(A) is locked or lodged, which is the usual case for late information, and (c) is impossible after any posted variation (VARIATION_AFTER_ATTRIBUTION), which leaves a dead end. In those cases the user's only exit is to re-date the variation, which misstates the document date. | Short term: keep the refusal, but name the dead ends in the message and in RQ-0222. Follow-up (proposed DL-1407): allow it and post the GP-057a/b lines with **entry date = attribution date A**, keeping variation_date V on the document. Under the lock policy, `reject` refuses and `post_to_first_open_date_with_note` posts in the first open period, which BAS prep marks as `error_correction`. Journal in section 4. The GST-error correction limits need research (ATO "Correcting GST errors", unread). |
| M2 | PERIOD_LOCKED for variations (DL-1362, SS-PLAT-302) | Holds only under the `reject` policy | MAJOR | `packages/ledger/src/period.ts` (`post_to_first_open_date_with_note`); `single-supply-variation.ts` lines 225, 281, 293-305; `single-supply-bas.ts` (lists by `variation_date`) | Under the company policy `post_to_first_open_date_with_note`, the engine moves the variation entry to the first open period. Three things still use the locked `variation_date`: the variation row, BAS-prep `variations` (filtered by `variation_date`) and the GST-ADJ coding (`contractAdjustmentCoding(…, c.variationDate)`). BAS prep would then list the variation in a lodged period while its G1/1A sits in the open period, and the ato_adjustment coding may be decided on the wrong period. The test covers only the default policy. Under s 29-20(1) (prior knowledge), attributing the adjustment to the period of awareness is defensible; the problem is the inconsistency between the entry, BAS prep and the coding. | Resolve the posting date before building lines and pass it to `contractAdjustmentCoding`. In BAS prep, select posted variations by the entry's `entry_date` (join the journal entry) and flag `moved_from`. Add a test under `post_to_first_open_date_with_note`. Alternatively, pass a reject-only option for variations and document it. |
| m1 | Drift clamp: δ = 0.00 when it would run against the change (question 3) | Acceptable as a guard, but silent | MINOR | `single-supply-change-gst.ts` lines 35-37 | The rounding is monotone, so for any T = round(rate × N) δ always has the sign of Δ or is zero. The clamp is reachable only for T drifted under the pre-T-0292 rule, or if a tax code's rate changes for the same code id. Clamping keeps the row CHECK but leaves a 0.01 over- or under-statement uncorrected. `changeGst` also returns 0 when Δ = 0, so a final invoice with no change keeps a drifted T, and R11 (GST = round(rate × final net)) is then not restored. DL-1361 says "recorded, not hidden", but nothing records it per transaction. | Return `{tax, clamped: corrected − T}` and store or list the uncorrected residue in BAS prep (exception list). True up on the final invoice: post round(rate × final net) − T on a separate uncoded-net, coded-GST correction line of either sign. Alternatively, prove with a one-off query that no drifted contract exists (pre-release) and make the clamp throw an internal error. Add a db test for the clamp path. |
| m2 | Later (GP-040b) receipt dated before a posted variation (allowed) | Correct, one caveat | MINOR | `single-supply.ts` R5 limit | The GST content of the receipt does not depend on the variation, so allowing it is correct. Caveat: the R5 limit (receipts ≤ contract total) is checked against the *varied* total even when the receipt predates the variation. An increase agreed later can therefore validate an earlier overpayment. | Accept, or limit by the total as at the receipt date. Document it in RQ-0222. |
| m3 | RQ-0222 S2 section mapping | Probably mis-cited | MINOR | Prior knowledge; ATO search extract (GSTD 2016/2 footnotes mention s 19-40, 19-45, 19-50, 19-55) | My recollection is: increasing adjustments for supplies are s 19-40 (amount s 19-45); decreasing adjustments are s 19-50 (amount s 19-55). RQ-0222 S2 calls s 19-55 the increasing adjustment. Unverified on both sides. | Correct the citation in the T-0350 primary-law reading. Do not edit RQ-0222 in place; supersede it or add an addendum. |
| m4 | GP-022 path records the change GST as GST on \|Δ\| | Informational inconsistency | MINOR | `single-supply-final.ts` lines 310-326 | On the unattributed or cash paths, the recorded change tax is not posted, but it can differ by a cent from (GST on final) − (GST on previous). If it is ever shown to a user as "GST of the change", it conflicts with GP-060. | Use the same difference measure for the recorded figure, or label it "indicative". |
| m5 | Rate source for the corrected GST | Edge | MINOR | `single-supply-variation.ts` lines 161-166 | The corrected GST uses the rate of the contract's tax code in force on the variation date. If that code's rate row ever differed from the rate used at attribution, δ would absorb a rate change. Div 19's corrected amount uses the GST payable on the supply (inference). | Use the attribution's rate, or refuse when the rates differ. |
| C1 | Measure δ = round(rate × (N + Δ)) − T for variations (question 1) | **CONFIRMED** | — | Div 19 previous vs corrected GST amount (prior knowledge; ATO search extract consistent); ADR-0089 R11 | The adjustment is defined on the whole supply's GST, not on GST of the change, and T (attribution plus posted δs) is the "previous GST amount" taking earlier adjustments into account. The rounding is one line by the company rule, the same as the attribution. | None. |
| C2 | Same measure on GP-045b/c final-invoice changes | **CONFIRMED** | — | `single-supply-final.ts` 310-333; GP-045 balances "GST collected = 10 % of final price" | taxTotal = T + δ = round(rate × final net) for undrifted T. The 45b/c figures are unchanged (round(1,050.00) − 1,000.00 = 50.00; round(950.00) − 1,000.00 = −50.00). A zero δ posts the coded change line with tax 0 and no GST line (`signed()` skips zero). | None (see m1 for drifted T). |
| C3 | GP-060a–c re-derived | **CONFIRMED** | — | GP-060 | 60a: round(1,000.005) = 1,000.01, δ 0.01; lines 0.05 + 0.01 = 0.06 both sides; G1 +0.06, 1A +0.01. 60b: round(1,000.010) = 1,000.01, δ 0.00; two lines of 0.05; G1 +0.05, 1A 0. 60c: AR 11,000.11 = 10,000.10 + 1,000.01; Dr 11,000.11 + 6,000.00 = 17,000.11 = Cr 10,000.10 + 400.01 + 6,600.00. Unbilled 400.00 + 0.01 = 400.01, cleared. Total GST 1,000.01 = round(10 % × 10,000.10). Party tags match the GP-057 pattern. Under half-even rounding the cent would move from 60a to 60b with the same total; the company rules are half-up. | None. |
| C4 | First, GST-attributing receipt dated before an unposted variation refused | **CONFIRMED** | — | `single-supply.ts` 377-392 | GP-040a attributes on the current known net, so a receipt dated before the agreement would attribute a later-agreed price in an earlier period. | Keep. Note that B2's unattributed and cash path is the same hazard and needs the same refusal. |
| C5 | Variation after attribution but before a later 40b receipt; cash-basis receipt before a variation | **CONFIRMED** | — | RQ-0222 Q1 items 3-4 | Neither document's figures depend on the other's date. | None. |
| C6 | Line memos "Contract variation: …"; BAS-prep `variations` list; ±0.04 zero-GST test; migration-number DL-1363 | **CONFIRMED** (subject to M2 for BAS-prep period selection) | — | code and tests | — | — |

### Question 4: did superseding SS-PLAT-236 / 237 / 159 lose invariants?

- SS-PLAT-237 → 301 (variation property) and SS-PLAT-159 → 301 (final property): only the GST oracle changed, from
  the per-change sum to round(10 % × final net). Balance, unbilled = 0, prepayments = 0, AR open and BELOW_CASH
  assertions are kept, and the variation property gains pre-attribution variations plus `attributed = gstOf(current)`.
  **No invariant lost.**
- SS-PLAT-236: the deleted assertions (receipt, final invoice and cancellation dated before the last variation
  refused) and the r6 case (variation before the last variation or receipt) encoded one invariant: *every document's
  figures are the contract's figures as at its own date*. SS-PLAT-300 now asserts the opposite for the final
  invoice, the cancellation and variation-before-variation. **That invariant was lost and should be restored** for
  those three cases (B1–B3). Receipts that do not attribute may stay allowed (C5, m2).

## 4. Proposed journals

**Restoring B1–B3 needs no journal:** the refusals write nothing.

**M1 follow-up (optional, after research):** contract 10,000.00, attribution on 2026-09-15 by receipt
3,300.00 (T 1,000.00), variation to 10,500.00 agreed on 2026-09-10, recorded after the attribution.
Post GP-057a lines with **entry date 2026-09-15** (the attribution date). The document keeps variation_date
2026-09-10, and the memo says "Contract variation agreed 2026-09-10, corrects the attribution of 2026-09-15".

| # | Account | Debit | Credit | Tax code | Party |
|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS (varied consideration not yet received) | 500.00 | | — | Acme |
| 2 | system:GST_ATTRIBUTED_UNBILLED | 50.00 | | — | Acme |
| 3 | system:CUSTOMER_PREPAYMENTS (price increase, corrects attribution) | | 500.00 | GST (tax 50.00) | Acme |
| 4 | tax:GST.collected | | 50.00 | GST | — |
| | **Total** | **550.00** | **550.00** | | |

BAS: period of 2026-09-15: G1 +550.00, 1A +50.00. This is what the attribution would have reported if recorded in order.
If that period is locked: `reject` refuses, and `post_to_first_open_date_with_note` posts in the first open period,
which BAS prep lists as an error correction (`error_correction`, the same flag as receipt reversals). Before adopting,
confirm the ATO GST-error correction time and value limits. This needs a golden (draft "GP-06x") under
the standing delegation, with its own research.

## 5. Sources, access and limits

- legislation.gov.au (C2004A00446): `curl` CONNECT 403 through the proxy on 2026-12-07. austlii s19.40: CONNECT 403.
  ato.gov.au law view (GSTR 2000/19) and the GSTD 2016/2 PDF: HTTP 403 (curl and WebFetch).
  ATO "making adjustments" page: WebFetch 403. **No primary text was read.**
- A web search on 2026-12-07 returned only an AI summary of these pages, not text I could read myself:
  - [ATO GSTD 2016/2](https://www.ato.gov.au/law/view/pdf/pbr/gstd2016-002.pdf): the adjustment is described as
    "previously attributed GST amount" vs "corrected GST amount", with footnote references to s 19-40, 19-45, 19-50
    and 19-55. Which section is which was ambiguous in the summary.
  - [ATO: making adjustments on your activity statements](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/in-detail/managing-gst-in-your-business/reporting-paying-and-activity-statements/making-adjustments-on-your-activity-statements):
    an adjustment concerns a figure that was correct when lodged; an error concerns a figure that was wrong when
    lodged. This supports treating M1 as an error, not an adjustment.
  - [ATO: when to make adjustments](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/when-to-make-adjustments)
  - [ATO: correcting GST errors](https://www.ato.gov.au/business/gst/in-detail/managing-gst-in-your-business/reporting,-paying-and-activity-statements/correcting-gst-errors/?page=3)
    (title only; the limits were not read).
- Prior knowledge, not re-read: GST Act Div 19 (s 19-10, 19-40/45, 19-50/55), s 29-5, s 29-20(1), s 29-75/80;
  AASB 15 para 18-21 (contract modifications). Reporting tier was not established; AASB 15 applies to all tiers.
- Follow-ups: T-0350 (primary-law reading) should also confirm (a) the section mapping (m3), (b) whether an event
  before attribution is an error or an adjustment (M1), and (c) the GST-error correction limits.

## 6. Draft decision-log entries (report only; not written to the repo)

- **DL-1406 — Restore three ordering refusals that DL-1360 removed (supersedes DL-1360 in part).** Refused
  (INVALID_SINGLE_SUPPLY, nothing written): a variation dated before the contract's last variation; a final invoice
  dated before the last variation; a cancellation dated before the last variation. Why: accounting review of T-0292
  B1–B3. With an absolute varied-net input, the final price would depend on recording order. A final invoice or
  cancellation dated before a variation consumes N and T that include a later-agreed price, which misstates the BAS
  period and the adjustment amount. Allowed orders stay allowed: variation before a later 40b receipt, non-attributing
  and cash receipts before a variation. SS-PLAT-300's "ord-2", "ord-4" and "ord-5" cases are superseded by a new
  scenario that asserts refusal. RED first.
- **DL-1407 — Variation dated before the attribution: keep the refusal, then research posting at the attribution
  date.** Keep the DL-1360 case-2 refusal; the message names the locked-period and posted-variation dead ends. Card a
  follow-up to post the GP-057 lines dated at the attribution date as a correction of the attribution (error
  correction under the lock policy), after reading the ATO GST-error correction guidance. A new golden is required.
- **DL-1408 — Variations under the post-to-first-open lock policy and the drift clamp.** Resolve the posting date
  before coding (GST-ADJ) and list posted variations in BAS prep by entry date with `moved_from`. Test under
  `post_to_first_open_date_with_note`. `changeGst` reports a clamped residue, which BAS prep lists as an exception,
  and the final invoice trues the contract GST up to round(rate × final net). Alternatively, prove pre-release that
  no drifted contracts exist and make the clamp an internal error.
