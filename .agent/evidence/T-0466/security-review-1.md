# Security review: T-0466 (head bfc91bc0, base 7c45723a)

**Verdict: PASS.** No Medium or higher. Three Low, four Info.
Reviewer: independent claude reviewer, not the builder. This is not a cross-provider (codex) review.

## Findings

### L1 (Low): failures handled before this version is deployed are never flagged
`apps/worker/src/main.ts:151-153`
- The check runs once, when the failure's `ledger.entry.posted` event is delivered. Events already delivered are not run again.
- Scenarios: (a) a late match that exists today stays silent; (b) in a rolling deploy, an old worker without the handler completes the event, and the new one never sees it.
- Fix: run the handler's query once per tenant at release and look at any rows. A release note is enough if no live tenant has Stripe payouts yet.

### L2 (Low): `failed_on` is a UTC date, statement lines carry the bank's local date
`packages/connectors/stripe/src/payout-webhook.ts` (`failedOn`), `payout-late-match.ts:97`
- A failure at 20:00 UTC on 06/11 is recorded as 06/11, but in Sydney it is already 07/11. A deposit line dated 07/11 is on the local failure date, yet it is flagged.
- DL-1640 deliberately does not flag the failure date, because the money may have arrived and gone back that day. Here the message still says the deposit "cannot come from this payout".
- Following the advice is hard to undo: the 0112 guard, which also uses the UTC date, refuses to match the same line again.
- The error is one-sided for Australia: it can flag too much, not too little. The date convention predates this branch.
- Fix: soften the message ("is unlikely to come from this payout; check it before unmatching"), and card whether guard and handler should compare local dates.

### L3 (Low): the message is hard to act on
`payout-late-match.ts:58-66`
- It identifies the line by UUID and date. The bank screens do not display line ids, so DL-1717's statement that the id identifies the line on screen is wrong.
- It does not name the bank account, and it uses the internal label "GP-027".
- The Sync issue screen wraps it in generic Salesforce wording (`apps/web/src/sync/logic.ts` `explainError`): heading "Something went wrong while sending", with advice to tell whoever looks after the Salesforce connection. `PAYOUT_LATE_MATCH` has no entry there. The full message does appear below that. Other Stripe issues without their own entry have the same problem.
- Fix: add a heading and next step for this code. Name the bank account and the payout's journal entry number, and drop "GP-027". Neither is an amount or a description. T-0492 (screen marker) will help too.

### Info
- **I1** One entry can have only one active match (`bank_match_entry_active_uq`), so there is never more than one late line. The list in the message and DL-1717's split-line reasoning cover a case the database does not allow. Harmless.
- **I2** Every posting event now runs one more tenant transaction and writes one permanent `outbox_inbox` row. Acceptable; the event type filter comes before any query of the handler's own.
- **I3** If someone reverses the failure entry (GP-061), `stripe_payout_failure` stays, so a retry keeps failing while the match stands. The person has to ignore the issue.
- **I4** Handlers for one event run in order and stop at the first failure. Nothing else in the worker needs GP-061 posting events today, but a later handler on this topic would be blocked while an issue is open.

## Answers

**1. Wrong state without an issue**

| Case | Result |
|---|---|
| Match commits first | failure waits for the payout lock, then is flagged (builder's test, re-run) |
| Failure commits first | match refused by the 0112 guard (builder's test, re-run) |
| Unmatched, then matched again to the late line | refused, `bank_match_payout_failed` (probed) |
| Old match row switched back to `matched` by direct update | refused, `bank_match_unmatched_final` (probed) |
| Split lines | impossible: one active match per entry and per line |
| Failure posted by the nightly sweep | same posting function and outbox as the webhook (read; the bank test uses `via: 'sweep'`) |
| Payout and failure posted together | no earlier match can exist |
| Reversal of either entry | the match row is not changed by a reversal, so a late match is still flagged (read, not run); see I3 |
| Line on the failure date | not flagged, by decision DL-1640; a new match on that date is refused |

The one gap found is L1.

**2. Listening to every posting**
- Tenant scoping is sound: the handler runs in the event's tenant transaction under RLS, and its joins also match tenant.
- A forged event achieves nothing. I sent two events with the failure source type, one with a random entry id and one with another payout's GP-027 id: both completed with no issue. An issue needs a real `stripe_payout_failure` row, a match and a later line.
- Both production posting paths (API webhook, worker sweep) pass an outbox, and the webhook answers 503 without one. Only a caller that omits `posting` would skip the event; I found none outside tests.

**3. One issue per payout** (probed through the real outbox, one issue throughout)

| Step | Issue |
|---|---|
| Failure redelivered while the issue is ignored | stays ignored, no new issue |
| Retried before unmatching | same issue, open again, attempts 2 |
| Retried after unmatching | same issue, resolved |

A delivery that succeeds without the retry button leaves the issue open, because only `retried` issues are resolved. That is existing outbox behaviour.

**4. DL-1717, payout instead of payout and line**
No case is lost. A second late line cannot be matched later: the guard refuses it, and the unique index allows only one active match.

**5. Message**
It has no amounts, statement descriptions or raw error text; its parts are a payout id, a UUID and two dates. Usefulness: see L2 and L3.

**6. Overlap with T-0479**
None. `processDelivery` records the failure before `safeJobHandler` could act, so the issue still shows `StripePayoutLateMatch` / `PAYOUT_LATE_MATCH` (tested). The wrapper is present on this branch.

## What I ran
Detached worktree at bfc91bc0, local initdb PostgreSQL, since removed: both new test files, plus a copy of the worker test extended with my lifecycle, re-match and forged-event probe. 3 files, 10 tests passed.

## Not checked
- Full `verify.sh`, lint, typecheck, `pnpm audit`. I read the builder's mutation results but did not repeat them.
- By execution: reversal of either entry, the rolling-deploy case, the UTC date case, and a retry under a completed reconciliation.
- The Sync issue screen in a browser; I read the code that chooses its wording.
- Whether any live tenant already has a late match.
