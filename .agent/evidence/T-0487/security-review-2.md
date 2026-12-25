# Security review: T-0487

Head 07fee514, base 7c45723a. Reviewer did not build it.

## Verdict: FAIL (2 Medium)

No path was found that sends a customer a replaced bank account. The digest, tenant scoping, step-up and
database rules hold. Two ways remain to send a customer something wrong through the review itself.

## Findings

### M-1 (Medium): the review emails the customer without telling the reviewer, even when the invoice is paid
- `InvoicePdfVersions.tsx` never shows `email_held`; the API returns it (`invoices.controller.ts:206`). The
  person learns of the email only after clicking. The view also says nothing about payments or credits.
- Reproduced: invoice held, then paid in full, then reviewed. One email: "Amount due: $1,375.00".
- These PDFs are old, so an invoice paid meanwhile is likely. A credited invoice was not tested; I found no
  check for it either.
- Fix: show before the decision that an email will go out, to whom, and the open amount. Do not send when
  nothing is owed, or make sending a separate choice. The email must state what is owed now.

### M-2 (Medium): one person can reissue straight after recording a mismatch
- Reproduced: rename the customer, record `mismatch`, then `reissue` as the same person with the same digest.
  Accepted. The PDF and email went out with the new customer name under the old invoice number.
- The two records contradict each other on identical data, so the system knows one is wrong. The result is a
  changed tax invoice. ADR-0136 amendment 7 item 5 says the PDF stays blocked.
- Fix: after a mismatch, refuse `reissue` for the same digest unless a different person records it with a
  reason. Enforce it in the 0119 trigger too.

### L-1 (Low now): two reviews can cause two emails if two deliveries run at once
- Two reviewers at once are both accepted and queue two `invoice_email` requests. Delivered one after the
  other: 1 email. Delivered in parallel: 2 emails, then a unique violation on `email_delivery`.
- Not reachable in the shipped setup: one worker, one `outbox.deliver` consumer. Must be fixed before a second
  worker is allowed. Your rule names a second email, so I advise fixing it now.
- Fix: refuse a second review while a reissue is pending, and lock per invoice before sending.

### L-2 (Low): reminders can stop for good without anyone noticing
- After a mismatch: 0 open Sync issues, email still held, no reminder on either of two later runs (6 months
  apart). By reading, ignoring the Sync issue by hand has the same effect.
- Fix: show it on the invoice and in the reminder run, and let a person release the hold ("sent another way").

### L-3 (Low): rules without a test (7 of 18 mutations survived)
- Which Sync issues are closed: the filters on invoice, company, error code and handler can each be removed.
- The per-invoice lock; the web rule that all three boxes are ticked; the web rule that hides the form from
  people without the permission. The API enforces both web rules, so those two are display only.
- The current code is right where I probed it: another handler's and another tenant's issue stayed open.

### L-4 (Low): the page does not show everything it asks the person to confirm
- Missing: unit price, tax code and the net total, although the PDF prints them and the API returns them. The
  digest covers them. Branding and payment methods are covered by the digest but not returned or shown.

### Info
- I-1: GET review also needs step-up (`permission.decorator.ts:91`), so opening such an invoice sends a
  permitted user to re-authenticate at once (from the code). Use a button.
- I-2: two parallel requests with the same key: one is recorded, the other fails with 23505 instead of
  replaying. Nothing is duplicated.
- I-3: lf_app can insert a review by SQL naming another user of the tenant, or dated 2999, which then stays
  the latest. No new power, but set `reviewed_at` in the trigger.
- I-4: held emails that failed before this change have no `error_code` (it is new here), so they are not seen as
  held: the review would not send them. Check any database that ran T-0470 alone.
- I-5: "In use — sent to the customer" is shown even if no email was ever sent.

## The ten questions
1. Replaced account: not through email, reminder, Salesforce link or the documents region. Only by a person
   forwarding a downloaded earlier version. It is marked in the file name, not inside the file (T-0491).
2. Step-up, idempotency, audit and tenant scoping work. I did not test CSRF separately. The digest covers all
   invoice data except bank details. Changes before the POST: 409. Changes before the render:
   REVIEW_OUTDATED. A changed account during the render: refused and rendered again. The account shown can
   differ from the one printed if it changes after the review; the new one is always the approved one.
   After a mismatch: yes, see M-2.
3. Once: yes when reviewed twice, retried or already emailed; no with parallel deliveries (L-1). Paid: M-1.
4. 0119: RLS ENABLE and FORCE, SELECT and INSERT only, UPDATE, DELETE and TRUNCATE refused, search path
   pinned. A mismatch recorded during a render blocks the store. Upgrade test passes. See I-3.
5. Permissions: mirrors and tokens pass; templates are in code, so existing tenants get them on upgrade.
   Approver alone is acceptable once M-2 is fixed. Auditor download is acceptable: read-only, marked. The
   person who changed the account may review: acceptable, that change has its own approval and notices.
6. Sync issues: correct in my probes, but not tested (L-3).
7. Yes, see L-2.
8. Headers, `no-store`, file names and masking are right. A shared link needs a session and the permission.
   Comparison: L-4. Labels: I-5.
