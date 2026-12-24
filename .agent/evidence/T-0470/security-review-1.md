# Security review: T-0470, remittance account on stored invoice PDFs

- Reviewer: claude, independent security-reviewer role; did not build T-0470
- Head `c3a491da`, base `bdf700fc`

## Verdict: FAIL

The original problem is fixed: I found no path that still emails or serves a stored PDF showing a
replaced or archived account. The verdict is FAIL because of two Medium side effects of the reissue.
There are also four Low and four Info findings.

## Findings

### M-1 (Medium): a reissue can change the seller, ABN and buyer on an issued tax invoice
- Where: `packages/modules/documents/src/invoice-document.ts:96-97` (names and ABNs read live from
  company and party), used by the reissue in `invoice-rendition.ts`.
- Scenario: a company changes its legal name or ABN in setup. Any invoice whose PDF is then reissued
  shows the new seller and ABN under the old invoice number and date. That is a different tax invoice
  from the one the customer holds, and it can affect their GST claim.
- After the upgrade this needs no bank change: every PDF stored before 0118 is "unknown" and is
  re-rendered the first time it is used.
- Reproduced: old PDF, then company name, ABN and customer name changed, then the reissue request.
  Version 2 showed the new seller name, new ABN and new customer name, labelled `remittance_unknown`.
- Logo, brand colours and accepted payment methods are also read live. Number, dates, lines, tax and
  totals come from the posted invoice. No address or terms text is printed; the due date is stored.
- RQ-0256 F1 assumes the reissue "differs only in the Pay by bank transfer block". It does not.
- Fix: store a snapshot of the printed document (without bank details) with each rendition and reissue
  from it. For older PDFs without one, do not reissue silently when the seller or buyer details have
  changed since posting; raise a Sync issue for a person.

### M-2 (Medium): opening a PDF can email the invoice to the customer
- Where: `apps/api/src/ar/invoices.controller.ts:278` publishes the same event as a first render. The
  render job then publishes `documents.invoice_pdf.stored` (`apps/worker/src/invoice-pdf-job.ts:158`), which always drives the invoice email.
- Scenario: an invoice has a stored PDF but was never emailed by LedgerForce, for example because SMTP
  was set up later or the "no recipient" issue was ignored on purpose. An auditor with only `ar.read`
  opens the PDF. The customer receives "Tax invoice INV-... Amount due ...", possibly for an invoice
  already paid. After the upgrade this applies to every such older invoice.
- Reproduced in two parts: an auditor's GET published the request; that request, run through the real
  PDF and email handlers, sent one email. The API test used a recording outbox, not one joined run.
- Invoices with an email already recorded are not sent again (probe: 0 emails).
- Fix: mark a request made by a download as reissue-only and carry the mark to the stored event, so the
  email handler ignores it. A request made by a held email keeps today's behaviour.

### L-1 (Low): repeated downloads are not deduplicated
- 50 parallel GETs by an auditor returned 409 and wrote 50 events. GETs have no rate limit
  (`apps/api/src/security/rate-limit.ts:55`, safe methods return null).
- Rendering is bounded: 10 requests stored one version. But each request also published its own stored
  event, so 10 requests gave 10 further jobs on `outbox.deliver`, which all tenants share.
- The window normally lasts until the reissue is stored. If rendering keeps failing it stays open, and
  each request can end as another Sync issue.
- Fix: publish only when no request for that invoice is pending, and publish the stored event only
  when a new version was stored or an email is waiting.

### L-2 (Low): the email and an archive can deadlock
- Where: `designatedRemittanceAccount` (`invoice-rendition.ts:295-302`) locks `ar_settings`, then the bank
  account. Archiving locks the bank account, then updates `ar_settings` through the 0072 trigger.
- Reproduced: the archive committed and the email failed with 40P01 before sending; it is retried.
  With other timing PostgreSQL could cancel the archive instead (not reproduced).
- Fix: drop the bank-account lock. Archiving the designated account must update `ar_settings`, so that
  lock alone already blocks it.

### L-3 (Low): a hung mail server delays the replacement of a compromised account
- The locks are held during the SMTP send. Reproduced: an approval waited the full 3 s of a held send.
  No SMTP timeouts are set in `packages/modules/email/src/sender.ts`, so nodemailer's defaults (up to
  about 10 minutes, from its documentation) apply, and the approval has no lock timeout.
- Downloads are not blocked meanwhile (probe). Fix: set short SMTP timeouts.

### L-4 (Low): the user is not told what to do
- Web app: the link in `apps/web/src/sales/InvoicePage.tsx:306-308` is a plain `download` link, so the 409
  message is not shown; browsers typically report a failed download. The text still says "of the
  invoice as issued", which is no longer true for a reissue.
- Salesforce link: the browser tab shows raw JSON. It does say to try again in a minute.
- The way forward (try again) works once the reissue is stored. After the upgrade this affects the first
  download of every older PDF. If no renderer is configured, the 409 is permanent and the message is
  wrong.
