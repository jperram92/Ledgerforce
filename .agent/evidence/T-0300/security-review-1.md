# Independent security review: T-0300 + T-0304 follow-ups (claude, 2026-12-06)

Branch `claude/loving-lovelace-nozqpk`, HEAD `c51d867` (merge of feat/T-0300-T-0304-security-followups),
diff reviewed: `git diff d719b7b c51d867`. Read-only review; nothing committed.

## Verdict: PASS. 0 blockers, 0 majors, 1 low, 4 info.

All prior findings are fixed and nothing regressed: r16 m-1..m-4 (T-0223) and re-review 2
LOW-1, LOW-2, INFO-1 (T-0289).

## Prior findings

| Finding | Verdict | Evidence |
|---|---|---|
| r16 m-1 link once | fixed | 0097 is a BEFORE UPDATE trigger, for every role. It refuses an UPDATE when `OLD.inbox_item_id IS NOT NULL` or `NEW.inbox_item_id IS NULL`, or when any of the other 6 columns change; the table has 7 columns, so all are covered (0093:20-31). lf_app cannot disable it: it is not the owner, and `session_replication_role` needs superuser. The ingest is compatible because it inserts unlinked and then links once in the same tx (sendgrid-inbound.ts:191-211). Test SS-PLAT-261 covers lf_app and a superuser re-pointing a receipt or rewriting its key. |
| r16 m-2 limits | fixed | `sharedInboundLimits` (inbound-body.ts:97-115) compares the effective limits (defaults merged in) and throws at startup if they differ. app.ts:327 uses the result. It merges the same way as `inboundWebhookBody`. Unit test inbound-limits.test.ts passes. |
| r16 m-3 /auth/me token | fixed (test) | security-notices-undeliverable.db.test.ts:260: an Owner token, with and without `security_notices.read`, gets 401 `unauthenticated` and no `attention` key. The session still gets the counts. auth.controller.ts changes only a comment, so the behaviour was already true and is now pinned. |
| r16 m-4 Salesforce link | fixed | `salesforceHref` (packages/shared/src/guards/salesforce-link.ts:20-35) is applied on the server (security-notice-visibility.ts:98) and again on the web (logic.ts `salesforceLink`, SecurityNoticesPage.tsx `SalesforceLink`). The probe results are below. |
| T-0289 LOW-1 SoD replay | fixed, safe | See the SoD analysis below. |
| T-0289 LOW-2 note filter | fixed, with a residual (LOW-A) | 0098 `app.note_holds_number` plus the shared TS twin. The guard body is byte-identical to 0096 apart from the note test (diffed; 68 lines each). |
| T-0289 INFO-1 lowercase id | fixed | security-notices.controller.ts: `id = rawId.toLowerCase()` after the UUID test. `noticeSubject` also returns `id.toLowerCase()`, which matches the `notice_id::text` compare in the 0096/0098 guard. |

## SoD `performedBy` (asked for close scrutiny)

- **Where the value comes from.** The only producer is `noticeSubject` (security-notices.controller.ts:101-128). It reads `a.acknowledged_by` through a LEFT JOIN on `app.security_notice_acknowledgement`, under RLS, in the request tx. A grep shows no other `performedBy` in apps/ or packages/. All 17 other `SubjectFrom`s (bills, payment batches, bank-detail changes, remittance, manual journals, period reopen, invoices, refunds, credit notes) return only `id`, `amount`, `createdBy` or `controlTaxOrEquity`. None spreads request input into the subject. For those routes `performedBy` is `undefined`, which is `!== userId`, so `checkSod` runs exactly as before (tenant.interceptor.ts:251-263). `userId` is non-null at that point because of the guard at line 251.
- **Can the actor set it to themselves on a first action?** No.
  - `acknowledged_by` is written only by the handler, from `this.authz.userId()`.
  - The table is UNIQUE per notice (0094:42-43), so there is at most one row and `rows[0]` is deterministic.
  - lf_app has SELECT and INSERT only, no UPDATE (0094:116).
  - If the actor already has the row, the handler writes nothing: the same note is a 200 replay, and a different note is ALREADY_ACKNOWLEDGED (security-notice-acknowledgement.ts:109-115).
  - On a first action no row exists, so the value is null and the check runs.
  - Two concurrent first requests both see null and both run the check.
  - A cross-tenant id gives no row under RLS.
