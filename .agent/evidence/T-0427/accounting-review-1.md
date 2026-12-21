# Accounting review: T-0427, ADR-0140 R6/R10 applied to single-supply BAS labels (AC-5)

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

## 1. Scope and identification

| Item | Value |
|---|---|
| Task | T-0427, AC-5 (independent accounting review of the presentation) |
| Branch / commits reviewed | `feat/T-0427-bas-r6-labels`, `git diff 48e33702 26ef0ee0` (6 commits, 7b324371..26ef0ee0) |
| Builder | claude (per card, DL-1616..DL-1619) |
| Reviewer | Claude (Opus 5.5), running as an accountant-reviewer sub-agent. This is **not** a different provider from the builder. It is extra accounting evidence and does **not** satisfy the cross-provider gate (verify gate 8 stays PENDING until Codex or another provider reviews). |
| Review date | 2026-12-21 |
| Mode | Read-only. No product code, tests, goldens or evidence were edited. Tests were **not** re-run by the reviewer. Test results come from the builder's evidence (`.agent/evidence/T-0427/verify-20261221.txt`: 15 PASS, gate 8 PENDING). |
| Read | RQ-0253, RQ-0243/0245/0246/0247 (conclusions), ADR-0140 A1/A2/A3, DL-1616..DL-1619, `packages/modules/ar/src/single-supply-bas.ts`, `packages/modules/tax/src/bas.ts` (`entryIds`), `bas-r6-labels.db.test.ts`, `single-supply-bas.db.test.ts` (AC-7 change), `bas.controller.ts`, migration 0109 (`bas_lodgement`), GP-044, GP-045, GP-057 in `Docs/accounting/postings.md`, T-0456, T-0457 |

Scenario assumptions: an Australian GST-registered supplier; accruals basis; monthly BAS; `credit_note_bas = net` (default); decreasing adjustments from the four single-supply sources (GP-044a/c cancellation, GP-044d refund, GP-045c final-invoice price reduction, GP-057b variation decrease); the supplier holds its own adjustment note when it issues it (RQ-0245). Cash basis and `ato_adjustment` are outside the tested scope (T-0456).

## 2. Overall verdict: PASS WITH MAJORS (no BLOCKER; not a FAIL)

For the tested path (accruals, `net`, lodgements recorded completely and in time, figures lodged as prepared), the treatment is correct:
- the exclusion test,
- the carry-forward to the first BAS lodged while the note is held,
- the labels moved,
- the reconciliation arithmetic.

The three MAJORs do not misstate the tested scenarios. They must be resolved before production use:
- **M1.** Carry-forward is recomputed from lodgement *days*, not from what each BAS actually reported. That can double-count or lose a decrease.
- **M2.** `ato_adjustment` and the cash basis are not verified, and the cash basis is incomplete.
- **M3.** The statutory wording has still not been read directly.

**Not verified by the reviewer:**
- The primary text of the GST Act s 29-20(3), s 29-80 and Div 93, and of GSTR 2000/29 and GSTR 2013/2. The ATO returns 403 and legislation.gov.au is not on the allowlist (§5).
- The test runs. These come from the builder's evidence only.

## 3. Answers to the six questions

### Q1. Does the rule match the law and the ATO guidance?

**CONFIRMED for the stated assumptions, read from search extracts (not primary text).**

- **$75 threshold.**
  - The rule is applied per decrease, on GST, as strictly greater than $75.00: `d.tax > ADJUSTMENT_NOTE_REQUIRED_OVER`.
  - The ATO extract says: "Generally, you need a valid adjustment note before you can make a decreasing adjustment, unless the adjustment is for GST of $75 or less."
  - An explanatory statement extract says that under s 29-80 the requirement to hold or issue a note does not apply where "the amount of the adjustment is $75 or less, or such higher amount as [the regulations specify]".
  - The fixture tests both sides of the boundary: $75.00 stays, $75.01 moves. That is correct.
  - One ATO page extract says "below the $75 threshold", but the statutory wording "$75 or less" governs, and the code matches it.
  - I did not verify whether any regulation now sets a higher amount (see M3).
