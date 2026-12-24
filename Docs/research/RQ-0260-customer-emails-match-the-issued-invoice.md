---
id: RQ-0260
title: Customer emails that name an issued invoice — the seller in the overdue reminder, the amount due in a held invoice email, payment links after Stripe is turned off, and "Download PDF" with an expired session
status: answered
opened: 2026-12-23
resolved: 2026-12-23
opened_by: claude
linked_tasks: [T-0489, T-0469, T-0470, T-0068, T-0497]
linked_adrs: [ADR-0046, ADR-0079, ADR-0136, ADR-0143]
superseded_by:
---

# RQ-0260 — Customer emails that name an issued invoice

## Question

T-0470 (re-review 2 M-3, DL-1700) builds the invoice email from the snapshot of the PDF it attaches,
so the email never shows another seller, ABN or customer than the tax invoice. Card T-0489 asks the
same of the other customer emails and settles two points from T-0470 security review 3:

- **Q1** The overdue reminder (`packages/modules/email/src/reminder-email.ts`, T-0068) reads the
  seller's `legal_name` live from `app.company`. Should it name the seller as on the invoice (the
  stored snapshot), or the current name with "formerly …"? What do comparable systems do?
- **Q2** (review 3 I-3) Without a payment link, a held invoice email's "Amount due" is the invoice
  total, even if part was paid while the email was held. Should it show the balance owing when it
  is sent, and how, given that the PDF shows the total?
- **Q3** (review 3 I-2) The invoice email offers a payment link when the snapshot's accepted methods
  include Stripe. Should the company's live settings also have to include Stripe?
- **Q4** (T-0469, T-0441 review I-6) Does "Download PDF" with an expired session still save the 401
  JSON as the PDF since T-0470 made a plain click fetch the file? Which ways of opening the link
  still do, and how is that fixed without changing the Fetch Metadata policy or the pdfUrl rule?

## Findings