- **Defence in depth.** Even if the interceptor were bypassed, the 0098 guard (unchanged from 0096) still refuses requester self-acknowledgement without a recorded small-team `sod_exception`.
- **Regression run.** 15 SoD-bearing api-db files passed (130 tests).
- **Residual.** See INFO-D: the contract is enforced only by convention.

## Salesforce host probe (tsx against the shared guard)

- **Refused:** `evil-salesforce.com`, `salesforce.com.evil.com`, trailing `.` and `..`, `%2e` host smuggling, `evil.com\@x.salesforce.com`, `x.salesforce.com@evil.com`, `#`/`?` suffix tricks, Cyrillic `ѕalesforce.com`, IPv6/IPv4, userinfo, non-default ports, http, `javascript:`, `data:`.
- **Accepted and normalised (correct):** uppercase, ideographic full stops `。`, fullwidth `ｃｏｍ`, `:443` (the default port is dropped), tabs and leading spaces (stripped by WHATWG), `x.salesforce.com\@evil.com`, which becomes the path `/@evil.com` on the Salesforce host.
- **Harmless edge:** `https://..salesforce.com/` is accepted (empty labels). It is still inside the Salesforce zone.

## Note filter (0098 / note-number.ts)

- **ReDoS.** Not exploitable. The separator class and the digit class are disjoint, and the quantifiers and lookbehinds are bounded. Adversarial inputs of 100k-120k characters took 4-17 ms in JS. The DB CHECK bounds `btrim(note)` to 1000 characters, and the module trims first.
- **NULL handling.** The function is STRICT, so a NULL note would give NULL and pass, but `note` is NOT NULL (0094:36).
- **PG/JS parity.** Covered by one shared case list, run through both in security-notice-acknowledgement.db.test.ts, which passed.

## Findings (ranked)

**LOW-A: the note filter misses common Unicode format characters and some separators.**
packages/shared/src/guards/note-number.ts:43 (`NOTE_INVISIBLES`) and 0098 `invisibles`.

Each of these still passes (verified with `noteHoldsNumber`):
- LRM/RLM U+200E/U+200F: `"Acct 12‎3456"`.
- Other unremoved format and combining characters: bidi controls U+202A-202E and U+2066-2069, U+180E, CGJ U+034F, variation selectors U+FE00-FE0F.
- Arabic separators U+066B/U+066C: `1٫2٫3٫4٫5٫6`.
- Comma and underscore: `12,345,678`, `0412_345_678`.
- Superscript and circled digits (category No): `¹²³⁴⁵⁶⁷⁸`, `①②…`.

Scenario: a Finance Admin pastes a phone number copied from an RTL UI, a Windows contact card or a CRM that wraps digits in bidi marks. Every reader of the list, including Auditors and API tokens, then sees it. ADR-0129 scopes the filter to accidental paste. LRM/RLM and bidi marks inside digit runs are a realistic accidental case; commas and superscripts are mostly deliberate.

Fix: remove the full Cf set listed above (both copies, same case list), and consider folding U+066B/U+066C and `,` `_` to separators. Without commas, amounts such as `12,345` would still pass, because only 5 digits.

**INFO-B: the Salesforce suffix allowlist is broad, and it is not applied where the token is sent.**
salesforce-link.ts:13-14; packages/connectors/salesforce/src/token-client.ts:139-147.
- `.force.com` includes customer-hosted legacy Sites and Experience Cloud hosts (`*.force.com`, `*.secure.force.com`).
- Anyone can get a Developer Edition at `*.my.salesforce.com`.

