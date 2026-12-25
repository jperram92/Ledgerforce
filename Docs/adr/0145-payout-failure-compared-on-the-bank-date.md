---
adr: 0145
title: "A failed Stripe payout is compared with statement lines on the bank's date: bank_account.statement_timezone (default Australia/Sydney), stripe_payout_failure.failed_at, and one function app.payout_failure_bank_date"
status: Accepted
date: 2026-12-25
author: claude
category: accounting
human_gate: yes (delegated, DL-0263) — accepted at merge, DL-1788
supersedes: ADR-0142 item 6 (the date the guard compares), in part
superseded_by: none
---

# ADR-0145: Payout failure compared on the bank's date

## Status

Accepted, 2026-12-25 (DL-1788; proposed the same day) (T-0496). Research RQ-0263; decisions DL-1752..DL-1754 and DL-1780; bank review
`.agent/evidence/T-0496/security-review-1.md` (PASS, five Low). Part of ADR-0142 item 6 is replaced:
the rule stays the same, but the date it compares changes. Migration 0120.

## Context and problem statement

Several places compare a failed payout with bank statement lines: ADR-0142 item 6 (the guard in
migrations 0112 and 0114), the late-match handler (DL-1716), the release query (DL-1730) and the
matcher (T-0436). They all used `stripe_payout_failure.failed_on`, which is Stripe's UTC date, never
before arrival. A statement line, however, carries the bank's own date. A failure at 20:00 UTC on
06/11 is already 07/11 in Sydney. So comparing a UTC date with a local date can be a day out:
- the guard refused a deposit dated the day before the local failure date;
- the handler flagged a deposit dated on the local failure date.

## Decision

1. **`app.bank_account.statement_timezone`** is the zone the bank dates its lines in.
   - NOT NULL, DEFAULT `'Australia/Sydney'`.
   - Only a region name that PostgreSQL knows is accepted, such as `Australia/Perth` (not UTC,
     localtime, Etc/… or posix/…).
   - lf_app may set it on insert but cannot update it.
   - **Sydney is a default, not a fact about every Australian bank.** The banks checked (NAB, ANZ,
     Macquarie) date in Sydney/Melbourne time. A bank that dates in Perth time needs its zone set,
     and until it is, the comparison for that bank is weaker than the old UTC rule for failures
     between about 13:00 and 16:00 UTC (bank review F1). Making the zone settable is T-0500, a
     release condition.
2. **`app.stripe_payout_failure.failed_at`** is the failure balance transaction's `created` time,
   written by the connector.
   - It is nullable: failures recorded earlier keep NULL.
   - A guard checks that `failed_on = greatest(UTC date of failed_at, arrival)`.
   - `failed_on` stays the GP-061 entry date, so no posting changes.
3. **`app.payout_failure_bank_date(failed_on, failed_at, arrival, bank_account)`** is the one
   definition of "the day the payout failed at this bank":
   - normally `greatest(arrival, date of failed_at in the account's zone)`;
   - `failed_on` when the instant is unknown, or when the bank account cannot be read.

   It is STABLE, SECURITY INVOKER, with search_path pinned and EXECUTE for lf_app. These callers use
   it, always with the line's (or the report's) own bank account:
   - the guard (redefined in 0120);
   - the late-match handler, for its condition and the date it reports;
   - the release query;
   - the matcher: both candidates, dismissal and accept;
   - the bank reconciliation report's "Payout failed on".
4. **The rules are unchanged; only the date is local:**
   - the guard refuses a line dated on or after the bank date, because the failure date counts as
     after (DL-1591);
   - the handler flags only a line dated after it (DL-1640).

   So, compared with the UTC rule in Sydney, a line dated the day before the local failure date is
   now allowed by the guard, and a line on the local failure date that was matched before the
   failure is no longer flagged.

## Consequences

- Failures recorded before 0120 behave exactly as before. Their message still says "(UTC)" and that
  the dates may differ by a day.
- A deposit on the local failure date that was matched before the failure arrived is no longer
  flagged. The rule treats that day as ambiguous on purpose (DL-1640).
- A bank account in a zone other than Sydney can only be set by the migration role until T-0500 is
  done.
- Deploy the migration before the connector that writes `failed_at`.

## Links

RQ-0263, ADR-0142, ADR-0138, DL-1591, DL-1640, DL-1716, DL-1730, DL-1752..DL-1754, DL-1780, T-0496,
T-0500, T-0492.
