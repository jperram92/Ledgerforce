# T-0293 / ADR-0140 accounting review 1: adjustment notes as issued documents and the over-$75 BAS flag

> This is an AI accounting review, not a review by a registered practitioner. It holds no TPB
> registration or professional indemnity insurance and cannot sign or lodge anything. It gives
> technical findings, not professional certification. The owner chose this approach instead of
> paid external review in the preserved source lineage (872c4fa, source DL-0248).

## 1. Scope, author, commit, date

- **Reviewed:** ADR-0140, RQ-0243, card T-0293, DL-1495..DL-1499, migration
  `packages/db/migrations/0104_ar_adjustment_note.sql`, `packages/modules/ar/src/adjustment-notes.ts`,
  the `missingAdjustmentNotes` block of `packages/modules/ar/src/single-supply-bas.ts`,
  `packages/modules/documents/src/adjustment-note-html.ts`, and the tests
  `adjustment-notes.db.test.ts` and `adjustment-note-html.test.ts`.
- **Builder:** claude. **Reviewer:** claude, as the accountant-reviewer sub-agent. The same provider
  wrote both, so this review is extra evidence only. It does **not** replace the independent
  cross-provider review (AGENTS.md section 2, step 8).
- **Commit:** merge `1f8b00f6` (T-0293). The working tree was at `1aa5cb49`, which makes no change
  to the reviewed files. **Date:** 2026-12-13 (UTC).
- **Assumptions:** an Australian GST-registered entity on the accruals basis with monthly BAS, as in
  the tests. Single-supply contracts. The four sources of a decrease are GP-044a/c, GP-044d,
  GP-045c and GP-057b. The postings themselves are Approved goldens and are not re-reviewed here.
  Nothing in T-0293 posts, so no journal is re-derived.

## 2. Overall verdict: **PASS WITH MAJORS**

There is no blocker. The note contents, the measurement of the $75 threshold, the numbering and
the immutability all hold for the stated assumptions. Three majors must be resolved before
production use:

- the hold-before-claim rule is not enforced and the amount to defer is not quantified;
- a note counts as "held" whatever its date, and future dates are accepted;
- a note can be issued without the supplier's ABN.

**Unverified items.** The text of the GST Act (ss 29-20, 29-75, 29-80) and of the Adjustment Note
Information Requirements Determination 2022 (F2022L01272) was **not read directly**:

- legislation.gov.au and austlii.edu.au were refused by the proxy (403 / ENOTFOUND);
- ato.gov.au returned 403;
- xero.com and other vendor sites failed with ENOTFOUND.

Every legal statement below comes from **search-engine extracts** of the cited pages, or from
accounting inference, and is labelled that way.

### Tests run by this reviewer (2026-12-13)

| Command | Result |
|---|---|
| `pnpm vitest run --project db packages/modules/ar/src/adjustment-notes.db.test.ts` | 7/7 passed (local PG 16 harness, DL-0007) |
| `pnpm vitest run --project unit packages/modules/documents/src/adjustment-note-html.test.ts` | 2/2 passed |
| `pnpm vitest run --project db packages/modules/ar/src/single-supply packages/db/src/cross-tenant` | 15 files, 77/77 passed. The `single-supply.prop.db.test.ts` worker logged a fork-termination timeout after it finished; this did not fail the run |
| `pnpm vitest run --project db packages/db/src/rls.db.test.ts` (cross-tenant suite, includes `app.adjustment_note`) | 1081/1081 passed |

## 3. Answers to the questions asked

### Q1. Do the required note contents match the law?

**Yes**, on the extracts available.

Search extracts of the 2022 Determination s 4(1) require:

- (a) an indication that the document is an adjustment note, and the effect of the adjustment
  (positive or negative);
- (b) the identity of the supplier, including its ABN;
- (c) the identity or ABN of the recipient;
- (d) the date of issue;
- (e) a brief explanation of the reason;
- (f) the amount of the adjustment to GST, unless the alternative method in s 4(3) is used.

The template prints all of these:

- the "Adjustment note" title;
- the sentence "records a decreasing adjustment of GST of $X";
- the supplier's name and ABN;
- the customer's legal name (NOT NULL in the schema) and ABN when held;
- the date of issue and the reason;
- the decrease net, GST and total.

