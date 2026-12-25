---
adr: 0148
title: "A bank account's statement time zone is a setting a person confirms; a change hides nothing and is ordered by one lock"
status: Proposed
date: 2026-12-25
author: claude
category: security
human_gate: yes (delegated, DL-0691) — independent bank and security review before acceptance
supersedes: ADR-0145 decision 1, the sentence "lf_app may set it on insert but cannot update it"
superseded_by: none
---

# ADR-0148: Bank statement time zone as a confirmed setting

## Status

Proposed, 2026-12-25 (T-0500). Research: RQ-0263 addendum of 2026-12-25 (T-0500). Decisions:
DL-1781, DL-1782. Migration `bank_account_statement_timezone_setting` (numbered 0121 on the branch; renumbered at merge). It amends ADR-0145 on one point: lf_app may now update the zone.
Everything else in ADR-0145 stands.

## Context and problem statement

ADR-0145 compares a failed payout with statement lines on the bank's date, using
`app.bank_account.statement_timezone` (default Sydney). The T-0496 bank review (F1) showed what
happens for a bank that dates its lines in Perth time while the account still has the Sydney default.
For failures between about 13:00 and 16:00 UTC:
- a late match goes silent;
- a match the guard should refuse is allowed.

Bankwest, whose BSBs the app accepts, states its statement cut-off in Perth time. A person must be
able to see, choose and confirm the zone. Changing it moves the dates that the guard and the
late-match check compare, so a change must not hide anything that has already happened.

## Decision

1. **Suggestion and confirmation.**
   - A new bank account gets a suggested zone, shown to the person with the reason:
     - Perth for a Bankwest BSB (bank code 30);
     - Sydney for every other bank.
   - The person confirms or changes it.
   - The API stores a zone that was not sent as the suggestion, marked "not confirmed"
     (`statement_timezone_set_by` NULL).
   - An account added before T-0500 keeps Sydney, not confirmed. No zone changes by itself.
   - The screen shows a notice on an unconfirmed account whose suggestion differs from its stored zone.
2. **Who may change it.** `settings.setup.manage` with a 300 s step-up and an Idempotency-Key, as for
   the ABA details (DL-0800). There is no second approver: it moves no money.
   - The choice is limited to the seven Australian region zones. The database still accepts any
     region name for the migration role.
3. **lf_app's grant is the zone column only.** `UPDATE (statement_timezone)`. The database:
   - takes the user from the transaction's `app.actor_user_id`, which must be a user of the row's
     tenant, and refuses an update without one;
   - writes `statement_timezone_set_by` and `statement_timezone_confirmed_at` itself;
   - writes one audit row for every update, whatever path made it.
4. **A change hides nothing.**
   - Before saving, the screen shows two counts:
     - the matches the new zone makes late;
     - the flagged matches (open late-match issue) it no longer calls late.
   - On saving, the change writes one outbox event per such payout, in its own transaction
     (`bank.account.statement_timezone_changed`). The Stripe late-match handler then:
     - raises a Sync issue for a match that became late, prefixed with the change;
     - raises a note for a flagged match that is no longer late, while the earlier issue is still open.
   - An open issue is never closed by a change.
5. **One lock.** The advisory lock `app.bank_account_zone_lock_key(tenant, account)` orders the
   readers of the zone against a change:
   - the change takes it EXCLUSIVE before it reads or writes;
   - the bank-match payout guard (after the payout lock) and the late-match handler take it SHARE
     before they read the zone.

   So a match or check in flight is seen by the change, and one that starts during a change reads
   the zone it commits. No path takes a row lock before this lock while holding it, so there is no
   cycle.

## Consequences

- Positive:
  - The reviewer's two Perth cases behave correctly once Perth is confirmed.
  - Nothing that happened under the old zone is lost.
  - Every change is attributable.
- Negative:
  - A change may raise two issues for one payout: the change's own, and the failure's, when that
    failure's handler had not yet run at the time of the change. Duplicates are preferred to a miss.
  - Every payout match briefly takes one more advisory lock.
- Limits:
  - Bankwest's statement dating is inferred from its published cut-off, not documented. That is why
    it is a suggestion the person checks, not a fact.

## Alternatives considered

- A second approver (SoD), as for supplier bank details. Rejected: it moves no money, and the
  change is audited and raises its consequences.
- Default from the company's state. Rejected: the company stores no state. The bank decides the
  zone, not the branch or the company: a Commonwealth Bank branch in Perth dates in Sydney time.
- Re-checking every match of the account in the worker after a change, instead of events written
  in the change's transaction. Rejected: it can run after a later change and miss the window.
- The bank account row lock instead of an advisory lock. Rejected: the guard runs inside match
  inserts that already hold other locks on that row (0114 I2), and a row lock there would bring
  back the deadlock that 0114 removed.
