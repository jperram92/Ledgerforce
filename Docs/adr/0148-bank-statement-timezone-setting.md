---
adr: 0148
title: "A bank account's statement time zone is a setting a person confirms; a change hides nothing and is ordered by one lock"
status: Accepted
date: 2026-12-25
author: claude
category: security
human_gate: yes (delegated, DL-0691) — independent bank and security review before acceptance
supersedes: ADR-0145 decision 1, the sentence "lf_app may set it on insert but cannot update it"
superseded_by: none
---

# ADR-0148: Bank statement time zone as a confirmed setting

## Status

Accepted, 2026-12-27 (DL-1825; proposed 2026-12-25) (T-0500). The independent security and bank re-reviews
passed (`.agent/evidence/T-0500/security-review-2.md`, `bank-review-2.md`); their Low findings are fixed. Research: RQ-0263 addendum of 2026-12-25 (T-0500). Decisions:
DL-1781, DL-1782; corrected after the first bank and security reviews (evidence
`.agent/evidence/T-0500/bank-review-1.md`, `security-review-1.md`) by DL-1803 to DL-1806, which
changed decisions 1 to 5 below. Migration `bank_account_statement_timezone_setting` (0121). It amends ADR-0145 on one point: lf_app may now update the zone.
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
     - Sydney for every other bank. "Most Australian banks date in Sydney or Melbourne time" is our
       assumption from the banks checked (NAB, ANZ, Macquarie, Bank of Queensland), not a fact.
   - The person keeps the suggestion unless the bank says otherwise; if unsure, they ask the bank
     which time zone its statement dates use. There is no "check a late-evening transaction" test:
     with a cut-off before midnight (Bankwest 8 pm AWST, NAB 9 pm) that transaction carries the
     next day's date, so the test gives the wrong answer (bank review F1, DL-1805). Perth is also
     the stricter choice: its failure date is never later than Sydney's.
   - The person confirms or changes it.
   - The API stores a zone that was not sent as the suggestion, marked "not confirmed"
     (`statement_timezone_set_by` NULL).
   - An account added before T-0500 keeps Sydney, not confirmed. No zone changes by itself.
   - A notice shows on an unconfirmed account whose suggestion differs from its stored zone: on
     Settings > Bank accounts, and once per page where people match and reconcile that account
     (bank review F4). A read-only release query lists every unconfirmed account, archived ones
     too; Bankwest accounts are confirmed before go-live (release conditions).
   - An archived account's zone may still be corrected: its old matches are still judged by it, in
     the late-match check and the release query (DL-1805).
2. **Who may change it.** `settings.setup.manage` with a 300 s step-up and an Idempotency-Key, as for
   the ABA details (DL-0800). There is no second approver: it moves no money, and with the rule of
   decision 4 a change cannot be used to keep a match the guard refuses out of sight.
   - The request names the zone the person's preview was made from; the change is refused (409
     ZONE_CHANGED) when the stored zone is no longer that one, so a late replay of an old request is
     refused while the zone differs from that preview (security review I3). The check compares the
     zone only: a replay made after the zone was set back to the previewed one is applied, with a
     fresh step-up, audited, and with its effects raised like any change (security re-review 2 N1,
     DL-1816). The screen says so in plain words and asks for the new preview (bank re-review 2 R3).
   - The choice is limited to the seven Australian region zones. The database still accepts any
     region name for the migration role.
3. **lf_app's grant is the zone column only.** `UPDATE (statement_timezone)`. The database:
   - takes the user from the transaction's `app.actor_user_id`, which must be an active user of the
     row's tenant, and refuses an update without one. Over HTTP it is always the signed-in user;
     direct SQL as lf_app can name any active user of the tenant, so "attributable" holds with that
     limit (security review I1). A direct SQL update is audited but writes no events and takes no
     zone lock; the nightly recheck (decision 4) and the release query find what it altered (I2);
   - writes `statement_timezone_set_by` and `statement_timezone_confirmed_at` itself;
   - writes one audit row for every update, whatever path made it.