- **"Held at lodgement".**
  - The ATO-referenced instrument extract says: "a decreasing adjustment of more than $75 cannot be attributed in a GST return to a tax period until an adjustment note is held".
  - GSTR 2000/29, as extracted in RQ-0253 S2, gives the "first tax period for which you have an adjustment note when you lodge" wording.
  - The R8 test (issued and recorded by the lodgement day for a lodged period; issued by the as-at date for a preview) is a reasonable evidential proxy for "held".
- **First BAS lodged after holding the note.**
  - The code orders lodged BASs by `(lodged_on, period_from)` and gives the decrease to the first one lodged while the note is held. This follows the ATO's "next/first activity statement you lodge after you receive the note" (extract).
  - s 29-20(3) speaks of "the first tax period for which you give ... a GST return at a time when you hold" the note. Its exact text is not read here (M3).
  - The two readings differ only when returns are lodged out of period order. Lodgement order is the natural reading and matches the ATO guidance.
- **Note issued after the period end but before lodgement.**
  - The decrease stays in its own period, which is correct. The note is held when that period's return is given.
  - SS-PLAT-438 proves it: September's $75.01 decrease with a note dated 5 October, lodged after that, stays in September and no later period takes it.
- **GSTR 2013/2.** Relevant only through RQ-0245: the supplier must hold the note, and must issue it within 28 days of a request. Nothing in T-0427 conflicts with it.

### Q2. Are the right labels moved?

**CONFIRMED for `net`/accruals. MINOR m1 on later-period presentation.**

- The amount moved is the decrease entry's own label contribution: `basLabels` restricted by `entryIds`.
- **GP-044a.** Line 1 is a debit of 10,000.00 to CUSTOMER_PREPAYMENTS (a liability, so treated as a sale) with GST tax −1,000.00. That gives G1 −11,000.00 (GST-inclusive) and 1A −1,000.00. It matches the golden's Tax/BAS line and the recorded `decrease_net`/`decrease_tax`.
- **GP-045c and GP-057b.** Only the reduction line carries a tax code. The other lines (revenue 10,000.00, unbilled, AR) are uncoded, so they do not enter `coded`. Moving the whole entry therefore moves exactly the decrease: G1 −(net + GST), 1A −GST. This is checked against the golden tables.
- **G3 and 1B.**
  - The decreases are taxable supplies, so G3 does not move. It would move only if a decrease entry carried GST-free coded lines, and none of the four goldens does.
  - 1B does not move under `net`. Under `ato_adjustment` the GST-ADJ line goes to 1B (GP-058). The design handles this, but it is not tested (M2).
- **Figures in the fixture:**
  - The excluded October figures are G1 −825.11 (GST-inclusive) and 1A −75.01.
  - The reported October figures are G1 −825.00 and 1A −75.00. Presented, that is G18 825.00 and 1B 75.00.
  - November carries in G1 −825.11 and 1A −75.01. Presented, that is G18 825.11 and 1B 75.01.
  - Net 750.10 plus GST 75.01 equals 825.11. The GST-exclusive net appears only in the `carriedIn` and `missingAdjustmentNotes` details, never as a label. That is correct, because G1 is GST-inclusive.
- **Effect on 1A − 1B.** It moves by exactly the decrease's GST in both periods, so the GST payable is right.

### Q3. Is the GST reconciliation sound?

**CONFIRMED for accruals/`net`. MAJOR M2 for the other settings.**

- **Formula and signs.** The reconciliation is control movement (credit − debit on GST_COLLECTED, non-draft, by entry date) + excluded GST − carried-in GST, compared with the reported 1A before presentation. The signs are right:
  - A decrease debits GST collected, so the control movement is negative.
  - Adding the excluded GST back removes the excluded decrease.
  - Deducting the carried-in GST adds the decrease that 1A now carries.
- **Worked check:**
  - October: −150.01 + 75.01 = −75.00, which equals 1A −75.00. Unexplained 0.00.
  - November: 0.00 − 75.01 = −75.01, which equals 1A. Unexplained 0.00.
- **Unexplained line.**
  - The excluded/carried GST is taken from the document (`d.tax`), while `reportedRaw` uses the entry's label contribution. If the two ever differ, the `unexplained` line shows it instead of hiding it. That is good diagnostic design.
  - The same line also absorbs manual journals posted to GST collected without a tax code, which is what it is for.
