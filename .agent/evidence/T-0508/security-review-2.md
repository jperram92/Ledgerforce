# T-0508 security re-review (head c04d4f96, since 82d6f31b)

**Verdict: FAIL, 1 Medium (new).** M-1 of round 1 is closed on every route, and no probe sent an email to an address nobody
approved. But the L-1 fix permanently blocks some first invoice emails.

## M-2 Medium: a review can block the invoice's first email for good
An event without approved recipients is refused (SUPERSEDED_BY_REVIEW) once any `reissue` review exists, including a review
that never took over the email. Reproduced (probe N3), legacy PDF:
1. The first email failed NO_RECIPIENT. That does not count as held.
2. The review page said the email "is not waiting for this check"; the reissue was queued as `reissue_only`.
3. A contact was added and the Sync issue retried, which is the normal remedy. Refused, 0 emails.
No way out in the app: the PDF page offers nothing to confirm, a second review is refused as not needed, and I found no
resend function (`ar.invoice.send` is used by no code outside the permission catalogue). The message says "The review sends
the held email", which is untrue here. The invoice does not count as held, so reminders can go out for an invoice the
customer never received. The same happens when the first email was still queued during the review (N4). By reading, also for
an SMTP failure from before the review. At 82d6f31b such a retry was sent (round 1, L-1).

Fix: when an invoice was reviewed and the event carries no approved recipients, fail with RECIPIENT_CHANGED (worded for "not
yet approved") instead of SUPERSEDED_BY_REVIEW. The existing panel then shows the address and sends after confirmation;
the delivery key still prevents a second email. This also resolves L-a and L-b. Test N3 and N4.

## Low
- **L-a. Retrying the older issue hides the confirmation.** The panel looks only at the latest failure. With RECIPIENT_CHANGED
  open, retrying the original issue gives SUPERSEDED and the panel disappears (N5). Way out: retry the RECIPIENT_CHANGED issue.
- **L-b. Events queued by T-0487 code.** A review's PDF request without a digest fails with a plain, retryable error; the
  issue then has to be ignored and the review repeated. A stored event is refused, the email stays held and nothing is
  offered (N6). Low because 0119 is not on main, so no released version queues these; a test database could have them.
- **L-c. No contact at the review, added later.** The page promises that it "then asks" for confirmation. It does so only after
  someone retries the NO_RECIPIENT Sync issue (N2). Correct the text, or show the panel for NO_RECIPIENT too.
- **L-d. Tests.** Four confirmation rules can be removed with all tests green: the per-invoice lock, "not after delivery",
  the company condition, and refusing a key used for another invoice. The code does all four; I probed the first two.

## Questions
1. **M-1: closed.** Payment link, changed bank account, and no contact at the decision: 0 emails, asked again. Every event
   that can lead to an invoice email uses the builder, except two that carry no review: the posting's first PDF request
   (invoice-pdf-job.ts:85) and a download's `reissue_only` request, which never emails. Older events: a normal first email
   without a review is sent as before; for a reviewed invoice see M-2 and L-b.
2. **Blocked by mistake?** Yes, M-2. Reminders and statements do not use this check. There is no resend.
3. **New endpoints: sound.** Review permission and step-up on both (Accountant 403, stale sign-in 401, committed tests); not a
   token scope. Two people at once: one event, the other refused. Replay: nothing queued. Address changed between view and
   confirm: refused. Nothing held, or already sent: refused, no extra email. Queries run under row security and filter by
   company.
4. **L-2: closed.** Full addresses only in the two views that need the review permission and step-up. Issues are masked, audit
   has the digest only, the versions list has a flag only; I found none in errors or logs.
5. **L-3 closed** (an ignored issue still offers the confirmation), except L-a. **L-4, L-5, L-6 closed.** The surviving "no replay" mutation
   is acceptable: the same lookup runs again under the lock. **Not using a keyed hash: acceptable** for the reasons in
   DL-1835, as Info. Note the audit log now also shows the digest to `audit_log.read`; add that to the residual risk.
6. **Changed tests: no loss.** Masked to full matches L-2; "retry sends" became "retry checks, the page confirms" and still
   covers a second change; the parallel-delivery test still sends two events at once, now with the review's payload.

## Runs
45 files / 1577 tests passed; tsc clean; eslint clean (changed files); Playwright invoice-pdf 64 passed. Mutations: 18, 14 caught, 4 survive (L-d).
Not run: verify.sh, pnpm audit, a live Stripe call.
Probes: agent-a195d56d2ff3541de/probe5.db.test.ts, probe5.out, mut5.py, mut5.out.