So a poisoned `instance_url` can still produce a link to attacker-controlled content on a Salesforce domain. The phishing surface is reduced, not removed. As r16 noted, the bigger exposure is that the connectors send the bearer token to `instance_url`, and token-client.ts accepts any `https://host[:port]`.

Recommendation: a follow-up card to apply `salesforceHref`-style host validation when the token response arrives, and optionally to narrow the allowlist to `.my.salesforce.com`, `.lightning.force.com` and legacy `<pod>.salesforce.com`.

**INFO-C: 0097 guards UPDATE only.**
0093:43 grants lf_app INSERT on every column, so an lf_app path can insert a receipt that is already linked to any same-company item, with a forged `received_at`. That is outside m-1's literal scope.

Fix: a BEFORE INSERT trigger that requires `inbox_item_id IS NULL` and, outside superuser, forces `received_at := clock_timestamp()`. The ingest already inserts unlinked, so it stays compatible.

**INFO-D: `performedBy` is a silent SoD bypass hook with no structural guard.**
sod.decorator.ts:21-29, tenant.interceptor.ts:255. It is safe today because only `noticeSubject` sets it, from a stored insert-only row. A future `SubjectFrom` could set it from request input, or from a row the actor can write before performing the step (for example a draft "approved_by"). That would skip `checkSod` and recording with no test failing.

Fix: make the opt-in explicit, e.g. `@SoD(step, subj, { replayBy: 'stored' })`, and have the interceptor ignore `performedBy` unless that option is declared. Add a unit test that lists which steps declare it.

**INFO-E: `pnpm audit --prod` reports 5 moderate advisories that predate this change.**
nodemailer x3 (packages/modules/email) and seroval x2 (apps/web via @tanstack/react-router). The lockfile is unchanged by this merge (same md5), and the only new package entry is the `./guards` export. I found no backlog card tracking these; they need one.

## Draft decision-log entries (report only)

- **DL-1268:** Independent security review of T-0300 + T-0304: PASS. r16 m-1..m-4 and T-0289 LOW-1/LOW-2/INFO-1 are fixed with no regressions. LOW-A and INFO-B..E go to a follow-up card.
- **DL-1269** (proposed): `SodSubject.performedBy` is honoured only on routes that opt in explicitly, and the value is read from a stored insert-only row (INFO-D).
- **DL-1270** (proposed): The acknowledgement-note filter removes all Unicode format characters (Cf) and folds the Arabic decimal and thousands separators (LOW-A). Salesforce `instance_url` host validation moves to token receipt (INFO-B).

## Commands run

```
git diff --stat d719b7b c51d867 ; git diff d719b7b c51d867 -- <src paths>
grep -rn performedBy apps packages ; grep SubjectFrom implementations
diff of guard body 0096 vs 0098 (awk extract)
npx tsx scratchpad/sf.ts   # salesforceHref probe
npx tsx scratchpad/nn.ts   # note filter ReDoS timing + bypass probe
npx vitest run --project unit --project web --project api-unit packages/shared/src/guards apps/web/src/notices/logic.test.ts apps/api/src/security/inbound-limits.test.ts   # 4 files, 21 passed
npx vitest run --project db packages/modules/email/src/security-notice-acknowledgement.db.test.ts packages/modules/email/src/security-notice-visibility.db.test.ts packages/db/src   # 19 files, 1204 passed
npx vitest run --project api-db apps/api/src/ap/sendgrid-inbound.db.test.ts apps/api/src/security-notices apps/api/src/sod   # 5 files, 66 passed
npx vitest run --project api-db payment-batches credit-notes invoices refunds manual-journals period-reopen remittance-account parties ap/bills   # 15 files, 130 passed
pnpm audit --prod   # 5 moderate, pre-existing
```
Local PostgreSQL was already running (pg_isready). dockerd was not started.