9. The API and database tests prove most rules; the gaps are in L-3.
10. ADRs: not yet. T-0487 is not complete as a release condition until M-1 and M-2 are fixed.
    - ADR-0136 amendment 7: state the rule for reissue after a mismatch (M-2), the paid case (M-1), that
      reminders stay off after a mismatch (L-2), and that "once" needs serial delivery (L-1).
    - ADR-0143 amendment 4: the review shows no seller address; correct item 4. State that GET needs step-up.
    - Migration comments and DL entries say 0120; the file is 0119.

## Commands and results
- Targeted vitest including the RLS suite, rbac and web sales tests: 35 files, 1446 tests passed
- Playwright `invoice-pdf*`: 27 passed. `npx tsc -b` 0 errors, eslint on changed files clean
- 18 mutations: 11 caught, 7 survived. `mut487.py`, `mut487.out`. Probe `secprobe-t0487.db.test.ts`
- No dependency change. Not run: full verify.sh, `pnpm audit`, real SMTP or real Chromium PDFs

# Re-review 1 (head da037f9a)

**Verdict: FAIL**, for one Medium: K-1, already known and being fixed. M-1 and M-2 from round 1 are closed for the
review path, and I found no new Medium. No path I tried sent a replaced account, a changed tax invoice or a second email.

## Open
**K-1 Medium (found by another reviewer, T-0489; reproduced here).** An invoice paid between PDF and email, with no
review involved, still gets an email. Its text says "paid in full; nothing is due"; its HTML shows Total $1,375.00,
"How to pay" and the full bank details. Same harm as M-1 (customer pays twice), so the same severity.
**K-2 Low, known.** Removing the open-item lock alone, or the per-invoice email lock alone, fails no committed test.
Each lock covers the other for parallel sends (both removed: 4 emails in my probe), so for sending this is redundancy.
The open-item lock alone also keeps a payment from landing during the send; no committed test covers that.

**L-5 Low.** Held invoice paid, reviewed (PDF reissued, no email), then the payment is reversed: the invoice still counts
as held, so reminders stay off (0 queued), with no open Sync issue and no review available. Nobody is told.
**L-6 Low.** The page said "nothing owed, no email"; the payment was reversed before the click; the same digest was
accepted and 1 email went out. The decision is not bound to the email outcome or amount shown.
**L-7 Low.** The review request was unprocessed for 7 hours (simulated); a download then queued `reissue_only`. The PDF
became version 2, no email went out, and the invoice stayed held. The page had promised an email.
**L-8 Low.** Request failed REVIEW_OUTDATED, then the detail was changed back: `pending` is true and both decisions are
refused. Retrying the Sync issue does produce version 2, but the page only says to wait.
**L-9 Low.** Only the latest review is shown. After A's mismatch and B's outdated reissue, C no longer sees A's mismatch
or reason. In the simple case (A mismatch, then B looks) B does see both. The reviewer is never named.
**L-10 Low.** Customer without a Billing To contact: the API returns `sends: true` with an empty list, so the page would
read "sends the held invoice email once to ." By code the send then fails NO_RECIPIENT (not run).

Info: a payment recorded during a send waits for the mail server (seen: still waiting after 1.5 s). "Paid in full" is
wrong for a credited invoice. Two accounts of one person, or direct SQL as lf_app naming another `reviewed_by`, pass
M-2 (inherent; not run). Migration number 0119 is also used by origin/feat/T-0464-entered-bas: whichever merges second
must renumber. No seller address is shown; the ADR's reason (never printed, no column) is acceptable.

## Checks
1. **M-1: pass on the review path.** Emails sent: paid 0, credited 0, paid after review 0, credited after review 0.
   Part paid 1 ("Amount due: $1,000.00", total and received stated), part credited 1 ($1,265.00). Exceptions: L-6, L-7, L-10.
2. **M-2: pass.** Same person refused after a change, after changing back, and by direct SQL (23514).
3. **L-1 pass:** 4 parallel deliveries, 1 email. **L-2 pass** (issues stay open; committed test). **L-4 pass** (read, and page tests).
   Mutations: my 18 (2 with updated strings) all caught. 7 new: 5 caught, 2 survive (K-2).
4. **Old held emails without error_code: pass** by the committed test; I did not probe it separately.
5. **Upgrade and RLS: pass.** The 0118 upgrade test applies the edited 0119; the RLS suite ran in the same run. 0119 is not on main.
6. **New risks:** L-5 to L-10. No deadlock seen by reading lock order; no deadlock stress test was run.
7. **ADRs and release condition: not yet.** ADR-0136 amendment 7 and ADR-0143 amendment 4 can be accepted once K-1 is
   fixed and re-reviewed; I have no other objection to them. T-0487 is complete as a release condition at that point,
   if L-5 to L-10 are fixed or carded. I would fix L-5 first, because it is silent.

Runs: vitest 35 files / 1461 tests passed; tsc and eslint (changed files) clean; Playwright invoice-pdf 37 passed.
Not run: full verify.sh, pnpm audit.
Probe: secprobe2-t0487.db.test.ts; mutations: mut487b.py, mut487b.out (same directory).

Scratchpad collision: at 09:10 UTC I and the T-0487 builder both used `ie.bak` (and possibly `ia.bak`) here. My restore
copied the builder's unfinished invoice-email.ts into my worktree. I noticed, restored da037f9a and reran Playwright; the
database probes, tests and mutations above ran before that. The builder's worktree now holds its own fix and an unchanged
invoice-amounts.ts, but a builder mutation run around 09:10 may have used my copy and should be repeated.
