# T-0487 security re-review 2 (32b629c6)

# Re-review 2 (head 32b629c6)

**Verdict: PASS.** K-1 and L-5 to L-10 are fixed; K-2 is fixed except for one redundant lock. Three Low items remain; none needs another round.
In my probes no path sent a replaced account, a changed tax invoice or a second email.

## Remaining (complete list)
- **R-1 Low.** A review's PDF request fails REVIEW_OUTDATED, the detail is changed back, and someone sets that Sync issue
  to "ignored" (probed). The invoice is then pending again: both decisions refused, email held, reminders off, no open
  issue. By code the same follows from ignoring any other failure of that request. The way out is to retry the ignored
  issue (0030 allows ignored to retried), but the page only says to wait. Fix: treat an ignored issue as not pending, or
  name the retry on the page. Card it.
- **R-2 Low (tests).** Two mutations survive. (a) Removing only `lf.invoice_email`: the open-item lock also serialises
  the sends, so nothing changes for an invoice with an AR open item. (b) Offering the payment link in the plain
  (no-snapshot) body when nothing is owed: the code is right, no test covers it.
- **R-3 Low.** The decision is bound only to "sends or not". If the Billing To address changes between page and click,
  the email goes to the new address, not the masked one shown. That is the customer's current contact, so it is not a
  disclosure by itself. By reading, not run.
- Info: the attached PDF of a paid invoice still prints its payment details (document of record); text and HTML say
  nothing is owed. A held legacy PDF cannot be reissued without also sending the email; the page says so.
- Info: 0119 is also the number of different migrations on origin/feat/T-0464-entered-bas and
  origin/feat/T-0496-payout-local-dates. Later merges must renumber.

## Checks
1. **K-1 pass.** Paid and credited, before and after the review, and paid with no review: 1 email each. Text and HTML say
   "Nothing is owed on this invoice, so there is nothing to pay." In the paid and credited review cases a search found no
   "How to pay", BSB, account number, link, "Amount due" or "paid". Part paid and part credited state the right balance.
2. **K-2.** Open-item lock removed alone: now caught, including a payment during a send. Per-invoice lock: see R-2.
3. **L-5 pass:** after a reversed payment the invoice is not held and 1 reminder is queued. **L-6 pass:** both directions
   refused with EMAIL_CHANGED. **L-7 pass:** a download first sends 0 emails, the review's own request then sends 1.
   **L-8 pass** except R-1; old and new request both run: 1 email, version 2. **L-9 pass:** the third person sees the
   first mismatch. **L-10 pass:** `no_recipient`, `sends: false`.
4. **Held email always sent.** I found no second email: 4 parallel deliveries sent 1, and a later stored event sent none.
   It is sent only after a person's `reissue` decision, for an invoice whose email was already held, and the page says so first.
5. **ADRs: yes.** I have no objection to accepting ADR-0143 amendment 4 and ADR-0136 amendment 7, with their re-review 1
   additions. **Release condition: yes**, T-0487 is complete apart from verify.sh and the cross-provider review, with R-1 carded.

Runs: 36 files / 1471 tests passed (with the 0118 upgrade and RLS suites); tsc and eslint clean; Playwright invoice-pdf
41 passed. Mutations: 33, of which my original 18 all caught; of 15 others 13 caught, 2 survive (R-2).
Not run: verify.sh, pnpm audit, a deadlock stress test. Files: agent-a195d56d2ff3541de/ (probe3.db.test.ts, probe3.out, mut3.py, mut3.out).
