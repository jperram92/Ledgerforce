---
id: RQ-0258
title: Earlier invoice PDF versions and legacy PDFs that need review — who may see them, what a person confirms before an invoice is issued again, and reminders while the invoice email is held
status: answered
opened: 2026-12-23
resolved: 2026-12-23
opened_by: claude
linked_tasks: [T-0487, T-0470, T-0068, T-0491]
linked_adrs: [ADR-0136, ADR-0143, ADR-0023, ADR-0025, ADR-0027]
superseded_by:
---

# RQ-0258 — Earlier invoice PDF versions and legacy PDFs that need review

## Question

T-0470 (ADR-0136 amendment 6, ADR-0143 amendment 3) keeps every stored PDF version of an invoice:
`app.document_rendition` (version 1) and `app.document_rendition_reissue` (versions 2+). A version
whose remittance account is no longer in force is never handed out, and a PDF stored before
migration 0118 that the records cannot prove printed no account (`remittance_unknown`, no snapshot)
is never reissued automatically: the PDF job and the invoice email fail with `REISSUE_NEEDS_REVIEW`
(DL-1694) and the API answers `pdf_needs_review`. Card T-0487 asks:

- **Q1** Who may see earlier versions, given that they may print a replaced (possibly compromised)
  bank account?
- **Q2** For a legacy PDF that needs review: what does the person confirm before the invoice is
  issued again, how is that recorded (and against the Sync issue), and what happens when today's
  seller or buyer details no longer match the invoice as issued?
- **Q3** Should the version list show the printed account and the reason?
- **Q4** How is an earlier version downloaded so that it is never mistaken for the invoice in force,
  and never emailed?
- **Q5** How is the held invoice email sent once after the person's action?
- **Q6** (decide before release, DL-1703) May an overdue reminder be sent for an invoice whose
  invoice email is held?

## Sources consulted

1. ATO, *Tax invoices* — what a tax invoice must show (seller identity and ABN, date, description,
   GST, price; buyer identity or ABN for sales of $1,000 or more) —
   https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices
2. ATO, *Adjustment notes* — a change to a taxable sale's price is documented by an adjustment note,
   not by altering the tax invoice —
   https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/in-detail/managing-gst-in-your-business/reporting-paying-and-activity-statements/making-adjustments-on-your-activity-statements/adjustment-notes
3. ATO, *Treating a document as a tax invoice or adjustment note* — the ATO asks for "documents
   provided by the seller (including alternatives or replacements)": a replacement must be
   identifiable as such —
   https://www.ato.gov.au/general/ato-advice-and-guidance/in-detail/private-rulings/supporting-documents/gst/treating-a-document-as-a-tax-invoice-or-adjustment-note
4. ATO Community answer (a second "Tax invoice" document is not an adjustment note unless it says it
   is one and shows the effect) — https://community.ato.gov.au/s/question/a0JRF000004470b/p00404207