It also prints the earlier document and the date of the change. The law does not require these
two, and they do no harm.

The law requires no document number. A gapless number is good practice, and it is how comparable
systems work.

**Gap:** the supplier's ABN can be null (finding M3).

### Q2. Are timing and attribution right (the note must be held before the decrease is claimed)?

**Partly.**

The ATO guidance extract says: "you need a valid adjustment note before you can make a decreasing
adjustment … unless the adjustment is for GST of $75 or less". If the note is not held at
lodgement, the adjustment goes into "the first BAS you lodge after receiving the adjustment note".

The explanatory statement to F2022L01272, as extracted, says:

- "a decreasing adjustment of more than $75 cannot be attributed in a GST return to a tax period
  until an adjustment note is held";
- the requirements to "hold or issue" a note do not apply at $75 or less.

The ATO explanatory statement esli2026-034, as extracted, paraphrases s 29-20(3) as: an *entity*
cannot attribute a decreasing adjustment unless it holds an adjustment note.

None of these extracts limits the rule to the recipient. The accounting inference, still unverified
against the Act, is that the supplier's own decreasing adjustment above $75 also waits until the
supplier holds the note, meaning a copy of the note it issued. That is the T-0407 question, and the
evidence leans towards "yes".

The build posts the decrease on the document date, as the Approved goldens require, and flags it
in BAS preparation. Flagging is a defensible interim hedge. However:

- the flag is advisory only;
- the prepared 1A/G1 figures still include the flagged decreases;
- no total of the deferrable GST is returned;
- no path exists to report the decrease in a later BAS.

See M1. Whether a note counts as held is also measured without regard to its date (M2).

### Q3. Are the threshold edge cases right?

**Yes.**

- The extracts say the threshold applies to "the amount of the adjustment", meaning the GST
  ("adjustment is for GST of $75 or less"). The ATO example of a $660 discount gives a $60
  adjustment.
- The code compares the GST (`decrease_tax` / `-change_tax`). It does not compare the GST-inclusive
  or GST-exclusive price, so the GST-inclusive versus GST-exclusive question does not arise.
- `> 75.00` is flagged and exactly `75.00` is not, which matches "or less". The test covers exactly
  75.00 (not flagged) and 100.00 (flagged).
- The $75 test for tax invoices ($82.50 GST-inclusive value) is a different rule and is correctly
  not used here.

Minor gaps:

- there is no test at 75.01;
- RQ-0243 says the exemption applies only to the recipient, but the explanatory-statement extract
  says the exemption covers both the duty to *issue* and the duty to *hold*. The supplier may still
  issue a note voluntarily, which the build allows.

### Q4. Are numbering gaps, cancellation and reissue handled?

**Numbering: yes.**

- `nextNumber` on `ar_credit_note_document` takes a row lock inside the caller's transaction.
- Every refusal (UNKNOWN_SOURCE, NO_DECREASE, INVALID_ADJUSTMENT_NOTE for a bad or early date)
  happens before the number is drawn.
- A replay returns the existing note.
- A later insert failure rolls back the counter with the rest of the transaction.
- The tests show consecutive numbers and that refusals and replays burn no number.

**Cancellation and reissue: not handled, and currently not needed.**

- The note is immutable, one per source, and has no void or supersede path.
- Its particulars are copied from the immutable posted entry.
- No reversal path exists today for a single-supply cancellation, refund or variation. I searched
  the module and found none.

So an issued note cannot become inconsistent with the ledger today. It becomes a gap when a
correction or reversal path is added (for example T-0351). See m4.

A "reissue" in the sense of giving the customer another copy re-renders the same number. The
supplier and customer identities are read at render time, though, so a copy made after a name or
ABN change differs from the original (m1). Delivery and a stored PDF are T-0406.

### Q5. Do the tests prove it?

**Mostly.** The tests prove:

- all four sources are flagged above $75;
- exactly $75 and increases are not flagged;
- a note clears the flag only for its own decrease;
- another period is unaffected;
- the series number, outbox event, default date, replay, refusals and immutability;
- RLS and cross-tenant isolation (the cross-tenant suite covers `app.adjustment_note`);
- the rendered particulars.

They do not prove:

