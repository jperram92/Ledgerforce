# Security re-review: T-0470, round 2

Reviewed: `git diff c3a491da 7d0673cf`. Reviewer did not build it.

## Verdict: FAIL (1 Medium)

M-1 (PDF part), M-2 and L-1 to L-4 of round 1 are fixed. One Medium remains: the email that follows a held
invoice still has a body rendered from live company and customer data, headed "Tax invoice", next to a PDF
rendered from the snapshot.

## Findings

### M-3 (Medium): the email body is a second, changed tax invoice
- Where: `packages/modules/email/src/invoice-email.ts`, `invoiceEmail()`: `loadInvoiceDocument` (live) feeds
  `renderInvoiceHtml`, the subject and the text. Only the attachment comes from the stored version.
- Reproduced: store v1, change company legal name and ABN and customer name, replace the account, deliver
  the held email, reissue, send. One email was sent. PDF: original seller, ABN and customer. Body: heading
  "Tax invoice", same invoice number, NEW seller name, NEW ABN, NEW customer. Subject and text: new seller.
- Not new: `origin/main` also renders the body live. I did not flag it in round 1. It counts now because
  this change can hold an email for days, and because your rule fails a changed tax invoice reaching a customer.
- Fix: when the stored version has a snapshot, build body, subject and text from that snapshot plus the
  remittance block in force and the payment link. Versions without a snapshot can stay live. Add a test that
  changes seller, ABN and customer between v1 and the send and checks body, subject and text.

### L-1 (Low): an invoice can stay blocked when its request has no job and no Sync issue
- `requestInvoiceReissue` treats any request event without an inbox row as pending, with no limit.
- Reproduced by deleting the pg-boss job: `pending`, `failed=false`, 0 Sync issues, no new request.
- Unlikely: jobs are kept 400 days. Possible after a pg-boss table loss or restore, or if the dead letter
  itself fails for about 24 h so that no Sync issue is recorded.
- Normal failures are not stuck: the Sync issue can be retried, also after "ignored".
- Fix: allow a new request when the oldest one is old and has no open Sync issue, or document the repair.

### L-2 (Low): two guards are not covered by a test
- PDF job publishes nothing for ANY purpose when no version was stored: all 111 tests still pass. That
  regression would lose a held email when a download reissued first. The current code is correct (probe).
- Advisory lock removed: all 111 tests still pass. The parallel test runs with a request already pending.
  The current code is correct (probe: 20 parallel, none pending, 1 queued).

### Info
- I-1: the snapshot holds data, not the template version. A later template change alters the layout or fixed
  wording of a reissue. Say so in the ADR.
- I-2: about 50 s holds only for a silent mail server, after DNS. The 30 s socket timeout is per silence, so
  a slow server can hold the approval longer. ADR-0136 says "up to the transaction's own limits", but I found
  no such limit set in the worker or database code.
- I-3: lf_app can insert a false snapshot as a valid next version (`{}` accepted). It can equally insert a
  false PDF, so this gives no new power. `{}` makes the next reissue fail and stores nothing.
- I-4: a render that loses to an already committed one fails with 23514 and is retried, not "loses quietly".

## The nine questions
1. Snapshot: every value the template prints is in it, including logo, payment methods, tax codes and
   currency. In the v1 to v2 comparison only the remittance block changed. Fixed text and formatting come
   from current code (I-1). lf_app cannot update or delete it (42501). It holds customer name, ABN and line
   text, the same data as the PDF beside it, under the same RLS. I found no log or export of it. Retention
   should follow the PDF.
2. Legacy: provable. 0071 set no designation, its guard and 0072 allow one only with an approved change, and
   decided changes are final. An account approved and later archived still holds the PDF (probe). The hold is
   safe. Today a user can only see the message; retrying fails again and the email is not sent. T-0487 as a
   release condition is enough if it covers AC-2 (audited action, snapshot, refusals) AND sending the held email.
3. Purpose: no lost or extra email in four orders (download first, email first, download pending while the
   email chain runs, failed download request): 1 email each, new account. The held email publishes its own
   request and does not use the dedupe. Missing purpose = `invoice_email` is right for posting events.
   An event written by c3a491da's GET would email, but that commit is not on `main`. Any development
   database that ran it should be checked.
4. Dedupe: see L-1. A failed older request also blocks a later change until retried; the retry then works.
5. Locks: the deadlock is gone (archive committed, email sent once). An approval waits for the send and a
   download does not. An email waits for a pending change. The delay is acceptable (Low at most, see I-2).
6. 0118: gap, wrong parent, `bankTransfer` key, array snapshot and marker without snapshot are refused.
   Upgrade from 0117 passes, old rows unchanged, all constraints validated.
7. HTML page: fixed text, escaped, no script, hash-only CSP, no framing, `no-store`, nosniff. "Try again" is a
   query-only link from a validated id: no open redirect. Fetches still get JSON. The web fetch is
   same-origin, passes the same guards and follows the link on 401: nothing weakened.
8. Changed tests: changes match the new rules; no protection was dropped. Gaps are in L-2.
9. ADRs: do not accept yet.
   - ADR-0136 amendment 6: after M-3, item 4 or 6 must say the body, subject and text use the snapshot.
     Correct "nothing else is read live" (fixed text and layout are current code), "loses quietly" (I-4) and
     "the transaction's own limits" (I-2). Add T-0487 as a release condition.
   - ADR-0143 amendment 3: acceptable once it states the L-1 case. No other correction.

## Role checks
Tenant isolation pass; roles pass; money controls pass; secrets pass (none seen in the diff); transport pass;
ledger pass (not touched); dependencies pass (no package or lockfile change, `pnpm audit` not run); logs pass.

## Commands and results
- Targeted vitest (documents rendition, email, invoice worker, invoice PDF API, upgrade): 25 files, 167 tests passed
- `npx tsc -b`: 0 errors. eslint on changed files: clean. Playwright `invoice-pdf*`: 19 passed
- 13 mutations: 11 caught, 2 survived (L-2). Script `mut470b.py`, output `mut470b.out`
- Probes: `secprobe2-t0470.db.test.ts`. Not run: full verify.sh, RLS suite, a real SMTP stall, real Chromium PDFs
