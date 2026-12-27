# Independent review: T-0496 (failed payout compared on the bank's date)

- Reviewer: claude (independent security-reviewer sub-agent, not the builder)
- Scope: the branch's own commits, `git diff 17e83015 05ab904d` (merge-base with 2abf1a56)
- Date: 2026-12-24

## Verdict: **PASS** (5 Low, 4 Info; no Medium or higher)

The code does what it claims for a bank that dates in Sydney time. Two things to settle: the ADR record before merge (F2), and the zone check as a release condition (F1).

## Findings

### F1. Low, make it a release condition. The Sydney default is wrong for a bank that dates in Perth time, and there the new rule is weaker than the UTC rule
- Where: migration 0119, `statement_timezone ... DEFAULT 'Australia/Sydney'`. lf_app cannot update it, and no screen or API sets it.
- The claim "every account has an Australian BSB, and Australian banks date in Sydney time" (RQ-0263 S3 to S5) rests on NAB, ANZ and Macquarie. Bankwest, whose accounts the BSB check accepts, publishes its cut-off times in AWST ([Bankwest](https://bankwest.com.au/help/payments/payment-cut-off-times)). I found no source on how it dates statement lines, so this is an open question, not a proven error.
- Effect if a bank dates in Perth time, for a failure between 13:00 UTC (14:00 outside daylight saving) and 16:00 UTC. Reproduced with a failure at 14:30 UTC on 06/11 (22:30 on 06/11 in Perth):

| Case | Zone Perth (correct) | Zone Sydney (default) | Old UTC rule |
|---|---|---|---|
| Matched to the 07/11 line, then fails | flagged | **silent** | flagged |
| Fails, then match to the 06/11 line | refused | **allowed** | refused |

  The UTC column follows from the rule; I did not run it.
- Why Low: it needs such a bank, a 2 to 3 hour window and a wrong match. Nothing is posted, and the GP-061 stays an outstanding item.
- The company's own location does not matter: a Perth company with a Sydney-dated bank is handled correctly.
- Fix: a release condition, either T-0500, or a check for each tenant with Stripe payouts of how its bank dates lines, with the zone set by the migration role where needed. The date is worked out when read, so correcting the zone and running the release query finds earlier cases. Correct the RQ-0263 claim.

### F2. Low, settle before merge. The data-model change has no ADR, and ADR-0142 now describes the old rule
- There is no ADR-0145 on this branch or any fetched branch, and the card says `adr_required: false`. The change adds two columns and changes a recorded comparison rule. The `write-adr` skill and the decision-log header both require an ADR for a data-model change.
- ADR-0142 item 6 still says the guard refuses a line dated "on or after the payout's `failed_on`". That is no longer true for new failures.
- Fix: an ADR-0142 amendment (or ADR-0145) with the zone, the instant, the function and the F1 limit.

### F3. Low. Two documents say a match on the local failure date is now allowed; the guard still refuses it
- RQ-0263 conclusion 4: "a line on the local failure date is now allowed by the guard". SS-PLAT-543: "neither refused nor flagged".
- Actual behaviour, reproduced: failure at 20:00 UTC on 06/11 (07/11 in Sydney), then a match to the 07/11 line is refused `bank_match_payout_failed`. What became allowed is the line **one day before** the local date (06/11). Only the handler tolerates the same day.
- The code follows DL-1591 and DL-1640; the text is wrong. Correct the RQ and the register row. The migration header's motivation ("was refused and flagged") invites the same misreading.

### F4. Low. The bank reconciliation screen shows a different failure date from the Sync issue
- `apps/web/src/bank/FailedPayoutsRegion.tsx:30` prints "Payout failed on" with the UTC-based `failed_on`. For the same failure the Sync issue and the accept-suggestion refusal give the bank's date, which can be a day later.
- DL-1753 keeps it as the GP-061 entry date, which is right for the entry, but the label says when the payout failed.
- Fix: reword it (for example "Failure entry dated") or show the bank's date.

### F5. Low (test gap). No test holds the return-line candidate to the bank date
- I put the `stripe_payout_failure` candidate (its date and its window in `matching.ts`) back on `failed_on`: all 17 tests in `payout-bank-date.db.test.ts` still pass.
- The same change to the guard (4 failures), to accepting (1) and to the payout candidate (1) is caught. The builder's evidence covers dismissal and the handler.

### Info
- **I1.** T-0492 (not built) states its rule as `posted_on > failed_on`. It should name `app.payout_failure_bank_date`.
- **I2.** The zone check accepts odd names PostgreSQL lists, such as `localtime`, `posixrules` and `Factory`. `localtime` depends on the server. Only an insert or the migration role can set them; T-0500 should offer a short list.
- **I3.** The web text looks for "(UTC)" anywhere in the message, which includes the bank account's name. An account named "Ops (UTC)" would get the older, more cautious advice. Harmless.
- **I4.** DL-1752 to DL-1754 have no `ADR:` line, which the log format requires, and two of the three have no `Alternatives` line.

## Answers

**1. One function everywhere: yes, for every comparison.** The guard, the late-match handler (condition and message), the release query, the matcher's two candidates, dismissal and accepting all call it with the line's or run's own bank account. The Sync issue takes its date from the handler. I searched packages, apps and salesforce for other uses:
- the reconciliation report, its API and `FailedPayoutsRegion` show `failed_on` (F4) and compare nothing;
- the posting, its audit row and the 0108 and 0113 guards use it as the entry date, which is right;
- refund failures use their own table and are not part of this;
- I found no export that carries the date.

**2. Edges.** The function was right at all 8 instants tested around the October 2026 and April 2027 clock changes, under two session time zones. For a failure at 20:00 UTC on 06/11 (07/11 in Sydney), arrival 04/11:

| Line date | Failure first, then match | Match first, then failure |
|---|---|---|
| 05/11 | allowed | not run |
| 06/11 (day before) | allowed (UTC rule refused it) | silent |
| 07/11 (same day) | refused | silent (UTC rule flagged it) |
| 08/11 (day after) | refused | flagged |

- **Late matches missed:** for a Sydney-dated bank, the only newly silent case is a deposit on the local failure date matched before the failure arrived. The rule treats that day as ambiguous on purpose (DL-1640), but it is a real trade: it covers every failure from 13:00 or 14:00 UTC to midnight UTC. For other banks see F1.
- **Honest deposits blocked:** none newly blocked for Sydney. A deposit on the failure date is still refused after the failure, as before.
- **Failures recorded earlier** keep their date, rule and cautious message. The same holds for a failure recorded by an older worker during a rolling deploy.

**3. Migration: sound.**
- Additive and forward only. Upgrading a database that held a bank account and a payout failure rewrote neither table, left RLS and the policies as they were, and kept the old failure's date.
- The function is STABLE, SECURITY INVOKER, with a pinned search_path and EXECUTE for lf_app only. The trigger functions are pinned too.
- lf_app can insert the two new columns but not update them (42501).
- The replaced guard keeps its lock and error. The 0114 READ COMMITTED trigger is untouched.
- The upgrade test finds the migration by name, so renumbering to 0121 will not break it. The text "0119" in comments and database comments should be updated at merge.
- Deploy the migration before the new connector, which writes `failed_at`.

**4. Fixed zone.** Safe for any company whose bank dates in Sydney time, wherever the company is. Not safe for a Perth-dated bank. An overseas bank cannot be added today, because a BSB is required. Yes, it should be a release condition (F1).

**5. Decisions.**
- ADR-0145: not written, so there is nothing to accept (F2).
- DL-1752: accept once the ADR exists and the Sydney claim is limited as in F1.
- DL-1753: accept; F4 is the exception it should name.
- DL-1754: accept.
- Release conditions: F1 is new. The existing one, running the late-match query in every tenant with Stripe payouts, still applies and its text is updated.

## What I ran
In a detached worktree at 05ab904d with the local initdb harness (`LF_TEST_DB_MODE=local`):
- temporary probes: day-by-day matches in both orders for Sydney and Perth, clock changes, zone names, privileges, and an upgrade with an existing failure;
- four code changes, each restored (F5);
- bank, Stripe connector, bank API, web sync, RLS, search-path and upgrade tests: 37 files, 1475 tests passed, no timeouts.

The worktree is removed and nothing was committed.

## Not checked
- Full verify.sh, and the Playwright test (not re-run).
- How any bank actually dates its lines; the bank sources in RQ-0263 were not re-read.
- The merge itself: renumbering, and other migrations landing first.
- PostgreSQL 17 against 16 differences.
