# Security re-review: T-0470, round 3

Head b7029182. Reviewed `git diff 7d0673cf f377b659` and merge 1184f577. Reviewer did not build it.

## Verdict: PASS (1 Low, 5 Info)

M-3 is fixed, the L-2 test gaps are closed, and L-1 is fixed for lost requests with no recorded failure.
Both ADR amendments can be accepted with the two wording corrections in answer 5.

## Findings

### L-1 (Low): a request with a recorded failure but no Sync issue still blocks for good
- Reproduced: failure row present, pg-boss job deleted, request 30 days old: `pending`, no new request.
- Can happen if the job is lost between retries, or the dead letter fails for about 24 h, so no Sync issue exists.
- Unlikely, and it only blocks the PDF. Nothing wrong is sent.
- Fix: let a failure block only while an unresolved Sync issue exists or the last failure is recent.
  Otherwise document the repair. ADR-0143 calls the Sync issue "the repair", which is not true in this case.

### Info
- I-1: a stored PDF that printed no account, with an account designated before the send: the PDF says "on
  request" and the body prints the account in force (reproduced). The account is right, so this is safe.
- I-2: the payment link follows the snapshot's methods. If Stripe was turned off since, a link would still be
  sent (reproduced with a fake provider). Not reachable today: the worker passes no `paymentLinks`. Require
  Stripe in both the snapshot and the live settings before wiring it.
- I-3: "Amount due" is live only with a payment link. Without one it is the invoice total, even if part was
  paid while the email was held. Older behaviour, from reading the code.
- I-4: with no renderer, each download after 6 h queues another request and shows "preparing" for 10 more
  minutes. At most one per 6 h per invoice, and no extra version or email.
- I-5: removing `beforeLoad` (the lock) is caught by no test. `checkInvoiceRendition` now takes the same lock
  before the account is read, so it is a duplicate, not a gap.

## The six questions
1. M-3: my probe now shows the original seller, ABN and customer in subject, text, HTML and PDF, with the new
   account. With seller, ABN and customer changed between the check and the build, no new value appeared
   anywhere. A designation change at that moment is blocked (55P03). Right to be live: recipients, account in
   force, link and its amount. Account number and BSB cannot be edited in place by lf_app. See I-1 to I-3.
2. Plain email: acceptable. It covers only PDFs stored before 0118 and not yet emailed. It does look less
   genuine: no seller, and a bare subject. Suggested extra line: "The attached invoice shows who it is from.
   If you are not expecting it, phone them on a number you already know."
3. Slow request over 6 h: no second version or email. Tested old `reissue_only` and old `invoice_email`
   requests, each run before, after and in parallel with the new one: always version 2, with 0 and 1 emails.
   One parallel run lost with 23514 and succeeded on retry.
4. L-2: both earlier survivors are now caught, as are the age limit, the failure rule, a live body and a live
   legacy body. 6 of 7 mutations caught; the seventh is I-5.
5. ADRs: yes, both can be accepted after these corrections.
   - ADR-0136 amendment 6 item 4: "the one the check found the PDF prints" is not true for a PDF that printed
     no account (I-1). "Amount due" is live only with a link (I-3).
   - ADR-0143 amendment 3 item 3: state the L-1 case.
6. Cards:
   - T-0487: complete, and rightly a release condition.
   - T-0489: rightly `todo`. The live seller name need not be a release condition: the reminder has no ABN, bank
     details or attachment, and the current legal name is true. But its open question whether a reminder goes
     out for an invoice whose email is held should be decided before release: the customer would be chased
     for an invoice never received. Move that question to T-0487.

## Merge 1184f577
- Every code and test file under apps, packages and tests from either side is identical to its parent. No such
  file was changed on both sides. This includes T-0470 and the T-0479 job wrapper.
- Four documents changed on both sides. No decision-log line was lost. Lines missing from the other three are
  older versions of rows that the other side updated.

## Commands and results
- Targeted vitest (rendition, email, invoice worker, job output, outbox worker, invoice PDF API, upgrade):
  27 files, 186 tests passed. `npx tsc -b`: 0 errors. eslint on the three source folders: clean
- Probes `secprobe4-t0470.db.test.ts`, `secprobe5-t0470.db.test.ts`; mutations `mut470c.py`, `mut470c.out`
- Not run: full verify.sh, RLS suite, Playwright (web code unchanged since round 2), real SMTP or Chromium