- the 75.01 boundary;
- cash-basis contracts;
- a decrease moved by the lock-date policy (entry date differs from document date);
- refusal of a future issue date (none exists, M2);
- refusal or flagging of a note without a supplier ABN (M3).

## 4. Findings

| # | Item | Verdict | Severity | Source | Reasoning | Proposed action |
|---|---|---|---|---|---|---|
| M1 | Hold-before-claim: the decrease reduces the prepared BAS even when a note is not held | Interim hedge; the obligation is not met | **MAJOR** | ATO adjustment-notes page (extract); ES F2022L01272 (extract); ATO esli2026-034 (extract); s 29-20(3) unread | The extracts say a decrease over $75 "cannot be attributed … until an adjustment note is held". They do not limit this to recipients. `prepareBas` totals still include the flagged decreases, and the ADR leaves lodgement "the preparer's call". The flag is visible, but the BAS figures are misstated if the user lodges with an open flag. | Resolve T-0407 before production. Meanwhile, return the total GST and net of `missingAdjustmentNotes` (the amount to add back to 1A/G1, or to defer) beside the prepared figures, and show the flag as a lodgement warning. If T-0407 confirms the supplier is bound, add a researched successor golden or presentation rule: claim the decrease in the first BAS lodged after the note is held. Never edit the Approved GP-044/045/057 goldens. |
| M2 | A note counts as held whatever its issue date; future dates are accepted | Gap | **MAJOR** | Same as M1 (the note must be held when the return is given) | `issueAdjustmentNote` checks only `issue_date >= source_date`, and the flag only checks that a row exists. A note dated 2027-06-30 can be issued today and clears the November flag. A note issued after lodgement also clears the history of that period. | Refuse `issueDate` later than the current date in the company's timezone (new INVALID_ADJUSTMENT_NOTE case, with a test). In BAS preparation, count a note as held for the period only if `issue_date <=` the preparation (as-at) date, and expose `asAt`. Record the lodgement date when BAS lodgement exists. |
| M3 | A note can be issued and count as held without the supplier's ABN | Gap | **MAJOR** | Determination 2022 s 4(1)(b) (extract): supplier identity *including ABN* | `app.company.abn` is nullable. The template then prints no ABN, yet the row clears the flag. A note without an ABN does not satisfy s 4(1)(b), although the Commissioner may still treat it as valid. | Refuse issue with a new code (for example SUPPLIER_ABN_REQUIRED) when the company has no ABN, or list such notes in a separate "invalid note" flag. Add a test. |
| C1 | Note contents | CONFIRMED (on extracts) | — | Determination 2022 s 4(1)(a)–(f) (extract); RQ-0243 S3/S4 | The template is a superset of the required particulars. The recipient's legal name is always present (NOT NULL), and its ABN is printed when held. | None. Re-check against the primary text under T-0407. |
| C2 | Threshold measured on the GST; strictly greater than $75.00 | CONFIRMED | — | ATO page (extract: "GST of $75 or less"; $660 discount gives a $60 adjustment); ES F2022L01272 (extract) | Matches s 29-80 "or less" on the amount of the adjustment, which is the GST. | Add a 75.01 test (m2). |
| C3 | Gapless shared credit-note series, idempotent, no number burned on refusal | CONFIRMED | — | Code; tests SS-PLAT-373/374; comparable systems (Xero guidance extract: the credit note doubles as the adjustment note) | One sales-credit series matches comparable systems and the CREDIT_NOTE billing format. The law requires no number. | None. |
| C4 | Immutable row, RLS ENABLE + FORCE, `lf_app` may only SELECT and INSERT, nothing posts | CONFIRMED | — | Migration 0104; rls.db.test.ts (1081 passed) | Consistent with posted-is-immutable and tenant isolation. | None. |
| C5 | Period selection by entry date (lock-date moves followed) | CONFIRMED by reading the code | — | single-supply-bas.ts | The flag follows the period where the decrease is actually reported, consistent with the `variations`, `finalInvoices` and `cancellations` lists. | Add a test with a moved entry (m2). |
| m1 | Supplier and customer identities are read at render time, so a reprint can differ from the note as issued | Wording and presentation | MINOR | DL-1498 (deferral recorded) | An issued tax document should reproduce as issued. This does not change BAS figures. | When T-0406 adds the stored PDF, snapshot the supplier and customer names and ABNs on issue, or store the rendition at issue. |
| m2 | Missing tests | Test gap | MINOR | — | No tests for: 75.01; cash-basis contracts; an entry moved by the lock date; a future issue date; a missing supplier ABN. | Add these to `adjustment-notes.db.test.ts`. |
| m3 | Number uniqueness between `app.credit_note` and `app.adjustment_note` rests on the counter alone | Design note | MINOR | Migration 0104 | No constraint spans both tables. A manual or seeded number could collide. | Accept, or add a cross-check test that the two number sets never intersect per company. |
| m4 | No void, supersede or reissue path for a note | Out of scope today | MINOR | Code search: no reversal path for these sources | Safe while the posted decreases cannot be reversed. Once a correction path exists (for example T-0351), a note will need a superseding note or an increasing-adjustment note. | Record on T-0351 / T-0206: any reversal of a decrease that has a note must issue a counter-note, never edit or delete. |
| m5 | RQ-0243 says the ≤ $75 exemption is "recipient only" | Wording | MINOR | ES F2022L01272 (extract: "requirements to hold or issue … does not apply … $75 or less") | The exemption appears to cover issuing as well. This does not change the result, because notes remain optional and issuable within $75. | Correct the wording in the T-0407 successor research. |
| m6 | "Adjusts" text cites the GST attribution on a receipt, not a tax-invoice number | Presentation | MINOR | Determination (extract: information may come from other documents given to the recipient) | Acceptable while no tax invoice exists. When one has been issued (T-0206), cite its number. | T-0206. |
| m7 | `missingAdjustmentNotes` is current state, not as at lodgement | Presentation | MINOR | — | After a late note, the period's history no longer shows that it was lodged without one. | Covered by the M2 as-at change. |

