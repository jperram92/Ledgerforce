---
id: RQ-0251
title: How the bank lines of a Stripe payout that failed after it was paid are reconciled - the return line, a never-arrived pair, and failed payouts as match candidates
status: resolved
opened: 2026-12-20
resolved: 2026-12-20
opened_by: claude
linked_tasks: [T-0436, T-0402, T-0403, T-0130, T-0060, T-0061]
linked_adrs: [ADR-0142, ADR-0141, ADR-0138]
superseded_by:
---

# RQ-0251 — Bank reconciliation of a failed Stripe payout

## Question

ADR-0142 posts a payout that fails after it was paid as GP-027 (Dr bank, arrival date) plus GP-061
(Cr bank, the `payout_failure` date). GP-061's last bullet leaves the bank reconciliation to T-0436:

- **Q1.** What does an Australian bank statement show for such a payout: the deposit and a return
  line, or nothing at all?
- **Q2.** When the statement shows a return line, how is it matched to GP-061, and on what evidence
  (amount, references, dates)? Exact automatic, or a suggestion?
- **Q3.** When the statement shows neither line, how do the GP-027 and GP-061 bank lines stop being
  outstanding book items? Automatically or by a person? What is recorded?
- **Q4.** A deposit line that arrives after the failure (the later payout that re-pays the returned
  net, or an unrelated deposit of the same amount) must not be offered the failed payout's GP-027
  entry (T-0060 exact matcher, T-0403 amount suggestions). What is the rule, and what happens to
  suggestions stored before the failure was known?
- **Q5.** Does any of this need a new posting (GP-062)?

## Sources consulted

| # | Source | Date | Finding |
|---|---|---|---|
| S1 | Stripe API reference, The Payout object (docs.stripe.com/api/payouts/object) and Stripe support "Bank accounts and payouts FAQ" (support.stripe.com/questions/bank-accounts-and-payouts-faq), via web search summary; RQ-0248 S1 (`stripe@19.1.0` types) | 2026-12-20 | "Some payouts that fail might initially show as `paid`, then change to `failed`" (within 5 business days). Funds are returned to Stripe, and it "can take up to 5 additional business days for your bank to return the payout and inform Stripe that it failed". Most returns are caused by wrong destination details, such as a closed account or a name mismatch. |
| S2 | Synder help "Stripe payout failure transactions and reconciliation" (synder.com/help/stripe-payout-failure-transactions-and-reconciliation/), via web search summary (synder.com not reachable from the sandbox) | 2026-12-20 | A failed payout is a bounced transfer: Stripe returns the funds and marks the payout failed. Synder records the failure as its own "payout failure" transaction, as a **transfer** in QuickBooks Online and Xero (per-transaction mode) or a journal entry (QBO summary mode) / bank transfer (Xero summary mode). Without the reversing entry a retried payout is double-counted. |
| S3 | Xero community answers about "Mark as Reconciled" and the Xero Central article "Reconcile an account transaction without an imported bank statement" (central.xero.com, title only; the article was not reachable), via web search summary | 2026-12-20 | Xero lets a person enable **Mark as Reconciled** on a bank account's Account Transactions tab and reconcile account transactions that have **no matching statement line**, singly or in bulk. Users warn it is only for transactions that will never arrive on an imported statement; marking one that later arrives breaks the reconciliation. It is a person's action, never automatic, and can be undone (Unreconcile). |
| S4 | QuickBooks community threads "Match reversed bank deposit" (quickbooks.intuit.com/learn-support/en-ca/banking/match-reversed-bank-deposit/00/563161), "Handling deposits after a bounced check is recorded", "Re: ACH payment reversal", via web search summary (quickbooks.intuit.com not reachable) | 2026-12-20 | When the bank shows a deposit and its reversal, QuickBooks records two transactions — the original deposit and a money-out reversal — and **matches each** to its own bank line; in the Reconcile window a deposit and its reversal that never hit the statement are both ticked and **net to zero**. |
| S5 | Odoo 17 documentation "Bank reconciliation" and "Payments / checks" (odoo.com/documentation/17.0/...), via web search summary (odoo.com not reachable) | 2026-12-20 | Odoo keeps payments on Outstanding Receipts / Outstanding Payments accounts until a bank transaction is matched; a bank line (positive or negative) is matched to existing journal items. Journal items that offset each other can be reconciled with each other without a bank line (manual reconcile of journal items), and a reconciliation can be reset. |
| S6 | Australian BECS Direct Entry returns — **prior knowledge, not fetched** (AusPayNet's BECS procedures were not looked up; recorded as unverified) | 2026-12-20 | A Direct Entry credit to a closed or invalid account is normally **not posted** to that account: the receiving institution returns the item to the sender, so the customer's statement shows **nothing**. When a credit was posted and then reversed (e.g. a name check after posting, or a recall), the statement shows the deposit and a later debit ("RETURN", "REVERSAL", "DISHONOUR") of the same amount, usually with the original description or trace. Both shapes must be handled. |
| S7 | Repository: `packages/modules/bank/src/matcher.ts` (T-0060, T-0403), `matching.ts` (T-0130 payout candidates by payout id, trace id, statement descriptor), `reconciliation.ts` (T-0061 outstanding book items), migrations 0056 (`bank_match`, one active match per line and per entry; `journal_entry` source), 0107 (suggestion guard to be widened by `CREATE OR REPLACE FUNCTION`), 0108/0109 (`app.stripe_payout_failure`: payout id, failure date, amount, GP-061 entry) | 2026-12-20 | A GP-061 entry nets `−amount` on the payout bank account's GL account, so the 0056 guard already accepts it as a `journal_entry` match for a line of `−amount`. `bank_match` needs a statement line, so a pair reconciled without one needs its own record. A CHECK cannot be widened forward-only (DL-0304); a guard function can. |

## Analysis and conclusion

- **Q1 — two statement shapes.** Both happen (S1, S6): the deposit never posts (closed account: the
  statement shows nothing) or it posts and is returned a few business days later by a debit of the
  same amount, usually carrying the original description, trace or descriptor. LedgerForce cannot
  know in advance which shape a bank uses; it handles both.
- **Q2 — the return line matches GP-061 as its journal entry.** A posted payout failure becomes a
  match candidate of kind `stripe_payout_failure`: its GP-061 entry, amount `−payout amount` (money
  out), dated the failure date, with the **payout's own references** (payout id, trace id, statement
  descriptor). The existing T-0060 rules apply unchanged: amount + whole-token reference + 14-day
  window + unique both ways is an automatic match (`auto_exact`); ambiguous ones are suggestions
  (basis `reference`); a reference-less line of exactly `−amount` in the window gets an `amount`
  suggestion, as a payout's deposit does (RQ-0244 Q2). The match is recorded as
  `source_kind = 'journal_entry'` (as T-0130), and a suggestion goes to the 0107 table with
  `source_kind = 'stripe_payout_failure'`, `source_id` = the `app.stripe_payout_failure` row; the
  0107 guard function is widened with `CREATE OR REPLACE FUNCTION` to check that this failure posted
  that entry. This is what QuickBooks does (S4: each of the two transactions matched to its own bank
  line) and how Odoo matches a negative bank line to a journal item (S5). The deposit line, dated
  before the failure, still matches GP-027 as before.