4. **A change hides nothing.**
   - One rule says when a failed payout's match is late, in the database
     (`app.payout_match_late`, over `app.payout_failure_bank_date_in`, DL-1803), and the preview, the
     change, the late-match handler and the release query all use it: the matched line is dated
     after the failure's bank date, or on that date and the match was made after the failure was
     received. The second part is a match the guard refuses; it can only exist because it was made
     under another zone (security review F1, bank review F2). A match made before the failure was
     received, on the failure's date, is not late: the money may have arrived and returned
     (DL-1640, DL-1658). The arrival-date floor is part of the one date formula (bank review F9).
   - Before saving, the screen shows two counts:
     - the matches the new zone makes late;
     - the flagged matches (open late-match issue) it no longer calls late.
   - On saving, the change writes one outbox event per such payout, in its own transaction
     (`bank.account.statement_timezone_changed`). The Stripe late-match handler then:
     - raises a Sync issue for a match that became late, prefixed with the change;
     - raises a note for a flagged match that is no longer late, while the earlier issue is still open.
   - An open issue is never closed by a change.
   - The issue says what to do, in the order a person decides (bank re-review 2 R2, DL-1816): is the
     line this payout? If so, keep the match and ignore the issue with a note (a same-day line can
     be right: the money arrived and went back). If not, and a completed bank reconciliation covers
     the line, it cannot be unmatched, because no product path reopens one (card T-0514); the
     failure entry (GP-061) already cancelled the payout, so only a deposit entry missing from the
     books is recorded, in an open period, and nothing else is posted; then the issue is ignored
     with a note. Otherwise the line is unmatched (a locked period is reopened first) and matched
     to the right entry. The message keeps this advice whole within the 1,000 characters an issue
     keeps; long names shorten the facts before it (security re-review 2 N3, bank R1).
   - Recoverable when an event is lost: the outbox counts an event without a handler as delivered,
     so a worker older than the topic drops the change's events (security review F3). The release
     deploys the worker before the API (Docs/ops/install.md, release conditions), and the nightly
     payout sweep rechecks, also on a night its sweep fails (security re-review 2 L2): a late match
     by the rule with no late-match issue (in any status) created after that match was made and the
     account's zone was last confirmed gets a `stripe.payout.late_match_recheck` event, at most one
     per payout a night, which the handler raises (DL-1806, DL-1816). An older issue about another
     line, or from before a later confirmation, does not silence it (security re-review 2 L1).
   - The match time that the rule compares is taken by the guard after the payout and zone locks,
     so its order against the failure's `received_at` is the order of the commits, and a payout
     match cannot be backdated by direct SQL (security re-review 2 L3, N2; DL-1816).
5. **One lock, one order.** The advisory lock `app.bank_account_zone_lock_key(tenant, account)`
   orders the readers of the zone against a change:
   - the change locks the bank account row (FOR NO KEY UPDATE) first, then takes this lock
     EXCLUSIVE, then reads;
   - the bank-match payout guard (after the payout lock) and the late-match handler take it SHARE
     before they read the zone.

   So a match or check in flight is seen by the change, and one that starts during a change reads
   the zone it commits. Order: an account row lock always comes before this lock. The matching run
   locks the account row and then reaches the guard; the change does the same. A first version
   took this lock before the row in the change, and a change against a matching run deadlocked
   (40P01, security review F2); a test with two real sessions now runs both to commit.

## Consequences

- Positive:
  - The reviewer's two Perth cases behave correctly once Perth is confirmed.
  - Nothing that happened under the old zone is lost.
  - Every change is attributable, to an active user of the tenant (decision 3).
- Negative:
  - A change may raise two issues for one payout: the change's own, and the failure's, when that
    failure's handler had not yet run at the time of the change. Changing away and back while the
    first issue is still open raises another late-match issue for the same match (bank review I1).
    Duplicates are preferred to a miss.
  - A late match whose handler has not run yet is not counted by the preview as "no longer late";
    the handler then reads the confirmed zone and stays silent, which is right (bank review I2).
  - The preview takes no lock, so its counts can differ from the save's if a match or failure lands
    in between; the saved message uses the save's own counts (bank review I3).
  - The nightly recheck runs in the payout owner's company, the only one with Stripe payouts
    (DL-1486). A worker without the outbox (no document outbox configured) does not recheck.
  - Every payout match briefly takes one more advisory lock.
- Limits:
  - A confirmation of the zone (through the app or direct SQL) raises an already ignored late match
    once more through the nightly recheck: a confirmation is a new decision about the dates, and a
    repeat is preferred to a miss (DL-1816).
  - A non-payout match keeps the time it is given; the rule concerns payout matches only.
  - A completed bank reconciliation cannot be reopened (T-0514); release conditions list it as a
    known limit.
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