- **Other settings.** Under `ato_adjustment` the control movement includes the decrease but 1A does not, so `unexplained` would show a spurious −GST. On the cash basis, the control movement (by accrual date) and 1A (by cash) diverge. T-0456 already records both. See M2.

### Q4. Is the DL-1617 limitation acceptable, and how should T-0457 handle it?

**Acceptable only as a documented MVP limitation before release. It is wider than DL-1617 says. See M1.**

DL-1617 describes one case: a late-recorded earlier lodgement moves a carried decrease from one lodged BAS to another. That is a timing misstatement, overall net zero.

The same root cause also creates:
- **(a) A lost decrease.**
  1. The *own* period's lodgement is recorded late, after a later BAS was lodged without the decrease. Before that record exists, nothing is carried, because carrying needs the own period to be lodged.
  2. Once the own period is recorded, the later lodged BAS "takes" the decrease when it is recomputed, and later previews then skip it.
  3. It was never actually claimed, so GST is overpaid.
  - The same happens when the own period was lodged outside LedgerForce and never recorded.
- **(b) A double claim.** A lodged BAS reported figures different from what the current preparation shows. Examples:
  - a BAS prepared before T-0427, when the labels still included unheld decreases;
  - a BAS where the preparer adjusted figures by hand.

T-0457 should:
1. **Snapshot at lodgement.** At `recordBasLodgement`, store an immutable snapshot of what was lodged: the `reportedRaw` labels, and the ids of the excluded and carried-in decreases. The preparer confirms "lodged as prepared" or enters the lodged figures. This is additive, needs a migration and a DL entry, and touches no ledger table.
2. **Decide carry-forward from the snapshots.** A decrease is carried into the next preview when it has been excluded and no snapshot has claimed it. It should not be inferred by recomputing from lodgement days.
3. **Warn on mismatch; do not refuse.** When a later-recorded lodgement means the law attributes a decrease to a different BAS than the one that claimed it, warn on both periods and give the amount. Point the preparer to the ATO's correcting-GST-errors process (fix it in a later BAS within the error-correction limits, or revise the earlier BAS). Refusing the record would hide what really happened.
4. **Handle missing lodgement records.** Warn when a period before the latest recorded lodgement has no lodgement record and has decreases left out (case (a)).
5. **Handle old lodgements.** For lodgements recorded before the snapshot existed, ask the preparer to confirm whether each listed decrease was claimed in that BAS.

### Q5. Is the SS-PLAT-232 AC-7 change (DL-1618) legitimate?

**CONFIRMED. It follows from R6 and does not weaken the test.**

- The original expectation (G18 11,000.00 / 1B 1,000.00 in December with no note) claimed a GST 1,000.00 decrease without a held note. That is exactly what s 29-20(3) and R6 forbid.
- The test now asserts the R6 outcome (raw unchanged, decrease listed, labels nil, no moves).
- It then issues the note (dated 2026-12-05, December unlodged, as-at today, so held). After that it re-runs **every** original assertion unchanged: basis, raw, labels G18/1B, moves. It also adds `missingAdjustmentNotes = []`.
- Nothing was skipped, loosened or deleted. The direct `UPDATE app.company` (legal name and ABN) touches company master data, not a ledger table, and is needed for a valid note.
- Later tests in the same file (AC-4 onwards) do not depend on C1's note being missing.

### Q6. Is there any risk of double-counting or of a decrease being lost?

**Within one consistent data set, no.**
- **Excluded and carried-in sets do not overlap.** Excluded decreases have their entry date in P. Carried-in decreases have their entry date in a lodged period that ends before P starts.
- **Lodged periods cannot overlap.** `bas_lodgement` has a unique key on the period, and the module refuses overlapping periods under an advisory lock. So the `own` join cannot return a decrease twice.
- **Each decrease goes to exactly one lodged BAS.** The "no earlier lodged BAS held it" test gives it to one lodged BAS, and a lodged period recomputes to the same answer (SS-PLAT-437 AC-3).
- **Unlodged previews.** Two can both show the same decrease until one is lodged. This is documented, and it resolves when the first is lodged. When a later period is lodged first, the intermediate preview drops the decrease, which is correct.

