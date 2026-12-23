---
id: RQ-0256
title: A stored invoice PDF that prints a remittance account replaced after it was stored — re-render, block or reissue, and what an issued tax invoice must keep
status: answered
opened: 2026-12-23
resolved: 2026-12-23
opened_by: claude
linked_tasks: [T-0470, T-0461, T-0485]
linked_adrs: [ADR-0136, ADR-0143, ADR-0079]
superseded_by:
---

# RQ-0256 — Remittance account on a stored invoice PDF

## Question

T-0119 stores the PDF of every posted invoice once (`app.document_rendition`, migration 0103: one
row per document, immutable). T-0461 (DL-1650) refuses to *store* a render whose remittance account
changed while it was rendering. The PDF then leaves the system through three exits:

1. the invoice email (`storedInvoiceEmailHandler`, on `documents.invoice_pdf.stored`, retried over
   hours), which attaches the stored bytes;
2. the API download `GET /ar/invoices/:id/pdf` (ADR-0143);
3. the Salesforce `LF_PDF_Link__c`, a non-secret deep link to exit 2.

If account A is replaced by B after the PDF is stored (say because A is compromised), every exit
still hands out a PDF that tells the customer to pay into A (T-0461 security review L-3, reproduced).

- **Q1** What must an issued Australian tax invoice keep unchanged, and is the remittance account
  part of it?
- **Q2** What do comparable invoicing systems do when bank details change after an invoice was
  issued: re-render from current settings, keep the stored file, or reissue?
- **Q3** What does payment-redirection guidance say about invoices showing changed bank details?
- **Q4** Where is the printed account id recorded, given 0103's rule that the row's metadata never
  carries the remittance account (ADR-0079 control 4)?
- **Q5** How is a corrected PDF stored when renditions are unique per invoice and immutable?
- **Q6** What does each exit do with a PDF whose account is no longer in force, and with a legacy
  rendition whose printed account is unknown?
- **Q7** Do invoices already emailed with the old account need a notice?

## Sources consulted

Network note: ato.gov.au returned 403 to the fetch tool and docs.stripe.com is outside this
session's network allowlist; facts from those come from search-result extracts of the pages named,
and are cross-checked against each other where possible.

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| S1 | ATO, *What your invoice needs to include* / *When to provide a tax invoice* (ato.gov.au, GST › Tax invoices) | 2026-12-23 | regulator | A tax invoice for a taxable sale under $1,000 must let the reader clearly determine: that it is intended as a tax invoice, the seller's identity, the seller's ABN, the date of issue, a brief description of the items, the GST amount (or a "total price includes GST" statement) and the extent each sale is taxable; $1,000 or more also the buyer's identity or ABN. Payment or bank details are not among them. A copy must be given within 28 days of a request. |
| S2 | Xero product-ideas forum, *Invoice Templates – Automatically update bank account details* (productideas.xero.com, suggestions 49457393, 47222051) | 2026-12-23 | vendor community | Xero renders invoice PDFs from the current branding theme each time; bank details live in the theme. After a bank-detail change the customer still holds the PDF first sent; the invoice viewed or sent again shows the new details. Fix in practice: update the themes and re-send. |
| S3 | Odoo forum, *delete pdf invoice* (odoo.com/forum 270959, 271031) and *print an invoice after reset it to draft* (103389) | 2026-12-23 | vendor community | Odoo stores the first printed invoice PDF as an attachment and serves it again instead of re-rendering; users delete the attachment to force a new PDF. Answers warn this may conflict with record keeping. |
| S4 | Stripe docs, *Update an invoice* (API) and *Invoice revisions* (docs.stripe.com/invoicing/invoice-revisions), via search extracts | 2026-12-23 | vendor docs | After finalization most invoice fields (footer included) cannot change; a finalized open invoice is changed by creating a revision from it, and the original is kept with a link to its latest revision. |
| S5 | QuickBooks community (UK), *My bank details are not showing up on my invoices once they have…* | 2026-12-23 | vendor community | QuickBooks Online also renders the invoice PDF from current company settings at send/print time; changed details appear on the next send. |
| S6 | ACSC, *Protecting against business email compromise* (cyber.gov.au, 2021; email-hardening section) | 2026-12-23 | government security guidance | Treat a change of bank account details as a red flag; verify payment requests through an independently sourced channel before acting. |
| S7 | Bank guidance on payment-redirection scams (NAB, CommBank 2026-10, ANZ, Westpac) | 2026-12-23 | industry guidance | Invoices with payment details different from earlier invoices are the classic redirection signal; customers are told to confirm on a trusted number. Two different accounts in circulation for one invoice is exactly what they are trained to distrust. |
| S8 | This repository: migration 0103, 0106; `invoice-rendition.ts`, `invoice-email.ts`, `invoices.controller.ts`, `invoice-pdf-job.ts`; `.agent/evidence/T-0461/security-review-1.md` L-3; ADR-0079 (controls 4 and "Where decryption happens"), ADR-0136, ADR-0143; `tenant.interceptor.ts` (read-method transactions commit unless the handler throws) | 2026-12-23 | code | See findings. |

## Findings

**F1 (Q1). The remittance account is not tax-invoice content.** The ATO elements (S1) are the
seller, ABN, date, description, GST and taxable extent (and the buyer at $1,000 or more). A PDF of
the same posted invoice that differs only in the "Pay by bank transfer" block is the same tax invoice:
same number, date, lines, GST and totals. Reissuing it is giving a copy with corrected payment
instructions, not a second tax invoice for the supply. The invoice itself (ledger, number, lines) is
never touched: it is posted and immutable (AGENTS.md §4).