5. Xero: reminders go only for invoices marked as sent — Poolwerx setup guide
   (https://poolwerx.freshdesk.com/support/solutions/articles/13000105830-after-go-live-setup-invoice-overdue-reminder-in-xero),
   ServiceM8 developer forum (https://developer.servicem8.com/discuss/5d159acfd5a77f003570e29f), Xero
   ideas forum (https://productideas.xero.com/forums/967115-invoices-quotes/suggestions/51499349-invoices-with-deposit-mark-as-sent-to-allow-remi).
   Not Xero's own documentation; the behaviour is consistent across the three.
6. Xero *History and notes* on an invoice, QuickBooks Online *Audit log*, Odoo (`account.move`
   keeps the first printed PDF as its main attachment; changing an issued invoice means resetting
   it to draft, which Odoo records in the chatter) — product behaviour as documented in their help
   centres (central.xero.com, quickbooks.intuit.com/learn-support, odoo.com/documentation
   *Invoicing → Customer invoices*). Used for comparison only.
7. NIST SP 800-63B rev. 4, §2.2 / §7 — reauthentication before sensitive actions —
   https://pages.nist.gov/800-63-4/sp800-63b.html
8. OWASP ASVS 4.0.3 V4.1 (least privilege, deny by default) and V4.3.1 (step-up for administrative
   or sensitive functions) — https://owasp.org/www-project-application-security-verification-standard/
9. Scamwatch / ACSC, business email compromise and payment-redirection guidance (already in RQ-0256
   §Sources 6–8): staff and customers are tricked into paying into an account that looks legitimate.
10. In the repository: RQ-0256 (F6, F8), DL-1694, DL-1700..DL-1703, ADR-0023 (permissions as code),
    ADR-0025 (step-up), ADR-0027 (API token scopes), ADR-0079 (remittance account printing), the
    Sync issue state machine (migration 0030), `packages/modules/ar/src/reminders.ts` (T-0068).

## Findings

**F1 — An earlier version is a record, but a dangerous one to hand around (Q1).** Records law keeps
what was issued (RQ-0256 F1; the Tax Administration Act's five-year record keeping), so earlier
versions stay stored and must be retrievable for audit and disputes ("what did the customer get?").
But an earlier version may print a replaced account — the very case T-0470 exists for: account A
compromised, replaced by B. Sources 8 and 9: the risk is a person (an AR clerk answering "can you
resend the invoice?") forwarding the old file. Least privilege (source 8) says: the *fact* that
versions exist, when and why, is ordinary AR information (`ar.read`); the *file* of a replaced
version goes only to roles that check and approve, not to the roles that send invoices. Comparable
systems keep the history visible to all invoice users (Xero, QuickBooks: source 6) but none of them
keep replaced PDFs that print bank details at all — they re-render from current settings, which
RQ-0256 rejected for tax-invoice reasons. So no product precedent constrains us; least privilege
decides.

**F2 — No existing permission fits.** `ar.read` (AR clerk, Accountant, Approver, Finance Admin,
Owner, Auditor) is too wide; `audit_log.read` is about the audit trail, and overloading it would
make the role catalogue lie (ADR-0023: permissions are named for what they allow). A new read
permission `ar.invoice.pdf_history.read` is the clean answer: Owner (all), Finance Admin, Approver
(who approves invoices and resolves reviews), Auditor (every read permission, design §6.4). Not the
AR clerk or the Accountant. It is never an API token scope (ADR-0027): the Salesforce integration's
token has no business fetching replaced bank details, and a bearer credential cannot be stepped up.

**F3 — What a person must confirm before a legacy invoice is issued again (Q2).** A legacy PDF has
no snapshot: nothing records what it printed, so the only possible new render is a *fresh render
from today's data* under the old invoice number. Source 1 lists what a tax invoice says: seller
identity and ABN, buyer identity (and ABN over $1,000), date, items, GST and price. Sources 2–4: a
document issued under the same number that says something different is not a correction — a
changed sale is documented by an adjustment note, and a replacement must be identifiable. So the
fresh render is acceptable only when what it prints *is* the invoice as issued: same seller name and
ABN, same buyer, same date, items and amounts; only the remittance block (which the reissue exists
to fix) may differ. The system cannot check this itself (no snapshot), so a person compares the old
PDF with today's details side by side and confirms each group (seller, buyer, lines and amounts).
Two further protections follow from the comparison being with *today's* data:
- the details the person saw are fixed by a digest (SHA-256 of today's snapshot, the same
  bank-detail-free JSON every PDF since 0118 stores). The confirmation carries it; if the details
  change between the page and the click, the action is refused. The PDF job recomputes it before it
  renders; if the details changed after the confirmation, it refuses (`REVIEW_OUTDATED`) and a new
  review is needed. The PDF can never print details the person did not see.
- the action is a sensitive one (it decides what bank account a customer is told to pay):
  step-up (source 7; ADR-0025) and a reason, audited, by a person (never a token).

**F4 — When the details do not match (Q2).** Printing today's details under the old number would
make a second, different tax invoice (sources 2–4; DL-1700's reasoning). The safe way forward is the
standard correction: credit the invoice in full (an adjustment note, `ar.credit_note.create`, which
LedgerForce already has) and raise a new invoice with today's details; the customer pays the new one.
The person records "does not match" with a reason: the legacy PDF stays blocked (it may print a
replaced account), the held email is not sent, its Sync issue is closed with a note that names the
review, and the page shows the credit-note link. A later review is still possible (for example after
a mistaken entry was corrected); reviews are append-only and the latest decides.

**F5 — How the decision is recorded (Q2).** An append-only `app.document_rendition_review` row per
decision: the legacy version reviewed, outcome (`reissue` or `mismatch`), the three confirmations,
the reason, the digest, the reviewer and time. The database refuses a `remittance_unknown` reissue
row unless the latest review of the version it supersedes is `reissue` (a trigger), so no code path —
the PDF job included — can issue a legacy invoice again without a person's decision. Sync issues:
the open Sync issues of the invoice's PDF requests and of its held invoice email that failed with
`REISSUE_NEEDS_REVIEW` are set to `ignored` with the note "Resolved by PDF review <id> (<outcome>)"
and the reviewer as `status_changed_by` (migration 0030 allows open → ignored with an actor; there is
no open → resolved transition, and `resolved` means "a retry succeeded"). Their ids are kept in the
review row. The audit log records the action (interceptor) with the outcome and reason.

**F6 — Version list contents (Q3).** Show: version, stored date, size, why it was replaced or why it
was issued (`remittance_changed`: the bank account changed; `remittance_unknown`: issued again after
a review), and whether it is the version in force, replaced, or needs review. Show what was printed
as a *status* — "bank details: none / an account no longer in force / the account in force / not
recorded" — never the account id or number: the id means nothing to a person, and the masked number
is already on the bank-account settings for those allowed to see it. This answers "what was the
customer sent?" without spreading account numbers.

**F7 — Marking an earlier version (Q4).** The PDF bytes are the record as issued and must not
change (sha256 stored). Stamping the file would need a PDF library (a new runtime dependency and an
ADR) or a re-render, which would print the replaced account from live data — rejected. So the mark
travels with the download: the file name says `<number>-version-<n>-REPLACED-do-not-send.pdf`
(RFC 6266/8187 as ADR-0143), the response carries `X-LedgerForce-Version-Status: replaced`, and the
page labels the row "Replaced — do not send to the customer". Earlier versions are served only by
the version route; no email path ever reads a version other than the current one
(`checkInvoiceRendition` reads the highest version), so an earlier version is never emailed. A
visible stamp inside the file is carded (T-0491).

**F8 — Sending the held email once (Q5).** The email failed permanently with `REISSUE_NEEDS_REVIEW`
on a `documents.invoice_pdf.stored` event of the legacy PDF. After a `reissue` review the action
queues one PDF request: purpose `invoice_email` when the invoice email is *held* (no delivery under
`invoice:<id>` and a recorded `REISSUE_NEEDS_REVIEW` failure of `email.invoice_posted` for the
invoice), else `reissue_only` (DL-1695: opening a PDF never emails). The PDF job renders from today's
data (after the digest check) and announces the stored version with that purpose; the stored email
handler then sends it with the new PDF and a body built from its snapshot (DL-1700). `sendOnce` under
`invoice:<id>` keeps it to one email even if the old event is retried later. An invoice whose email
was never held (it was sent before, or never meant to go) is not emailed by the review.

**F9 — Reminders while the invoice email is held (Q6).** UC-04's reminder says "invoice X is
overdue"; a customer who never received invoice X is chased for an invoice it never saw, and — if
the reminder's own details differ — may be confused into paying the wrong account or ignoring a
genuine invoice later (source 9). Xero only reminds for invoices marked as sent (source 5). But
LedgerForce cannot require "sent" for every invoice: companies may issue invoices from Salesforce
or by hand, and the email is optional. Decision: **no reminder while the invoice email is held** —
held meaning no delivery under `invoice:<id>` and either a recorded `REISSUE_NEEDS_REVIEW` failure of
the invoice email, or a PDF request with purpose `invoice_email` still waiting for the PDF job. The
reminder run skips the invoice (no `ar_reminder` row), so the step goes on the first run after the
email is sent or the hold is resolved; nothing is lost. Invoices that were never emailed for other
reasons keep today's behaviour.

## Conclusion

1. **Visibility:** the version list (version, date, size, reason, status, what was printed as a
   status) needs `ar.read`. Downloading an earlier version, or the legacy PDF that needs review,
   needs the new read permission **`ar.invoice.pdf_history.read`** (Owner, Finance Admin, Approver,
   Auditor), never an API token scope.
2. **Review:** a new write permission **`ar.invoice.pdf_review`** (Owner, Finance Admin, Approver),
   with step-up (fail closed through `STEP_UP_PERMISSIONS`), never a token scope, an
   Idempotency-Key and a reason (10–500 characters). The person sees today's seller, buyer, dates,
   lines and totals and which bank account the new PDF would print (masked), next to the old PDF,
   and either confirms all three groups match (`reissue`) or records `mismatch`. The confirmation
   carries the digest of what was shown; a change refuses it (409), and the PDF job refuses to render
   if the details change afterwards (`REVIEW_OUTDATED`).
3. **Mismatch:** nothing is printed under the old number; the PDF stays blocked, the held email is
   not sent, and the page offers "Issue a credit note" and raise a new invoice.
4. **Record:** append-only `app.document_rendition_review` (migration 0119 (reserved 0120; renumbered at merge)), RLS ENABLE + FORCE,
   insert-only for `lf_app`; a trigger refuses a `remittance_unknown` reissue without a latest
   `reissue` review; Sync issues closed as `ignored` with a note naming the review.
5. **Earlier versions:** marked as replaced in the file name, a response header and the page; served
   only by the version route; never emailed.
6. **Held email:** sent once after a `reissue` review through the normal PDF-stored path.
7. **Reminders:** skipped while the invoice email is held (decided before release, as DL-1703 asked).

## Residual risks and follow-ups

- A person may confirm a match carelessly. Mitigations: step-up, a reason, the side-by-side view,
  the audit trail, and the digest. Approvers are already trusted with invoice approval.
- An earlier version, once downloaded, is an ordinary file; the mark is in its name only. T-0491:
  a visible "REPLACED — do not pay into the bank account shown" stamp inside the file, which needs a
  PDF library (ADR) or another approach researched there.
- The credit-and-reissue path after a mismatch is manual (credit note screen, then a new invoice).
  T-0491 also cards a guided flow.
