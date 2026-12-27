---
id: RQ-0263
title: A failed Stripe payout's failure date in the bank's time zone, for the late-match check, the bank-match guard and the matcher
status: answered
opened: 2026-12-24
resolved: 2026-12-24
opened_by: claude
linked_tasks: [T-0496, T-0500]
linked_adrs: [ADR-0142, ADR-0145, ADR-0148]
superseded_by:
---

# RQ-0263 — Payout failure date in the bank's time zone

## Question

`app.stripe_payout_failure.failed_on` is `max(UTC date of the failure balance transaction's
created, the payout's arrival date)` (payout-webhook.ts). Statement lines carry the bank's own date.
A failure at 20:00 UTC on 06/11 is 07/11 in Sydney, so the 0112 guard refuses, and the late-match
handler flags, a deposit dated 07/11 that is on the local failure date (DL-1640: not flagged; the
money may have arrived and returned). T-0466 softened the message (DL-1729). This card makes the
comparison local.

- **Q1.** Which time zone applies: the bank account's, the company's, or the payout's arrival at the
  bank? What is stored today?
- **Q2.** How does Stripe date `arrival_date` and the failure?
- **Q3.** What is the smallest correct model, preferring a default derived from something the
  business already set?
- **Q4.** Where is `failed_on` compared with a line date? One shared function.
- **Q5.** What changes for failures already recorded? Is any match refused or allowed that was not
  before?

## Sources consulted

| # | Source | Date | Finding |
|---|---|---|---|
| S1 | Stripe Node SDK `types/Payouts.d.ts` (RQ-0241 S1) | 2026-12-13 | `arrival_date` (seconds): "Date that you can expect the payout to arrive in the bank". It is a calendar day sent as 00:00 UTC of that day (RQ-0241 Q4), so its UTC date is the bank-side day itself. |
| S2 | Stripe Node SDK `types/BalanceTransactions.d.ts` (RQ-0248 S4) | 2026-12-15 | A balance transaction's `created` is an instant (seconds since the epoch). The `payout_failure` transaction's `created` is when Stripe recorded the return. |
| S3 | NAB, "Cut-off times — single funds transfers"; NAB Connect "Daylight saving and public holidays" (nab.com.au) | 2026-12-24 | Cut-offs and statement dates are in Melbourne/Sydney local time and follow daylight saving (AEST/AEDT). A transfer between 9 pm and midnight, or midnight and 8 am, carries the next business day's statement date; a non-banking day's payment is dated the next business day. |
| S4 | ANZ, "Payment cut-off times (AUD)" (anz.com); Macquarie, "Payment cut-off times" (macquarie.com.au) | 2026-12-24 | ANZ: cut-offs "in the time zone of the geography, e.g. Australia = AEST/ADST (Melbourne/Sydney)". Macquarie: "all times … refer to Sydney time (AEST/AEDT)". |
| S5 | Migration 0013 `app.bank_account` | repo | Every bank account has an Australian BSB (`bsb ~ '^[0-9]{3}-[0-9]{3}$'`, NOT NULL): today every account is at an Australian bank. No time zone is stored on a bank account or company. |
| S6 | Migration 0021 `app.sod_settings.report_timezone` | repo | Tenant-wide, default `Australia/Sydney`, used for BAS and "today" (adjustment notes, BAS lodgement). It is the business's reporting zone, not its bank's: a Perth business reporting in `Australia/Perth` still banks with a bank that dates in Sydney time (S3, S4). |
| S7 | Xero, QuickBooks help centres | 2026-12-24 | Not reachable from this session (central.xero.com and quickbooks.intuit.com refused by the network policy). Not relied on. |

## Findings

- **F1 (Q2).** The arrival date is already a bank-side calendar day (S1); only the failure is an
  instant (S2). The failure's day at the bank is the date of that instant in the bank's zone,
  never before the arrival day (the money cannot return before it arrived; 0113 guard).
- **F2 (Q1).** The zone that dates a statement line is the bank's (S3, S4): Australian banks use
  Sydney/Melbourne time with daylight saving. The company's reporting zone (S6) is a different
  thing and may differ (Perth). The payout's arrival is a day, not a zone.
- **F3 (Q1).** Nothing stored today says which zone a bank uses. The instant of the failure is not
  stored either: only `failed_on` (a UTC date floored at arrival), which cannot be converted
  afterwards.
- **F4 (Q4).** `failed_on` is compared with a line date in: the 0112/0114 guard
  (`bank_match_payout_failure_guard`), the late-match handler (`payout-late-match.ts`), the release
  query (`release-conditions.md`), the matcher's payout candidates (`matching.ts`
  `payoutCandidates` → `matcher.ts` `line.postedOn >= c.failedOn`), stale-suggestion dismissal
  (`dismissStaleEntrySuggestions`) and `acceptSuggestion` (PAYOUT_FAILED). The failure candidate's
  own date (the return line) is also a bank date. The failed-payout pair region shows `failed_on`
  as the GP-061 entry's date (an accounting date, not compared with a line): unchanged.

