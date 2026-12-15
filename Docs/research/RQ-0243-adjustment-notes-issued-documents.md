---
id: RQ-0243
title: What an issued adjustment note must contain, when it is needed, and how BAS preparation should treat a decrease without one
status: answered
opened: 2026-12-13
resolved: 2026-12-13
opened_by: claude
linked_tasks: [T-0293, T-0206, T-0232, T-0218]
linked_adrs: [ADR-0140, ADR-0089, ADR-0124]
superseded_by:
---

# RQ-0243 — Adjustment notes as issued documents; the BAS-preparation flag

## Question

T-0232 accounting review findings 3 and 9 (DL-1181): a decreasing adjustment on a single-supply
contract (GP-044a/c cancellation, GP-044d contract refund, GP-045c final-invoice price reduction,
GP-057b decreasing variation) returns only the *particulars* of an adjustment note on the module
view. No numbered, dated document is issued, yet 1A is reduced.

- Q1. What must an adjustment note contain (GST Act s 29-75, GSTR 2013/2)? Is a document number
  required?
- Q2. When does the supplier need one: is the $75 threshold (s 29-80) measured on the GST, and
  does it apply to the supplier as well as to the recipient (s 29-20(3))?
- Q3. Must the supplier hold an issued note before its decreasing adjustment may be attributed,
  and what should BAS preparation do with a decrease over $75 that has no note?
- Q4. How do comparable systems issue the note: own series or the credit-note series; issued
  automatically or as a deliberate step?
- Q5. Which document date, which "send" path exists today, and what is stored?

## Why it matters