**F1 — Xero uses live data in reminders.** Xero's reminder and email-template
placeholders fill `[Trading Name]` from the organisation settings at send time and `[Amount Due]`
with the outstanding balance including tax
([placeholder list, third-party help](https://intercom.help/collect-help-centre/en/articles/11374427-placeholders-within-reminders);
[Xero product ideas on statement placeholders](https://productideas.xero.com/forums/967115-invoices-quotes/suggestions/50421840-email-templates-statements-placeholder-for-overd)).
(Other products were not checked first-hand for this record.) Xero does not keep the name the
invoice was issued under; it assumes names rarely change. The amount due is the balance owing, not
the original total.

**F2 — The risk is payment redirection.** Scamwatch describes business email compromise as emails
that impersonate a business, often "changing as little as one letter", with invoices that "look
real and may have the business logo and ABN"; the advice is to check payment details with the
business on a number you found yourself
([Scamwatch: business email compromise](https://www.scamwatch.gov.au/types-of-scams/business-email-compromise-scams);
[ACCC: payment redirection scams](https://www.accc.gov.au/media-release/payment-redirection-scams-cost-australian-businesses-227-million-last-year)).
A reminder with a familiar invoice number and an unfamiliar sender name is the pattern these emails
rely on, and teaching customers that the sender name may differ from the invoice makes the
genuine and the fake harder to tell apart. LedgerForce already prints the phone-check line under
the remittance details (ADR-0079) and in a plain invoice email (DL-1703).

**F3 — What a reminder must agree with.** The reminder is not a tax invoice (ATO: a tax invoice
must show the seller's identity and ABN; a reminder does not need to,
[ATO tax invoices](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices)).
It refers the customer to the invoice they hold, so it must not contradict it. The invoice they
hold is the PDF version in force (`findCurrentDocumentRendition`); since migration 0118 its
`document_snapshot` records the seller's name as printed. A company without a renderer emailed a
PDF rendered at posting and kept nothing (no stored version); a PDF stored before 0118 has no
snapshot. In both cases the name printed is not known for certain.

**F4 — The amount still owed is known.** The invoice's AR open item (`app.subledger_entry`,
`control_role = 'AR_CONTROL'`, `open_amount`) is reduced by every allocation: receipts and credit
notes. It is what the payment link already uses (`ensureInvoicePaymentLink`) and what the reminder
run sends (`amountDue`). Reading it is not a ledger write. The PDF shows the invoice total, which
does not change; the email can show both without contradicting it.

**F5 — Payment links.** `ensureInvoicePaymentLink` checks the invoice's billing format live
(`payment_link = 'stripe'`), but not the company's accepted methods (`ar_settings`, migration
0067). The stored email checks only the snapshot's methods. A company that turned Stripe off after
the PDF was stored would still send a link (review 3 I-2). `null` methods mean "none saved" (the
T-0073 behaviour, where the billing format alone decides) and must keep working.

**F6 — Expired session (T-0469).** Measured with the new Playwright spec
(`tests/e2e/web/invoice-pdf-signed-out.spec.ts`, `.agent/evidence/T-0469/red-1-e2e.txt`) against the
API's own `invoicePdfSignInTarget` (DL-1607):
- a plain click and Enter: the page's fetch gets the 401 and follows the link; the navigation gets
  `303` to `/sign-in?return_to=<invoice page>` — fixed by T-0470;
- the link opened in a new tab: a navigation (`Sec-Fetch-Dest: document`), `303` to sign-in — fine;
- a **middle click, Ctrl/Cmd-click and Shift-click**: Chromium treats them as a download of the
  `<a download>` with `Sec-Fetch-Dest: empty`; the API keeps the 401 JSON for that, so the browser
  saves it (8 failures: no sign-in page);
- **Alt-click** (Chromium's "download link"): no sign-in page either.
The page can catch all of these: `click` for the modified clicks and `auxclick` for the middle
button, and run the same fetch, which turns a 401 into the sign-in round trip. Removing `download`
would also make a plain click a navigation, but then the T-0470 refusal messages (409) would show
as a JSON page, and "Save link as" would still save the JSON. Nothing changes in the API: the Fetch
Metadata policy (DL-1587) and the pdfUrl origin rule (T-0449) are untouched.

## Conclusion

1. **Reminder seller (Q1):** unlike F1, name the seller **as on the invoice the customer holds**: the snapshot
   of the PDF version in force. Not the live name, and not "formerly …" (F2: it normalises the
   mismatch that payment-redirection emails rely on). Without a snapshot (no stored PDF, or a PDF
   stored before 0118), name **no seller** and add the line "The invoice we sent shows who it is
   from. If you are not expecting this reminder, phone us on a number you already know." The rule
   is written in the email module's file comment for future statement and adjustment-note emails
   (the adjustment note's own snapshot; the statement's as-at data), tracked by T-0497. DL-1733.
2. **Amount due (Q2):** the invoice email (stored and rendered) states the **balance owing when it
   is sent**, from the AR open item. When it differs from the total, the text and HTML also say
   "Invoice total X; payments and credits received Y" (the HTML in a note below the invoice, never
   inside it). When nothing is owed, "This invoice has been paid in full; nothing is due." and no
   payment link. The PDF is unchanged. DL-1734.
3. **Payment links (Q3):** a link only when Stripe is allowed by **both** the printed document's
   methods and the company's live accepted methods (each `null` = none saved = the billing format
   decides, as before). DL-1734.
4. **Download PDF (Q4):** every click on the link — plain, Enter, middle, Ctrl/Cmd, Shift, Alt —
   runs the page's fetch; a 401 becomes the sign-in round trip in the same tab; a new tab from the
   context menu keeps the API's redirect. DL-1735.

## Residual risks

- "Save link as…" from the context menu still saves whatever the API answers (the 401 JSON when
  signed out). Rare, deliberate, and outside the page's control; accepted.
- A rendered-at-posting invoice (no stored PDF) gets reminders without a seller name. This affects
  companies without a renderer only and errs on the safe side.
- The balance owing is read when the email is sent; a payment allocated a minute later is not
  reflected. Xero behaves the same way (F1).

## Addendum — 2026-12-24 (T-0489 security reviews 1 and re-review 1; DL-1756, DL-1770, DL-1771)

This addendum changes F3, conclusions 1 and 2, and the residual risks above. Those sections are kept
as first written.

- **Seller (conclusion 1, as changed by DL-1770):**
  - When LedgerForce never stored a PDF of the invoice and never emailed it, the customer holds
    nothing from LedgerForce to contradict. The reminder names the seller from the company's current
    settings and does not say "the invoice we sent".
  - It names **no seller** only when the printed seller is unknown: a PDF stored before 0118, or an
    invoice email recorded with no stored PDF. That second case covers F3's "company without a
    renderer", which emails a PDF rendered at posting and records the email.
  - The nameless wording is now the reviewer's: "We have left our name out because we cannot confirm
    how it appears on your copy. Check that you have an invoice with this number and who it is from.
    This email contains no bank details or payment link. If anything looks wrong, phone the business
    on a number you already have, not one from an email."
- **Amount (conclusion 2, as changed by DL-1756 and DL-1770):**
  - When nothing is owed, the text and the HTML say "Nothing is owed on this invoice, so there is
    nothing to pay." and offer no way to pay. Neither part says "paid", because a credit note may have
    cleared the invoice.
  - The reminder reads what is owed when it is sent, under the invoice-email and open-item locks, and
    is not sent when nothing is owed.
  - Amounts in a currency other than AUD carry the currency code.
- **Ways to pay (DL-1770, DL-1771):**
  - The email shows only the payment methods that are printed and still accepted.
  - It shows bank details only when the attached PDF printed them.
  - When nothing else is shown it says "Contact us on a number you already know to arrange payment."
- **Residual risks, replaced:** the risk "a rendered-at-posting invoice gets reminders without a
  seller name" still stands, for the reason above. In addition, an invoice that LedgerForce never
  sent but the business sent another way under an older name gets the current name; LedgerForce
  cannot know about that copy.