- From reading; no browser was run. Fix: fetch the PDF in the app and show the message; return a small
  HTML page to browser navigations.

### Info
- **I-1:** 0118 (lines 48-49) does not check that versions are consecutive or that `supersedes_id` is real. As lf_app
  I inserted version 10000 with a random `supersedes_id` and a false `none`; it became current, and in a
  second case the next reissue failed for good on the version limit. Only the guarded insert writes this
  table today. A trigger could check both cheaply.
- **I-2:** the original is kept and unchanged, but no screen or route lists earlier versions.
- **I-3:** these mutations were not caught by any test (see question 8): the lock before the body is
  loaded, the download lock, the bank-account lock, the active-status check, and the worker passing
  its outbox to the email handler.
- **I-4:** the ADR calls the GET write "idempotent in effect"; M-2 and L-1 show it is not.

## Answers

**1. Races.** My case is fixed: 0 emails before the reissue, then one, with the new account in both body
and PDF. Archived account: one email with no account printed. A to B to A: versions 2 and 3, no second
email.
- Change during the email: it waits until the send ends. An email arriving during a pending change waits
  for it, then checks.
- Change during the render: the store check refuses, and a change after that is caught at the exit.
- Change during the download: the request holds the lock. A change just after the bytes were read can
  still reach that one signed-in user.
- An unapproved account cannot be printed: only the approved designation is read.

**2. Migration 0118.** Additive only. RLS ENABLE and FORCE, tenant policy, SELECT and INSERT for lf_app,
immutable trigger. Refused: another tenant's bank account, another tenant's invoice, a forged tenant id,
"account" without an id, and a NULL marker on a reissue. Foreign keys include tenant and company. NULL
is read as unknown at every exit. The gaps are in I-1.

**3. GET that writes.** Cross-site requests without a user click get 404 and write nothing. A genuine
click from another site writes one event. Read-only roles can trigger it. That is acceptable for a
reissue alone, but not while it can send an email (M-2). Not deduplicated (L-1).

**4. Locks.** See L-2 and L-3. The approval path takes no conflicting order. T-0461's store check takes
no locks.

**5. Email.** Exactly one send after a reissue. No loop: each further hold needs another approved change.
A render that fails follows the normal retry and Sync issue path, and the email stays unsent. Older PDFs
are held and reissued; already emailed invoices are not resent.

**6. The 409.** No leak: a user without `ar.read` gets the same 403 for an outdated and an unknown
invoice, another tenant's user gets 404, signed out gets 401. For users see L-4.

**7. Original and tax content.** Original kept unchanged (I-2). Tax content can change (M-1).

**8. Do the tests prove the rule?** Yes for the main rule, despite the missing RED run. I removed each
guard in turn:

| Guard removed | Tests |
|---|---|
| Email: outdated check | fail |
| Email: the reissue request | fail |
| Download: outdated check | fail |
| Render job: treat outdated as missing | fail |
| NULL as unknown (read as none) | fail |
| Recording which account was printed | fail |
| Email: every lock | fail |
| Email: only the lock before the body is loaded | pass |
| Download lock | pass |
| Bank-account lock | pass |
| Active-status check in the exit rule | pass (the 0072 release trigger also covers it) |
| Worker passes its outbox to the email | pass (it would fail retryably, not send a wrong PDF) |

The saved evidence should say plainly that the RED run was not kept.

**9. The ADR amendments.** Neither can be accepted yet.
- ADR-0136 amendment 6: state which printed fields may change on a reissue and how M-1 is prevented;
  correct "locks both rows" after L-2; add the approval delay (L-3); replace the "bounded" claim.
- ADR-0143 amendment 3: remove "idempotent in effect"; say that a download never causes an email, once
  that is true; describe what web and Salesforce users see; say what happens with no renderer.
- RQ-0256 F1 needs the correction in M-1.

## What I ran

In a detached worktree at `c3a491da`, with the local initdb Postgres harness:
- Targeted unit, db and api-db tests for renditions, the invoice worker jobs, the PDF download, the
  invoice email, read-only prepare and the RLS suite: 15 files, 1241 tests passed
- 12 mutations against the rendition, invoice worker, PDF download and invoice email tests (90 tests)
- My worker probe, which prints outcomes rather than asserting them, kept at
  `/tmp/claude-0/s/154804194945/scratchpad/secprobe-t0470.db.test.ts`; to rerun, copy it to
  `apps/worker/src/zz-secprobe-t0470.db.test.ts`
- An API probe for roles, cross-site requests and 50 parallel GETs (not kept)

The worktree was removed. The main checkout was not edited and nothing was committed.

## Not checked

- Full verify.sh, end-to-end tests, typecheck and lint
- Real Chromium, SMTP or a browser; the 10-minute SMTP figure was not measured
- An upgrade of a database that already holds rows; older PDFs were simulated by inserting rows
  without the marker
- An old worker still running during the upgrade
