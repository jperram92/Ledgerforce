# T-0508 security re-review 3 (heads 8e920d19 and 5f16b994, since c04d4f96)

**Verdict: FAIL, 1 Medium.** M-2 and L-a to L-c are closed. No probe or property run sent an email to an address nobody
approved after a review, and none sent two. But the branch's own property test failed in my first full run, on a real gap.

## M-3 Medium: a confirmed email can fail before the new PDF exists, and the page then shows nothing
Property test, seed -1986900579, path "88", run 89; reproduced by hand (probe R5):
1. The first email is still queued when a person reviews the legacy PDF (`reissue_only` request queued).
2. The first email runs and waits as "not yet approved". A person confirms the address; the page says it is being sent.
3. The confirmed email runs before the review's PDF job (render queue slow or down). The old PDF is still current, so it fails
   permanently with REISSUE_NEEDS_REVIEW.
4. The PDF job then stores version 2. Now: 0 emails, no panel, a review is refused as not needed, invoice held.
Way out: the open Sync issue; its retry sent the email to the confirmed address. But its message says to check the invoice
and "issue it again by hand", which is no longer possible.

Severity: the product harm alone would be Low, because the retry works and nothing goes to a wrong address. I rate it Medium
because the person was told the email is being sent, the message points the wrong way, and the test that proves this task's
invariant is red at head: 1 of my 7 runs of 100 orders failed, so CI will fail at random.

Fix: when the stored PDF needs review but a `reissue` decision is already recorded, fail with a retryable error ("the new PDF
is not ready yet"), so the outbox tries again. If the retries run out, the panel or the message must name the retry. Add this
order as a fixed test, and keep the property as it is: do not relax it or pin its seed.

## Low
- **L-e. SS-PLAT-528 "two reviews at the same time" is a weak test, not a product race.** Cause: nothing makes the first
  review take the lock first. Under load the second sometimes wins; the first is then rightly refused as PENDING and the test
  fails. 3 parallel processes of 80 runs: 72 of 240 failed. When the second won (79 of 240 in another set) there was always
  exactly 1 review and 1 request. Fix: open a latch after the first `recordRenditionReview` returns, and start the second
  only then. With that change 240 of 240 passed under the same load.
- **L-f. An ignored issue of another kind still parks the email silently.** (a) A reviewed email fails at the mail server and
  its issue is ignored (R1). (b) The bank account changes, the new PDF request fails and is ignored (R3). Both: held, 0
  reminders, no panel, no review possible. Way out: retry the ignored issue (run for a).
- **L-g. Old missing-contact failures.** Failures recorded before this version have no error code. After a review such an
  invoice is not held, and 1 reminder was queued. By reading, the panel appears only after the issue is retried. Match these
  by message, as is done for REISSUE_NEEDS_REVIEW, or note it in the upgrade guide.
- **L-h. "Not after delivery" is still not tested directly.** Removing it survives the suite without the property test: the
  confirmation event already hides the failure. The builder's list says caught, perhaps by the property (not checked).
- **L-i. Lockfile.** Besides fast-check, `postcss` for `@lwc/style-compiler` moved from 8.5.31 to 8.5.35. Both versions were
  already in the lockfile, so no new package, but it is unrelated: revert it.

## Questions
1. N1 to N5: all as wanted. M-2 (N3, N4), L-a (N5), L-b (N6) and L-c (N2) closed; L-d closed except L-h. Remaining orders: M-3, L-f.
   **Property test:** good. It covers retry, ignore, contact change and removal, payment link, new PDF, and a queued
   event at the review. It would have found M-2: at c04d4f96 it failed after 7 orders (review, then first delivery). Not
   covered: mail server failures, render failures, a mismatch review, Cc changes, reminders. With an open Sync issue also accepted as
   a way out, 750 longer orders (up to 14 steps) found nothing else.
2. **Held:** reminders stop while it waits (0) and restart after the send (1 queued) (R4). It can stay held for ever: once an issue is
   ignored, only the invoice's own page shows it, or in L-f nothing does. No list of held invoices exists that I know of.
3. **EmailError.errorCode:** a fixed code (NO_RECIPIENT or INVALID_EVENT). Messages carry the invoice or event id only.
   No address or secret.
4. **Old L-1 test:** right. It still asserts nothing is sent and the address is not in the message; the wait replaces a dead end.
5. **SS-PLAT-528:** L-e.
6. **fast-check:** 4.10.2, the same pin as everywhere, dev only. Lockfile: L-i.
**5f16b994:** acceptable. It skips generated ids, the hash and the time only. The hash is limited to 64 hex characters by a
database check; ids are UUIDs. File name, snapshot and all other fields are still scanned, and the test asserts the snapshot is there.

## Runs
At 8e920d19: 43 files, 1505 of 1506 tests passed; the failure is M-3's property test. tsc clean, eslint clean (changed files).
At 5f16b994 (test-only change): the changed file 5 of 5, Playwright invoice-pdf 64 passed. Mutations: 10, 9 caught, 1 survives (L-h).
Not run: verify.sh, pnpm audit, a live Stripe call.
Files in agent-a195d56d2ff3541de/: probe6.db.test.ts (R1 to R5), prop-strict.ts, prop-lenient.ts, flake.ts, flakefix.ts,
flakerace.ts, mut6.py, tests6.out.