Design §3.8 row 4 (credit/adjustment notes), UC-04/UC-11. If the decrease reduces the BAS but the
customer never receives a valid note, the supplier's records do not support the adjustment and the
customer cannot reconcile its own decreasing adjustment on the acquisition side. Guessing wrong in
the other direction (blocking the posting until a note exists) would break the Approved goldens
GP-044a/c/d, GP-045c and GP-057b, which reduce GST on the document date.

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | `curl` https://www.legislation.gov.au/C2004A00446/latest/text and the AustLII s 29-75 page | 2026-12-13 | experiment | Proxy refused CONNECT (HTTP 403, "this session's network settings don't allow this host"). Primary Act text **not read**. |
| S2 | `curl` https://www.ato.gov.au/law/view/document?docid=GST/GSTR20132/NAT/ATO/00001 and the ATO "adjustment notes" page | 2026-12-13 | experiment | HTTP 403. GSTR 2013/2 and the ATO page **not read** in this session. |
| S3 | `Docs/research/research_notes/AASB decisions confirmed by law/gst_decisions.md` §Q4 (ATO "How to make adjustments" and "Adjustment notes" extracts, GSTR 2000/1, Zoho, Xero community) | 2026-12-13 (file) | secondary (ATO extract via an earlier search round) | "you need a valid adjustment note before you can make a decreasing adjustment … unless the adjustment is for GST of $75 or less"; if not held at lodgement, report in the first BAS lodged after receiving it; "the ≤ $75 GST no-note exemption applies only to the recipient's claim — the supplier should still always issue a note"; Xero, QBO and Zoho issue credit notes as negative sales dated on the note. |
| S4 | `Docs/research/RQ-0178-single-supply-final-invoice.md` Q4, Q6 | 2026-12-13 (file) | secondary (T-0232/T-0216 review extracts) | Particulars from the ATO adjustment-note guidance as cited by the review: a statement that it is an adjustment note; supplier identity and ABN; date of issue; a brief explanation of the reason; the amount of the adjustment and the GST in it; the earlier document it adjusts. Primary text unread (proxy 403). |
| S5 | `Docs/research/RQ-0184-single-supply-cancellation-refund-build.md` Q5, Q8 | 2026-12-13 (file) | secondary | 44a/c/d carry the same particulars; "s 29-20(3) needs a note above $75"; no number series was introduced then because the extract lists no number; "a numbered printable adjustment note is a presentation feature" left for later (this card). |
| S6 | Code: `packages/modules/ar/src/single-supply-{cancel,final,variation,bas}.ts`, `credit-notes.ts`, `packages/modules/documents/src/billing-formats.ts`, `packages/modules/email/src/invoice-email.ts`, migrations 0037, 0078, 0082, 0103 | 2026-12-13 | source code | Four sources build particulars (`FinalInvoiceAdjustmentNote`): cancellation (entry ≠ null), contract refund (always), final invoice (accruals, attributed, price decrease), variation (entry ≠ null, change < 0). Credit notes number from `ar_credit_note_document` at approval (`nextNumber`, gapless row lock) and publish `ar.credit_note.posted`; the CREDIT_NOTE billing format names that series, layout `credit-note-v1` and email template `credit_note`, but **no** credit-note email handler or rendition exists yet; `app.email_delivery.purpose` has a fixed CHECK (invoice, statement, reminder, remittance). |
| S7 | Prior knowledge, labelled: GST Act s 29-75(1) (a document issued by the supplier or recipient containing enough information to ascertain the matters the regulations/Commissioner specify), s 29-75(1A)/(2) (the supplier must give a note within 28 days of a request), s 29-80 ($75 threshold on the *adjustment*, i.e. the GST), GSTR 2013/2 (the Commissioner's ruling on adjustment notes; recipient identity or ABN for larger adjustments) | — | prior knowledge [unverified] | Consistent with S3/S4. Not relied on beyond what S3–S5 already support. |
| S8 | Public help behaviour (as recorded in S3): Xero, QuickBooks Online AU, MYOB, Zoho Books AU | 2026-12-13 (via S3) | secondary | All issue credit notes as numbered documents from the sales-document numbering, created deliberately by the user (draft → approve), dated on the note date; none issues a second, separate "adjustment note" series. |

## Findings

1. **Content (Q1).** From S3/S4 (ATO guidance extract), an adjustment note shows: the words
   "adjustment note" (or a statement that it is one); the supplier's identity and ABN; the date of
   issue; a brief reason; the amount of the adjustment and the GST in it (the decrease net, GST and
   gross); and enough to identify the earlier document adjusted. S7 adds the recipient's identity
   or ABN for larger adjustments (inference; harmless to always print). No source requires a
   document number, but a gapless number is how every comparable system (S8) identifies the
   document and is what T-0232 finding 3 asked for.
2. **Threshold (Q2).** The $75 is the GST in the adjustment (S3: "adjustment is for GST of $75 or
   less"), "or less" — exactly 75.00 is within it. The existing code already measures it on GST
   with `lte(75)` (S6). S3 records the exemption as a *recipient* concession; the supplier should
   still always issue a note (inference from S3, consistent with S5).
3. **Holding the note (Q3).** S3: a decreasing adjustment needs a valid note before it is claimed,
   and an adjustment whose note is not held at lodgement goes into the first BAS lodged after it
   is received; S5 reads s 29-20(3) as requiring a note above $75. The text that decides whether
   this binds the *supplier's* own decreasing adjustment (s 29-20(3) after the 2012 amendments) is
   unread (S1). The Approved goldens attribute the decrease on the document date; changing that is
   out of scope and would need a superseding golden. Inference: the safe, reversible behaviour is
   to keep the posting and **flag** in BAS preparation every decrease whose GST exceeds $75 and has
   no issued note, so the preparer issues the note before lodging or moves the claim.
4. **Comparable systems (Q4).** S8: one sales-credit numbering, a deliberate issue step, the note
   dated when issued. Our credit notes do the same (S6). Reusing `ar_credit_note_document` keeps one
   gapless series for every document that reduces a sale, which is also what the CREDIT_NOTE billing
   format ("Credit note (adjustment note)") already declares.
5. **Date, send path, storage (Q5).** The note's date of issue is the day it is issued; it cannot
   precede the source document (cancellation, refund, final invoice or variation date). The
   existing credit-note "send path" is: number at issue, then an outbox event in the same
   transaction (`ar.credit_note.posted`). No credit-note email or PDF rendition exists (S6);
   `email_delivery.purpose` cannot be widened without dropping its CHECK (forbidden by the
   forward-only rule), so email delivery of credit and adjustment notes needs its own slice. An
   issued document must not change: the particulars are copied onto an immutable row at issue.

## Conclusion / decision

- Add `app.adjustment_note` (forward-only migration): one immutable row per decreasing-adjustment
  source (`single_supply_cancellation`, `single_supply_refund`, `single_supply_final_invoice`,
  `single_supply_variation`), numbered from `ar_credit_note_document`, with the issue date, the
  source document date, contract, customer, decrease entry, reason, decrease net/GST/gross and the
  "adjusts" text; RLS ENABLE + FORCE; SELECT/INSERT for `lf_app` only.
- `issueAdjustmentNote` (ar module) is a deliberate, idempotent step (a repeat returns the same
  note, no number burnt), serialised on the contract lock, refused when the source has no posted
  decrease; it publishes `ar.adjustment_note.issued` through the document outbox. Notes may be
  issued for decreases within $75 too.
- `renderAdjustmentNoteHtml` (documents) prints every particular of Finding 1, so the same PDF
  renderer as invoices can produce it.
- `prepareSingleSupplyBas` gains `missingAdjustmentNotes`: every decrease of the period (by entry
  date, as the other lists) whose GST exceeds $75 and that has no issued note (current state, like
  `gstDrift`). Nothing is blocked or re-attributed.
- Email delivery and stored PDF of credit and adjustment notes, and reading the primary text
  (S1/S2), go to follow-up cards.
- Accounting ADR-0140 records this; accepted by the building agent under DL-0263 with this record.

## Confidence

`medium`. The content list, threshold and "note before claim" rule come from consistent ATO
guidance extracts (S3/S4), not the Act or GSTR 2013/2, which were unreachable (S1/S2). The build
hedges: it flags instead of refusing or moving the adjustment, prints a superset of particulars,
and changes no Approved golden.

## Follow-ups

- Read s 29-20(3), 29-75, 29-80 and GSTR 2013/2 from primary text when the hosts are reachable;
  confirm whether the supplier's own adjustment must wait for an issued note (T-0407).
- Email delivery and stored PDF rendition of credit notes and adjustment notes (T-0406).
- T-0206: the adjustment-note duty for variations after a tax invoice is already recorded on the
  card (line "Once a tax invoice can be issued …"); it now points at `issueAdjustmentNote`.

**Affects:** packages/modules/ar (adjustment notes, BAS preparation), packages/modules/documents,
packages/db migrations, ADR-0140, T-0206.

## Addendum A (2026-12-15): RQ-0245 (T-0407)

RQ-0245 answers the follow-up above, from the ATO's primary sources, read as search extracts.

- **The supplier is bound as well.** GSTR 2013/2 and the Commissioner's explanatory statement say
  that "a supplier or recipient" must hold the note to attribute a decrease over $75.
- **Held at lodgement.** "Held" is tested when that period's BAS is lodged. Otherwise the decrease
  goes to the first BAS lodged while the note is held.
- **Correction to Q2 / Finding 3.** The ≤ $75 exemption is not "recipient only". s 29-80(2)
  disapplies both the holding rule (s 29-20(3)) and s 29-75(2), and the 2022 ES says it covers
  both issuing and holding (review finding m5).
- **Decisions.** DL-1544 and DL-1545. ADR-0140 amendment A1.