- **Q3 — a never-arrived pair is reconciled by a person, against each other.** No comparable system
  does this automatically: Xero's Mark as Reconciled and Odoo's manual reconcile of journal items are
  a person's actions, and QuickBooks has the person tick both lines in the Reconcile window (S3–S5).
  Doing it automatically would be wrong whenever the statement covering the arrival date has not
  been imported yet, or the deposit and return arrive on a later statement (S3's warning). So
  LedgerForce gives the person one action, **reconcile the failed payout's pair**: it records that
  the GP-027 and GP-061 entries offset each other on that bank account, with no statement line. It is
  refused unless both entries are posted, move this bank account's GL account by `+x` and `−x`, are
  that payout's own GP-027 and GP-061 entries, and neither has an active statement-line match. Once
  recorded, neither entry can be matched to a statement line (the database refuses it), and the
  reconciliation report leaves both out of the outstanding book items as at any date on or after the
  later of the two entry dates (before that date, the earlier entry is a genuine reconciling item).
  The record is a new tenant-owned table `app.bank_book_offset` (`source_kind` validated by a guard
  function, not a CHECK, so another offsetting pair kind can be added forward-only), with `status`
  and `unmatched_*` columns so an undo needs no schema change; the undo itself is follow-up work.
- **Q4 — a failed payout is no candidate for a line dated on or after its failure.** The payout's
  GP-027 entry stays a candidate (exact or `amount`) only for a deposit line dated **before** the
  failure date (the card: "unless the deposit is dated before the failure"); for a line dated on or
  after it, the funds can no longer arrive from this payout — the later re-payment is a payout of its
  own (GP-061 Balances). Suggestions stored before the failure was posted are dismissed by the next
  matching run, and accepting one is refused (`PAYOUT_FAILED`), so a stale suggestion cannot pair a
  later deposit with the failed payout. A payout or failure whose entries were reconciled as a pair
  (Q3) is no candidate at all.
- **Q5 — no new posting.** Matching and pair reconciliation write no journal: GP-027 and GP-061
  already put the bank at 0.00 (GP-061 Balances). No golden posting is created; GP-062 stays unused.

## Decision

DL-1590 (return line matched to GP-061), DL-1591 (failed payouts excluded from candidates for lines
on or after the failure; stale suggestions), DL-1592 (never-arrived pair reconciled by a person in
`app.bank_book_offset`; no golden), DL-1593 (scope, migration number, follow-ups T-0446/T-0447).
The new table is a data-model change (design §10.6): recorded as ADR-0142 amendment 1 (ADR-0142's
Consequences already name this follow-up; no ADR number was reserved for this card). No accounting
treatment changes and no dependency is added.
