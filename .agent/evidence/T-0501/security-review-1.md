# Security review: T-0501, Stripe payment links in the invoice email

- Branch origin/feat/T-0501-payment-link-wiring, head b5495abd, base 44e3b737. Reviewer: claude (independent of the builder). The codex cross-provider review is still needed.
- Verdict: **FAIL**. Three Medium, five Low, four Info. No cross-tenant, secret or ledger-write problem found.

## Medium

### M1. Recording a receipt or approving a credit note in the API does not trigger the check
- Where: `apps/api/src/ar/receipts.controller.ts` (`recordReceipt`, POST /ar/receipts) and `apps/api/src/ar/credit-notes.controller.ts` (`approveCreditNote`). Neither passes `posting: { outbox }`, so the engine uses `NO_OUTBOX` and writes no `ledger.entry.posted`. The gap is older than this branch (DL-0212), but T-0501 relies on the event.
- Shown through the real API routes with a recording posting outbox. Control: approving an invoice made 1 enqueue call. Receipt: 201, owed 1375 to 875, one entry posted, 0 posting events, 0 document events. Credit note: 200, owed 875 to 765, 0 and 0.
- Scenario: the customer pays by bank transfer, the clerk records it, and the emailed Stripe link stays payable for the full amount. The customer, or a colleague, pays again. The same holds for a fully credited invoice. It ends only when some other entry of the company raises the event. The excess becomes customer credit and must be refunded.
- The tests miss it: `invoice-email-payment-link.db.test.ts` calls `recordReceipt` directly and then enqueues `ledger.entry.posted` by hand. RQ-0265 F9 ("every change that posts raises the event") is wrong.
- Fix: pass the posting outbox in both routes (preferred), or publish the check there. Test through the HTTP routes. Giving these routes the outbox also starts the other `ledger.entry.posted` handlers for these entries, so check those. Look again at every caller that omits the option. Write-off, prepayment application and single-supply functions have no API caller today, but have the same default.

### M2. One link that cannot be switched off blocks every later link and every later handler
- Where: `payment-link-handlers.ts`, the loop in `stripePaymentLinkCheckHandler`; `deliver()` stops at the first failing handler; `apps/worker/src/main.ts` registers this handler before `stripe.payout.late_match`.
- Shown: with a 404 for one link, (a) the second stale link of the company was never tried; (b) a later handler on `ledger.entry.posted` did not run, on the first or the second delivery.
- Causes: a key of another Stripe account, test links left after a move to live mode, a restricted key without Checkout Sessions permission, a Stripe outage.
- Effect: every posting event of that company fails until a person acts. Stale links stay payable, the late-matched payout warning (T-0466) is not raised, and Sync issues pile up.
- Fix: on `ledger.entry.posted` only publish the check event (no Stripe call there). In the check, handle each link separately, preferably one event per link, continue after a failure and report the failed ones. Treat "no such link" for this key as its own reported outcome.

### M3. The invoice email is lost when a worker without the prepare handler takes the request
- Where: `invoice-pdf-job.ts` registers `stripe.payment_link_prepare` only with a key. `deliver()` counts an event with no handler as delivered.
- Shown: a keyed worker published the request; a keyless registry delivered it with `handled: [], skipped: []`; no email was sent; redelivering the first event is skipped by the inbox. No Sync issue, no log.
- Happens during a rolling upgrade (an older worker does not know the topic, even with the key), when the key is removed while a request waits, and in a mixed set of workers. `Docs/ops/install.md` tells operators not to mix, but says a mix "fails safe", which is no longer true.
- The check event is dropped in the same way, which leaves a stale link payable.
- Fix: always register both handlers. Without a client, prepare answers `unavailable`, and check fails visibly if active links need switching off. For the upgrade window, an older worker must not lose the request: for example a separate queue only new workers consume, or a release step that stops old workers first. Correct install.md.

## Low

- **L1. Any 400 from expire counts as "not open"** (`client.ts`, `expireCheckoutSession`). Shown: with another 400, the row became `deactivated`, the delivery succeeded, and the session was still open. Nothing tries again. Fix: read the session again; accept only `complete` or `expired`, otherwise throw.
- **L2. Fixed idempotency keys on switch-off and expire can defeat the retries.** If Stripe stores a 500 for a key and replays it, each retry gets the same 500 (shown with a fake that does so: three deliveries, row still active). That Stripe does this is from general knowledge; its documentation was unreachable. Both calls are naturally repeatable: omit the key or vary it per attempt.
- **L3. A connection lost while the answer is read is not a StripeApiError** (`#send`, `r.text()`). Shown: `TypeError: terminated`, prepare throws, no email in that delivery. The outbox retries, then a Sync issue; the email is late, against ADR-0147 item 2. Map it to `unreachable`.
- **L4. Rules without a test.** These mutations left all 17 worker tests green: prepare ignoring an email already sent; lookup ignoring currency; check ignoring a void invoice; check ignoring the format's `payment_link`. (Ignoring the marker was caught: 5 failed.)
- **L5. Documentation.** Nothing says what the Stripe key must allow: Payment Links write, Checkout Sessions read and write. install.md speaks of the key for refunds only. RQ-0265 says a billing-format settings route publishes the check; no such route exists today, so any future one must do so.