**F2 (Q2). Two families.** Xero and QuickBooks (S2, S5) re-render from current settings on every
send or view: new details show at once, but there is no record of what the customer was actually
sent. Odoo (S3) keeps the first PDF and serves it for ever unless someone deletes it — the failure
in L-3 — and deleting a sent legal document is what our directive 6 forbids. Stripe (S4) locks the
finalized document and changes it only by a revision that keeps the original and links forward.
LedgerForce's stored rendition is the "document of record" (DL-1574), so the Stripe shape fits:
keep every version, serve the latest, never re-render on the fly at an exit.

**F3 (Q3). Never let two accounts circulate for one open invoice** (S6, S7). A PDF naming A next to
an email body naming B is the pattern customers are told to distrust, and if A is compromised the PDF
is an instruction to pay the attacker. So an exit must not hand out a PDF whose account is no longer
in force — not even "with a warning", because the PDF travels on without the warning (Salesforce
users forward it).

**F4 (Q4). The account id is not the remittance account.** ADR-0079 control 4 and "Where decryption
happens" forbid the *clear* account number in outbox, logs and stored documents' metadata; 0103's
sentence restates that. The bank-account row id is an opaque uuid that the outbox already carries
elsewhere and that `app.ar_settings.remittance_bank_account_id` stores; it reveals no number or BSB.
Recording it (plus an explicit "none printed" marker) is compatible, and the 0103 comment gets a
clarifying note in the new migration rather than an edit.

**F5 (Q5). Supersede in a new table.** `document_rendition` has `UNIQUE (tenant_id, company_id,
document_type, document_id)` and an immutable trigger; relaxing the unique key needs DROP CONSTRAINT
(forbidden, forward-only). A new append-only table `app.document_rendition_reissue` holds later
versions (2, 3, …) with `UNIQUE (…, version)`, a foreign key to the original's unique key (so a
reissue exists only for a stored document of the same tenant and company), the version it
supersedes, the reason, and the same PDF/sha256 checks as 0103 and 0106. The original row stays
byte for byte; the current PDF is the highest version.

**F6 (Q6). One rule for all exits, and the reissue is done by the render job.**
- *In force*: the version's printed account is still the designated, active remittance account of
  the company; or it explicitly printed none (a PDF without bank details cannot redirect a payment,
  so it is sent as today, AC-3).
- *Unknown* (an original stored before the marker existed, or any row without one): treated as
  not in force. NULL never means "none printed": the marker is a separate column whose NULL means
  unknown. A legacy PDF cannot be re-read to recover its account (the number is printed, not the id).
- *Not in force or unknown*: the exit does not hand the PDF out and asks the render job for a fresh
  version (`documents.invoice_pdf.requested`). The PDF job, finding the current version not in
  force, renders again and stores the next version (same RLS, same T-0461 store re-check), then
  publishes `documents.invoice_pdf.stored`, which drives the email again. Rendering at the exit was
  rejected: the email handler and the API have no Chromium (ADR-0136: only the worker's render queue
  renders), and an on-the-fly PDF would not be a record.
- *Email*: no email leaves; it publishes the request and ends; the email that follows the reissue is
  the one that goes (same dedupe key `invoice:<id>`, so once). Without an outbox wired it fails
  retryably instead. The in-force check locks the company's `ar_settings` row `FOR SHARE` until the
  email transaction commits, so an approval cannot change the designation between the check and the
  send (closing the store-to-email window of L-3 instead of only documenting it).
- *API download (and so the Salesforce link)*: 409 `pdf_outdated` with a plain message, no PDF
  bytes, and the same request published in the request's transaction (read methods commit when the
  handler returns normally, S8), only for a signed-in user with `ar.read` passing the fetch-metadata
  check (ADR-0143). Repeated clicks enqueue repeated requests; the render queue runs one per tenant
  at a time and a request that finds the current version in force stores nothing, so this is bounded.
  Serving the stale PDF "with a warning to staff only" was rejected (F3).

**F7 (Q7). Notices for invoices already sent are out of scope here.** None of S2–S5 notify
customers automatically when bank details change; Xero and QuickBooks users re-send by hand. The
reissue gives staff a correct PDF to send. A deliberate "tell customers of open invoices that the
account changed" feature is a product decision with its own wording and fraud implications (S6: a
system email announcing new bank details looks like the scam) — card T-0485 records it.

## Conclusion

1. Record on every stored PDF what remittance account it prints: `remittance_printed`
   (`'account'`, `'none'`, NULL = unknown) and the bank-account id, never the number or BSB
   (additive migration 0118, columns on `document_rendition`, a new reissue table).
2. A changed account never loses the original PDF: later versions go into
   `app.document_rendition_reissue`; the current PDF is the latest version.
3. All three exits apply one rule: hand out only a version whose printed account is in force or
   which printed none; otherwise, and for unknown legacy rows, hand out nothing and request a
   reissue from the render job. Email: held (no send) until the reissue's stored event; API and
   Salesforce link: 409 `pdf_outdated`.
4. The email's check holds `ar_settings` `FOR SHARE` until it commits.
5. ADR-0136 gets an appended amendment (security; needs the independent security review); ADR-0143
   gets a short amendment for the 409 and the request on GET. ADR-0079 is unchanged (F4).
6. Notices to customers: out of scope, T-0485.

## Residual risks and follow-ups

- A customer who already received the PDF naming A still holds it (F7, T-0485).
- With no renderer configured, a held email waits for a reissue that cannot happen; the same is
  true today of a first render, so no invoice email goes without a correct PDF (DL-1514).
- An approval committing after the API's check but before the response is streamed can still
  serve a PDF naming the just-replaced account to a signed-in staff user; the API takes the same
  `FOR SHARE` lock, so this needs the approval to commit after the request transaction, i.e. after
  the bytes were read for that one response.