## 5. Proposed superseding journals

None. T-0293 posts nothing and changes no golden. Any change in attribution that comes from M1
must go through a researched successor golden. It must never edit GP-044a/c/d, GP-045c or GP-057b.

## 6. Sources, access limits and follow-ups

### Sources (retrieved 2026-12-13; all from search extracts, none read in full)

- ATO, *Adjustment notes*: https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/making-adjustments-on-your-activity-statements/adjustment-notes. Direct fetch returned 403; extract only.
- A New Tax System (Goods and Services Tax) Adjustment Note Information Requirements Determination
  2022, F2022L01272, text and explanatory statement:
  - https://legislation.gov.au/F2022L01272/asmade/2022-09-29/text/original/pdf
  - https://legislation.gov.au/F2022L01272/asmade/2022-09-29/es/original/pdf

  Fetch failed (ENOTFOUND); extract only. The extracts cover s 4(1)(a), (b), (c), (d), (e) and (f)
  and the "$75 or less" statement.
- ATO explanatory statement esli2026-034: https://www.ato.gov.au/law/view/pdf/esg/esli2026-034.pdf.
  Extract only: an entity cannot attribute a decreasing adjustment unless it holds a note. The
  extract also mentions an older $50 figure in s 29-80(2), which should be checked.
- GST Act 1999 (C2004A00446): https://legislation.gov.au/C2004A00446/2023-07-01/2023-07-01/text/original/epub/OEBPS/document_1/document_1.html.
  Fetch failed; **not read**.
- Xero, *What is a credit note (Australia)*: https://www.xero.com/au/guides/what-is-a-credit-note-australia/.
  Fetch failed; extract only. The credit note should qualify as an adjustment note before a
  decreasing adjustment is claimed.
- Repository: RQ-0243 S3–S8; `Docs/research/research_notes/AASB decisions confirmed by law/gst_decisions.md` Q4.

### MYOB

No MYOB-specific source was found in this session, so MYOB's behaviour is **unverified**.

### Follow-ups

- T-0407: read ss 29-20(3), 29-75 and 29-80 and the 2022 Determination from primary text; decide M1.
- Fix M2 and M3 with tests before production.
- T-0406: store and snapshot the issued note (m1).
- Allow ato.gov.au, legislation.gov.au, xero.com and help.myob.com.au in the session network so the
  primary text can be read.
