# Security re-review 1: T-0501, Stripe payment links in the invoice email

- Head 23938e76, against b5495abd. Reviewer: claude (independent of the builder). The codex cross-provider review is still needed.
- Verdict: **PASS**. M1, M2 and M3 are fixed. No Medium or higher. Four Low, five Info.

## Low

- **N1. The "one is waiting" rule also counts an event that has ended for good** (`stripePaymentLinkCheckHandler`, the `pending` query). It looks only for a missing inbox row, not at the job or the Sync issue. Shown: a switch-off failed with a 404, the cause was then removed, another payment was posted and checked; no new event, link still active.
  - While the Sync issue is open a person can see it and press Retry, so it is not hidden. Once somebody ignores the issue, no later posting asks again and nothing shows that the link is payable. After a Stripe outage longer than the retries, each link needs its own click.
  - Fix: count an event as waiting only if it has no Sync issue, or its issue is `open` or `retried`; for an `ignored` one, ask again only if the facts changed, or after some time. Say in the ignore flow or in install.md that ignoring leaves the link payable.
- **N2. A small race in the same rule.** If a waiting event finds the link exact again and does nothing, and the link becomes stale before that transaction commits, the check sees the event as waiting and skips. Shown: link active after the race, switched off by the next check. The window is milliseconds and needs an amount or setting that changes back and forth. Fix: take the link lock before the `pending` query.
- **N3. The key permissions in `Docs/ops/install.md` and RQ-0265 are incomplete.** They say a key with exactly Payment Links write, Checkout Sessions read and write, and Refunds write is enough. The same key is used by the refund and payout sweeps, which read `/v1/refunds`, `/v1/events`, `/v1/balance_transactions` and `/v1/payouts` (`client.ts`). An operator who follows the text may break those sweeps. Fix: list the read permissions, tied to the feature that needs them; correct test-mode point (h) too.
- **N4. The advice in two Sync issue messages cannot work.** `LINK_NOT_FOUND_FOR_KEY` says to switch the link off there "then retry"; `STRIPE_NOT_CONFIGURED` offers "or switch the link off in Stripe and retry". The retry with the same key, or without one, fails again because the row stays active. The person must press Ignore, which N1 makes final. Fix: say "then ignore this issue with a note", or let a person record the link as switched off.

## Info

- **I1.** Nobody would notice a request that no worker ever takes. Jobs stay queued up to 400 days and there is no alert on queue depth. It needs a rollback to an earlier release after a request was queued, because every worker of this release consumes the queue. Add a line on rollback to install.md. The same is true of `outbox.deliver` today.
- **I2.** One consumer per worker process handles all tenants' link work, one at a time. In a Stripe outage a large batch of invoices delays other tenants' emails and switch-offs by up to about 5 s per invoice.
- **I3.** Each posting of a company with an active link publishes a check that reads all its active links. Many receipts at once mean many such reads. Not a security problem at SMB size.
- **I4.** Two rules have no test: `ensure` comparing the currency when it reuses a link, and the switch-off reading staleness again before acting. Removing either left all 35 tests green.
- **I5.** The RQ-0265 addendum says refunds paid by bank have no caller; DL-1794 lists the batch route that pays them. Neither changes what an invoice owes.

## Answers

1. **M1: fixed.** Both routes pass the posting outbox, and the tests go through HTTP with real outboxes. The three handlers now woken (`email.remittance_advice`, `stripe.payout.late_match`, `stripe.payment_link_posted`) do nothing wrong for these entries. I searched the callers again: receipts, credit notes, webhook, later allocation and accepted methods are covered. Bill approval, opening balances and the batch run change no amount owed on an existing invoice. Write-off, prepayment and single supply have no caller. T-0512 AC-2 (a rule that catches a new route) matters; keep it.
2. **M2: fixed.** One failing link holds back neither other links nor other handlers. A link that becomes stale again after its event did nothing gets a new event (shown). An event that ended as a Sync issue does hide a later need: N1. The race: N2.
3. **M3: fixed.** Tenant scope: job data is ids only, delivery opens the tenant's transaction. Same retries and dead letters as `outbox.deliver`. The Sync screen's Retry sends the job back to the right queue by topic.
   - Old worker, new API: checks wait in the new queue. The queue must exist first (`install-queue`), otherwise the API call that publishes a check would fail (by reading).
   - New worker, old API: receipts and credit notes in the old API raise no event, so those checks are missed too. install.md should say to update the API as well.
   - The remaining gap is acceptable. "Stop the old workers first" is enough: no earlier release emailed links, so only links sent during the overlap are concerned. The next posting that raises the event checks every active link of the company. No nightly check repairs it.
4. **L1 to L5, I1 to I4:** L1 to L4 and I2 to I4 fixed; I1 answered; L5 only in part (N3). The four mutations are now caught, one test each. Also caught: check currency, waiting rule, session read again.
5. **Changed tests:** nothing weaker. "None without a key" became "always registered" because the rule changed, and it now compares the full list. "Fails during the check" became "during the switch-off" with the same outcome asserted. The UUID placeholder applies only to the switch-off key; the rest of that key and the create keys are still matched exactly.
6. **Acceptance:** yes. ADR-0147 with amendment 1, and DL-1772 to 1775, 1790 and 1794 to 1796 can be accepted, once N3's permission text is corrected, since an operator will follow it. T-0501 is then complete as a release condition, apart from the Stripe test-mode checks, full verify and the cross-provider review. N1, N2 and N4 may be a follow-up card, preferably before release.

## Checks of the role

Tenant isolation pass; roles pass; money movement controls pass; secrets pass (the test key is built at run time); input and transport pass; ledger pass (no new writer); logs pass (ids, reasons and codes). Dependencies: none added; `pnpm audit` not run.

## Runs

- `npx vitest run --project db --project unit apps/worker/src/ packages/connectors/stripe/src/ packages/outbox/src/`: 75 files, 447 tests passed.
- `npx vitest run --project api-db apps/api/src/ar/`: 14 files, 101 tests passed.
- Three own probes (N1, N2, stale again) and nine mutations: seven caught, two not (I4).
- Not checked: real Stripe, its documentation (blocked here), two real worker versions side by side, full verify.
- Probes and mutations were only in my own detached worktree, now removed. Nothing committed.