## Conclusion

1. **Zone (Q1, Q3):** a new column `app.bank_account.statement_timezone` (IANA name, validated
   against `pg_timezone_names`), `NOT NULL DEFAULT 'Australia/Sydney'`. The default is derived from
   what the business already entered, the account's BSB: every account is at an Australian bank,
   and Australian banks date in Sydney/Melbourne time (S3, S4, S5). Not the tenant's report zone
   (S6, F2). No new question for the user. lf_app may set it on insert but has no UPDATE grant, so
   it cannot be changed later by the app; a setting on the bank account screen is needed only once
   a bank outside that zone can be added (card T-0500).
2. **Instant (Q2, Q3):** a new nullable column `app.stripe_payout_failure.failed_at` (the failure
   balance transaction's `created`), written by the connector. A guard checks it agrees with
   `failed_on` (`failed_on = greatest(UTC date of failed_at, arrival date)`).
3. **One function (Q4):** `app.payout_failure_bank_date(failed_on, failed_at, arrival_date,
   bank_account_id)` = `greatest(arrival_date, (failed_at AT TIME ZONE statement_timezone)::date)`,
   or `failed_on` when `failed_at` is NULL. Every place in F4 uses it, with the line's own bank
   account: the guard, the handler, the release query, the matcher's candidates, dismissal and
   accept. `failed_on` stays the GP-061 entry date (UTC, as GP-027/GP-028 date Stripe).
4. **Existing rows (Q5):** failures recorded before this change have no `failed_at`; for them the
   function returns `failed_on`, so nothing changes — no match is newly refused or allowed, and
   their message keeps "the dates may differ by a day". For new failures, east of UTC (Sydney) the
   bank date is the same as or one day after the UTC date: a line on the local failure date is
   now allowed by the guard and not flagged, where it was refused or flagged before. West of UTC
   it can be one day before (never before arrival): a line on that local day is now refused, and a
   line on the UTC date is now flagged. That is the correct direction: the failure did happen on
   that bank day.
5. **Message:** for a failure with `failed_at`, the message gives the bank date and zone and drops
   the "may differ by a day" hedge; it keeps "check the bank statement before you unmatch"
   (AC-3).

## Residual risks

- A bank that posts a late-evening return on the next business day (S3) dates the line after the
  local failure date: it is flagged, and the message tells the person to check the statement
  first. The rule is unchanged from DL-1591; only the date is local.
- Failures recorded before this change keep the UTC comparison until the release query is run and
  a person checks them.

## Addendum — 2026-12-25 (T-0496 bank review, DL-1780, ADR-0145)

The original text is kept above. Two corrections follow.

- **Conclusion 4 corrected (bank review F3).** For a new failure in Sydney, the guard **still
  refuses** a line dated on the local failure date, because the failure date counts as after
  (DL-1591). What became allowed is the line dated **the day before** the local failure date, which
  the UTC rule refused. The handler, which flags only lines dated after the failure date (DL-1640),
  no longer flags a line on the local failure date that was matched before the failure arrived.
  Reproduced by the reviewer for a failure at 20:00 UTC on 06/11 (07/11 in Sydney):
  - 06/11: allowed (was refused);
  - 07/11: refused, and not flagged when matched first;
  - 08/11: refused, and flagged.
- **Conclusion 1 limited (bank review F1).** Sydney is a **default**, not a fact about every
  Australian bank. S3 to S5 cover NAB, ANZ and Macquarie. Bankwest publishes its cut-off times in
  AWST, and no source was found on how it dates statement lines. For a bank that dates in Perth time,
  a failure between about 13:00 and 16:00 UTC is compared more weakly than under the UTC rule, as the
  reviewer reproduced:
  - a match to the next day's line made before the failure is not flagged;
  - after the failure, the same day's line is allowed.

  T-0500, a release condition, makes the zone settable. Until then the migration role can set it
  where a tenant's bank dates in another zone. Running the release query afterwards finds earlier
  cases, because the date is worked out when it is read.
- The zone check now accepts only region names, such as `Australia/Perth` (bank review I2).

## Addendum — 2026-12-25 (T-0500: the zone as a setting; card AC-1, AC-6)

The text above is kept. New questions: which banks date outside Sydney time, how a default is
chosen, and what a change may do to failures and matches already recorded.

| # | Source | Date | Finding |
|---|---|---|---|
| S8 | Bankwest, "What are the payment cut-off times?" (bankwest.com.au/support/payments/cut-off-times), as quoted by a web search on 2026-12-25 | 2026-12-25 | "Statements show a transaction on the next business day if it is made after 8pm AWST on a business day, or at any time on weekends or public holidays." Cut-offs are given in AWST. The page itself could not be fetched from this session: bankwest.com.au is outside the session's network allowlist. |
| S9 | AusPayNet bank codes, via Wikipedia "Bank state branch" and Wise/Revolut BSB pages | 2026-12-25 | The first two digits of a BSB name the institution (30 = Bankwest, BWA). The third digit is the branch's state. Bankwest BSBs such as 302-100 (Bankwest Sydney) begin with 30 whatever the state. |
| S10 | Migration 0013 (`bsb` NOT NULL, `^[0-9]{3}-[0-9]{3}$`); migration 0120 | repo | Every account is still at an Australian bank, so no overseas zone is needed yet. Existing accounts have Sydney. |
| S11 | Migrations 0112, 0114, 0120; `payout-late-match.ts` | repo | The guard runs on each new match (BEFORE INSERT on `bank_match`). The handler runs once per GP-061 event. Both read the zone when they run, and neither re-runs for matches or failures already recorded. |

Findings:
- **F5 (AC-6).** Bankwest states its statement cut-off in Perth time (S8): a transaction after 8 pm
  AWST is shown on the next business day. That points to Perth-dated statement lines, but no source
  says so outright. No other Perth-headquartered bank with its own BSB bank code was identified in the
  sources consulted. The big four and Macquarie date in Sydney/Melbourne time (S3, S4), whatever
  their branch's state.
- **F6 (default).** The company stores no state, and the branch's state does not decide the bank's
  zone (S9). The bank code does. So:
  - Bankwest (30) is suggested Perth, with one sentence on how to check it (compare a late-evening
    transaction on a statement);
  - every other bank is suggested Sydney, with the same check.
  - A suggestion nobody confirmed is stored as not confirmed.
- **F7 (AC-1, a change and what is already recorded).** Because the zone is read when the guard or
  the handler runs (S11), a change affects new matches and new failures only. Matches already made
  are not re-checked by anything. Without more, a change could:
  - leave a match that is now late unflagged (Sydney to Perth, reviewer case 1);
  - leave an open issue for a match that is no longer late.

  So the change itself finds those matches and raises them (ADR-0148 decision 4). The release query
  computes the date when it is read, so re-running it after zones are set lists earlier cases.

Conclusion (T-0500):
1. Suggest by bank code: Perth for Bankwest, Sydney otherwise. The person confirms when adding the
   account. The API stores an unsent zone as a suggestion, not confirmed. Existing accounts keep
   Sydney, not confirmed, with a notice for Bankwest.
2. Offer the seven Australian region zones only (bank review I2).
3. A change raises what it alters, in its own transaction, under one lock with the guard and the
   handler, and closes nothing (ADR-0148).
4. Re-run the release query (`Docs/process/release-conditions.md`) after the zones are confirmed.


### Correction — 2026-12-25 (T-0500 bank review 1 F1, F2, F8, F9; security review 1 F1; DL-1803, DL-1805)

The addendum above is kept; these points correct it.
- **F6 is corrected: no "late-evening transaction" check.** S8 says a Bankwest transaction after
  8 pm AWST is shown on the next business day, and S3 says NAB dates 9 pm to midnight as the next
  business day. A person following the check would see the next day's date, conclude the bank does
  not date in Perth time and confirm Sydney: the wrong answer, and statement lines usually carry no
  time at all. The screen now says: keep the suggestion unless the bank tells you otherwise; if
  unsure, ask the bank which time zone its statement dates use. Perth is also the stricter choice:
  its failure date is never later than Sydney's, so it flags and refuses at least as much.
- **A cut-off before midnight** (Bankwest 8 pm AWST, NAB 9 pm) means a line can be dated after its
  real day. For the late-match comparison the effect is an extra flag (the deposit looks later than
  it was), never a miss.
- **"Other banks date in Sydney or Melbourne time" is our assumption, not a finding.** Sources cover
  NAB, ANZ and Macquarie (S3, S4); the bank reviewer found Bank of Queensland cut-offs in AEST, which
  fits, and nothing usable for P&N Bank (Perth hours), Suncorp or BankSA. The text says "most
  Australian banks", marked as our assumption.
- **F7 is corrected: "earlier cases now appear" was too strong.** A match made after the failure was
  received, on the failure's own bank date, is refused by the guard but was flagged by nothing, so
  it could be made under one zone (Sydney) and stay invisible after a change to the right one
  (Perth). DL-1640 (as corrected by DL-1658) covers only a match made before the failure was
  received. The one rule is now `app.payout_match_late` (DL-1803): after the bank date, or on it
  and matched after the failure was received; the preview, the change, the handler and the release
  query use it, over one date formula with the arrival floor (`app.payout_failure_bank_date_in`).