## Info

- **I1.** A link created at Stripe but not stored (timeout, or rollback followed by a changed amount) stays active for good. Its URL reaches nobody, so it is not payable in practice. Its metadata names the invoice, so a clean-up could find it.
- **I2.** `ensure` replaces a link without expiring its sessions (shown: old link off, old session open). Before the email is sent the customer has no URL, so this is not reachable now. Use the same switch-off code. `ensure` also ignores currency when it reuses a link.
- **I3.** A receipt committed while the link is being created, with its check delivered first, leaves a stale active row until the next check. The email does not show it (shown).
- **I4.** After a part payment the old link stops and the customer gets no new one. The inactive message points to "the latest invoice", which may not exist. Usability only.

## Answers

1. **Too much, twice, void.** When sent, the email shows only an exact link. Two live rows for one invoice are prevented (parallel test: 4 events, 1 email, 1 link). 100, 60, 100 gets a new key. Afterwards M1 lets a customer pay again after a receipt or credit note, and M2 and M3 can keep a stale link alive. The window between payment and check remains and is documented; the webhook allocates at most what is owed and keeps the rest as credit. No code path voids an invoice today.
2. **The email.** Exactly one, with an error, timeout, replay, parallel events and rollback. No Stripe call under the invoice-email or open-item lock. It can be lost (M3) or late (L3). Stripe not configured on all workers: sent without a link.
3. **Key.** Correct for a rollback retry and two workers. Orphans: I1.
4. **Sessions.** Yes, read the session again (L1).
5. **Triggers.** M1 is the gap. Stripe card receipts, refunds, batches' invoices and later allocation do raise an event or the check. Changing accepted methods does too.
6. **Isolation and secrets.** All reads and writes run in the tenant transaction, by company; the table has RLS ENABLE and FORCE. Only the worker's own events create a link, starting from an approved invoice. Logs carried ids, outcomes and codes only. Stripe's message (up to 300 characters) can reach a Sync issue, but no key or URL is put there by this code. The email prints the URL itself, not hidden behind other text. Key permissions: L5.
7. **Try in Stripe test mode before release.** (a) whether an open session can be paid after its link is off; (b) two open sessions on one single-use link; (c) status and code when expiring a paid, expired or processing session; (d) replay of a stored 500 or 400; (e) switching off a used link; (f) listing by `payment_link` with `status=open`; (g) delayed payment methods; (h) a restricted key with exactly the documented permissions.
8. **Reminders without a link.** I agree. A reminder is sent later and more than once, so it would need the same exact-amount handling. The release-conditions row and card title still say "and the reminder"; correct them.
9. **Acceptance.** Not yet. ADR-0147, DL-1772 and DL-1773 need changes for M1 to M3; the ADR should also state L1. DL-1774 and DL-1775 can be accepted. T-0501 is not complete as a release condition.

## Checks of the role

| Check | Result |
|---|---|
| Tenant isolation | pass (by reading; no new table; no new cross-tenant test run) |
| Roles | pass (tests run as lf_app) |
| Money movement controls | fail (M1, M2) |
| Secrets | pass (made-up test key only; the builder is changing the literal) |
| Input and transport | pass (no new route) |
| Ledger | pass (no new ledger write) |
| Dependencies | no new runtime dependency; `pnpm audit` not run |
| Logs | pass |

## Runs

- `npx vitest run --project db --project unit apps/worker/src/invoice-email-payment-link.db.test.ts packages/connectors/stripe/src/ packages/modules/documents/src/invoice-html-link-currency.test.ts`: 20 files, 144 tests passed.
- `npx vitest run --project api-db apps/api/src/ar/payment-link-check-trigger.db.test.ts`: 2 passed.
- Own probes: 9 in the worker, 1 through the API (results above). The API probe first failed twice because I used role names that do not exist; corrected. Five mutations (L4).
- Not checked: real Stripe, docs.stripe.com (unreachable), real pg-boss with two worker versions (M3 was shown at `deliver`), full verify.
- Probes and mutations were only in my own detached worktree, now removed. Nothing committed.