**Across the real world, yes. These are M1 and M2:**
- Recomputation assumes the lodged figures equal the current preparation, and that lodgement records are complete and recorded in time.
- On the cash basis, the share of a final-invoice reduction settled in a later period escapes the note test, because exclusion is driven by entry date.
- Nothing in later periods shows decreases still waiting for a note (m2).

## 4. Findings table

| # | Item | Verdict | Severity | Source | Reasoning | Proposed action |
|---|---|---|---|---|---|---|
| M1 | Carry-forward recomputed from lodgement days, not from what each BAS reported | Defensible design for the MVP; risk of double claim or lost decrease | **MAJOR** | ATO adjustment-notes guidance (extract): report "in the next/first activity statement you lodge after" receiving the note; migration 0109 (lodgement stores only day/reference) | See Q4 and Q6. Lost decrease when the own-period lodgement is recorded late or never recorded; double claim when a BAS was lodged with figures different from the current preparation (including pre-T-0427 preparations that included unheld decreases). | Widen T-0457: snapshot at lodgement, carry-forward from snapshots, mismatch warning, missing-lodgement warning, confirmation for old lodgements. Fix before production. |
| M2 | `ato_adjustment` and cash basis | Not verified; cash incomplete | **MAJOR** | GP-044/GP-045/GP-058 Tax/BAS lines; `bas.ts` cash branch | Under `ato_adjustment` the reconciliation compares GST collected to 1A only, so `unexplained` = −excluded GST (spurious). On cash, an entry's label contribution in a period is the share settled then. The exclusion and carry-in use the own period's share, but shares settled in later periods are never tested against the note rule. Neither path is guarded or flagged on screen. | T-0456 as carded. Until it is done, show a "R6 verified for accruals with `net` only" notice when the basis is cash or `credit_note_bas = ato_adjustment`. |
| M3 | Statutory wording (s 29-20(3), s 29-80, any regulation raising $75, Div 93) | Unverified primary text | **MAJOR** | Search extracts only; T-0428 still owns the statutory reading (RQ-0245) | The treatment matches every extract (ATO guidance, the explanatory statement on s 29-80, the instrument wording). Still, "first tax period for which you give a return" (chronological) and "first return lodged" (lodgement order) can differ when returns are lodged out of order. | Complete T-0428 with the Federal Register text: compilation number, date and section numbers. Record which reading is adopted for out-of-order lodgement. |
| m1 | Carried decrease presented under `net` | Defensible; label choice not sourced | MINOR | ATO "How to make adjustments" (extract): increasing adjustments at G7/1A, decreasing at G18/1B; accounts method decreasing at 1B | Under `net`, a carried decrease reduces the later period's G1/1A and becomes G18/1B only if the period nets negative. GST payable (1A − 1B) is identical. G1 is understated against "sales made this period". This is consistent with Approved GP-029 `net` for same-period decreases, and RQ-0253 Q2 confidence is medium. | Note in RQ-0253, or in a successor, that carried decreases follow the company's `credit_note_bas` setting. Recommend `ato_adjustment` where the preparer wants ATO adjustment labels. No change needed for T-0427. |
| m2 | No register of decreases still waiting for a note after their own BAS is lodged | Gap in visibility | MINOR | ATO guidance (extract) on claiming once the note is held | A decrease left out of a lodged period is listed only on that period's preparation. Later previews do not show it until the note is held, so it can be forgotten. Whether any time limit applies to claiming a carried decreasing adjustment (Div 93; TAA 1953 refund limits) is **unverified**. One ATO ruling extract says the 4-year credit entitlement rule (s 93-5) does not apply to adjustments. | Follow-up card: list "pending, note not held" decreases from earlier lodged periods on each preview; research the time limit. |
| m3 | Test coverage | Adequate for ACs; some paths untested | MINOR | `bas-r6-labels.db.test.ts` | Not tested: a later period lodged before an intermediate one (the lodgement-order branch `(l.lodged_on, l.period_from) < (...)`); decreases from two different own periods carried into one BAS (the `byPeriod` grouping); a GP-044a/c or GP-045c source in R6 (only GP-057b is used). | Add these to T-0456 or T-0457 fixtures. |
| C1 | $75 per decrease, strictly greater | Correct | CONFIRMED | ATO adjustment notes (extract); s 29-80 ES extract | Boundary is tested. | — |
| C2 | Held-at-lodgement test (R8) and note after period end, before lodgement | Correct | CONFIRMED | GSTR 2000/29 (RQ-0253 S2 extract); ATO instrument extract | SS-PLAT-438. | — |
| C3 | First BAS lodged while held; lodged period stable on re-preparation | Correct for complete, timely records | CONFIRMED | ATO guidance extract; GSTR 2000/37 extract (RQ-0253 S3) | SS-PLAT-437 AC-1 and AC-3. | — |
| C4 | Labels moved (G1 GST-inclusive, 1A GST; G3 untouched) | Correct for `net`/accruals | CONFIRMED | GP-044a, GP-045c, GP-057b tables and Tax/BAS lines | Recomputed by hand from the goldens. | — |
| C5 | Reconciliation arithmetic | Correct for `net`/accruals | CONFIRMED | — | October and November recomputed by hand. | — |
| C6 | AC-7 test change (DL-1618) | Legitimate consequence of R6 | CONFIRMED | s 29-20(3) via extracts | Every original assertion still runs once the note is held. | — |
| C7 | No journal or golden change; tenant/company filters | Correct | CONFIRMED | ADR-0140 A1; verify gate 4 (Docs/accounting unchanged) | Read-only preparation. Every new query filters on `company_id` and runs under RLS. `entryIds` filters after the existing company-scoped query. | — |

