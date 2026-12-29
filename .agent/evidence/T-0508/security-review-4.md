# T-0508 security re-review 4: PASS

Head `ed3a3bfd`, changes since `5f16b994`, decision DL-1850. Independent reviewer (claude), read-only on product code, own worktree, no commits.
No Critical, High or Medium. Four new Low, two Info. M-3, L-e, L-f, L-g, L-h and L-i are fixed.

## Findings

**L-j (Low): the page's action does not work when the invoice's details changed after the review.**
Order: review decides reissue, the customer's legal name changes, the PDF job fails `REVIEW_OUTDATED`. The page lists `pdf_failed` / `retry_issue` ("Retry the Sync issue to prepare the PDF again; the email then goes out"). The retry fails the same way every time. The action that works is a new review. Low because the review form is available on the same page, the Sync issue text says to review again, and a new review sent the email once (probe S4). The same wrong action is listed when the second review records a mismatch (probe S5).
Cause: `packages/modules/documents/src/invoice-email-undelivered.ts`, the line that returns `pdf_failed` for every PDF job issue, and the same choice in the `NEW_PDF_PENDING` branch. The property test has no step that changes invoice details, so it cannot find this. With such a step it fails in two steps: `review`, `rename`.
Fix: a PDF job issue with `REVIEW_OUTDATED` (or `REISSUE_NEEDS_REVIEW`) while the PDF still needs review gives `review_pdf`. Add the step to the property test.

**L-k (Low): after a review of a held email, the page describes the old, replaced issue.**
The review sets the first issue to `ignored`, its event stays unhandled, and `liveIssues` still returns it (probes S2, S3):
- PDF job queued: "its PDF must be checked first", although the review is done and pending.
- New PDF stored, email queued or being retried: "the mail server did not accept it. Retry the Sync issue", with a link to the old issue.
Expected: `waiting_for_pdf` or `retrying`, action none. Following the wrong link asks for one needless confirmation. The approved email was then still sent, exactly once, to the approved address.
Fix: leave out issues named in a later reissue review's `sync_issue_ids`, as is done for a later confirmation.

**L-l (Low): a dead payment-link job is not described, or not held.**
If `stripe.payment_link.requested` ends as a Sync issue, `liveIssues` does not include that handler. After a confirmation the page says "LedgerForce is trying again by itself" with no action, for ever (probe S6). From the code (not run): without an earlier failed event the invoice is neither held nor listed. The Sync issue itself is open in the inbox, and coded Stripe errors do not get here (they give "no link" and the email goes out).

**L-m (Low, present before this change): the posting's first PDF request failing is neither held nor listed.**
A request without a purpose that fails to render means no invoice email, but the page lists nothing and a reminder is queued (probe S7). DL-1850 and the accepted rule say "whatever the reason". The Sync issue is open in the inbox. Fix: count such a request when it has a recorded failure. An unconfigured renderer records none, so the reason given for leaving it out still holds.

**I-1 (Info).** Removing the handled-mark condition from the email clause of `invoicesWithHeldEmail` breaks no example test (66 of 66 pass; the property test was left out of the mutation runs).
**I-2 (Info).** The hold does not look at the invoice's status. The database allows posted to void, but I found no code that does it. If voiding is added, a void invoice would stay listed.

## The five checks

1. **M-3: pass.** R5 again: the confirmed email fails with retryable `NEW_PDF_PENDING`; once the PDF exists the same event sends once. Attempts running out and the PDF job failing too are covered by the branch's tests, and by the property trails (`pdf_failed` then `new_pdf_not_ready`, then sent).
   Three attempts is **not** what the real outbox does: `packages/outbox/src/queue.ts` has 10 retries after the first attempt, from 1 minute, doubling, at most 6 hours apart, so at least about 14.5 hours. Email and render queues share the policy. The harness reaches the Sync issue sooner, so it is the stricter case; a slow render will not normally use up the attempts.
   Property test: I extended a copy so that after each run it follows the listed action until nothing is listed, and requires exactly one email and no hold. Seeds -1986900579 (your M-3 seed), 41021, 77310, 900113, 80 runs each: all pass.
2. **Single rule: pass with L-j, L-k, L-l.** Within the property's steps every held invoice was listed and following the action ended the hold. Delivered: not held. Paid while held: the email goes out once and the hold ends (S9). Mismatch: stays held until another person reviews or the invoice is credited, as designed. No double send and no send to unapproved recipients in any probe or run. A mail server that accepts a message just before the transaction fails can still cause a second one; that is inherent and not new.
3. **Reminders: pass with L-m.** Held invoices get no reminder; the page (`ar.read`) and the Sync issue show why; reminders start again after delivery (R4, S3, S4). Not emailed on purpose: the hold needs a recorded failure or an explicit email request, so an invoice with no email event is not held. `delivery_preference` (post, peppol) is not read by any email code: those customers are emailed like others, and approval requires a Billing To contact. They are held only if that email fails.
4. **New route: pass.** `ar.read` required (payroll officer and AP clerk get 403), no company gives 400, another company's or tenant's invoice gives `{"undelivered": null}`, same as an unknown one. The answer holds reason, action, issue id and status only, no address or error text.
5. **N3 and L-d: intent kept.** Both still prove that the page offers the email once a contact exists and that one confirmation sends it once. N3 is stronger: it also retries both old issues after the send. The review now takes the email over with the digest of no recipients, so a contact added later is still asked about.

Earlier Low: L-e has the latch (not repeated under load this time); L-f and L-g probes R1 to R3 now held; L-h has a direct test; L-i lockfile line is back.

Role checklist: no new table, role, secret, dependency or ledger path in this change. `pnpm audit` not run (only the lockfile revert).

## What I ran

- `npx vitest run` on the PDF review, PDF versions, reminder, email and documents invoice tests: 28 files, 237 passed.
- Probes: 21 + 2, and one API permission probe.
- Playwright `invoice-pdf-versions`: 33 passed.
- `tsc` for worker, api, web, documents and eslint on the six changed product files (`invoice-email-hold.ts`, `invoice-email-undelivered.ts`, `invoice-email.ts`, `invoices.controller.ts`, `InvoicePdfVersions.tsx`, `client.ts`): clean.
- 9 mutations: 8 killed, 1 survived (I-1).
- Not run: full suites, `verify.sh`.