## 5. Proposed superseding journals

None. R6 and R10 are presentation rules, and the Approved goldens (GP-044a/c/d, GP-045c, GP-057b) correctly record each event on its date. No ledger correction is proposed. The changes proposed for M1 (a lodgement snapshot) are tax-module records, not journals.

## 6. Sources, access and inference limits

Retrieved 2026-12-21.

| Source | Access | Used for |
|---|---|---|
| ATO, *Adjustment notes* — https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/adjustment-notes | WebFetch **HTTP 403**. Search extract only. | Need a valid note unless GST is $75 or less; report in the next BAS lodged after receiving the note (paraphrased extract, not exact text) |
| ATO, *How to make adjustments* — https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/how-to-make-adjustments | Search extract only (not fetched) | Increasing adjustments at G7/1A, decreasing at G18/1B (m1) |
| ATO, *When to make adjustments* / *About GST adjustments* (same section) | Search extract only | Adjust in the period you become aware (accruals) |
| Explanatory statements and instruments on legislation.gov.au (e.g. F2022L01272 ES, F2017L00420) | Search extracts only. **legislation.gov.au is not resolvable from this session.** It must be allowed in network settings for a primary read. | s 29-80: note not required where the adjustment is $75 or less, or a higher amount set by regulation; "a decreasing adjustment of more than $75 cannot be attributed ... until an adjustment note is held" |
| ATO, *Time limits on GST credits and refunds*; MT 2024 CP001 extract | Search extract only | 4-year credit limit; extract says the s 93-5 entitlement rule does not apply to adjustments. The decreasing-adjustment time limit is **not established** (m2). |
| GST Act s 29-20(3), s 29-80, Div 93 (primary) | **Not read** (legislation.gov.au blocked; ATO 403) | — (M3) |
| GSTR 2000/29, GSTR 2000/37, GSTR 2013/2, PS LA 2004/11 | Not read by the reviewer. Relied on the extracts recorded in RQ-0253 and RQ-0245. | Held-at-lodgement and first-tax-period wording |
| Repository code, goldens, tests, migration 0109 | Read at 26ef0ee0 | All re-derivations |

**Inference limits:**
- The comparable-system behaviour in RQ-0253 (Xero, MYOB, Odoo) is from the builder's knowledge and was not re-read by anyone.
- The lodgement-order reading of "first tax period" is an inference supported by ATO guidance, not by statutory text.
- Hand checks cover the fixture amounts only.

**Follow-up checks:**
- T-0428 statutory reading (M3).
- T-0456, with the interim notice (M2).
- T-0457, widened per Q4 (M1).
- A new card for the pending-note register and the time-limit research (m2).
- Independent cross-provider review (gate 8). This report does not replace it, and it is not a human-gate approval.
