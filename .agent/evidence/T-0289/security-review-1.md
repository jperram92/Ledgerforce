# Security review — T-0289 / ADR-0129 (acknowledging no-recipient security notices)

- Reviewer: claude (security-reviewer role, independent of the build session), 2026-11-30
- Branch / commit: `claude/loving-lovelace-nozqpk` @ `06f3cdb` (diff vs `258da88`)
- Mode: read-only on product code; nothing committed.

## Verdict: FAIL — 0 blockers, 1 major, 4 minor

The tenant isolation, append-only enforcement, token-scope exclusion, permission-catalogue rewrite,
replay semantics, CSRF, XSS and `/auth/me` scoping all pass. The one major finding is that the
small-team exception does less than the precedent it cites. ADR-0129 and RQ-0211 say "as 0071",
and RQ-0211 S3 records that 0071 needs small-team mode **and a recorded SoD exception**. The guard
in 0094 checks only `small_team_mode`. So when small-team mode is on, the requester can silence
the alert about their own change without leaving an SoD exception, and the exception will not
appear on the weekly review report. Design §6.5 (line 462) says "weakened visibly, never silently".
The fix is small. I recommend confirming ADR-0129's acceptance only after it lands, or recording
the follow-up as a condition.

## Findings

### MAJOR-1: A self-acknowledgement in small-team mode leaves no SoD exception, so it is not on the review report

- Where: `packages/db/migrations/0094_platform_security_notice_acknowledgement.sql:91-99`
  (`IF NEW.acknowledged_by = requester THEN … IF NOT coalesce(small_team, false) THEN RAISE`).
  Compare `0071_ar_remittance_account.sql:138-143` and `0025_parties_bank_detail_change.sql:259-264`,
  which require `small_team_mode` **AND** `EXISTS app.sod_exception(rule, step, subject, actor)`.
  ADR text: `Docs/adr/0129-acknowledge-no-recipient-security-notices.md:63` ("as 0071").
  Test that accepts the weaker behaviour: `packages/modules/email/src/security-notice-acknowledgement.db.test.ts:300`.
- Failure scenario A (two-person tenant with small-team mode on, which design line 424 offers
  for fewer than 3 users): Finance Admin F asks for a supplier bank-detail change, and Owner O is
  deceived into verifying it. The notice had no recipient, so the shell alert shows for both. F
  acknowledges it ("phoned supplier, confirmed"). The guard allows it because small-team mode is
  on. The alert goes away for O. The only traces are the audit row and the acknowledgement row,
  shown under the notice. No `sod_exception` row is written, so the act is not on the weekly SoD
  exception report that the owner must acknowledge (design §6.5). The control is weakened silently.
- Failure scenario B (toggle): an Owner who asked for the change switches small-team mode on
  (`settings.sod.manage`, no step-up: `apps/api/src/sod/sod.controller.ts:123,191`), acknowledges,
  then switches it off. The guard reads only the latest `sod_settings` row when the acknowledgement
  is made. Nothing ties the acknowledgement to an exception record, so a reviewer has to match the
  `sod_settings` history against the acknowledgement times by hand.
- Fix (choose one, then record it in the ADR):
  (a) Make it match 0025/0071. Add rule `SOD_SECURITY_NOTICE_SELF_ACK` (`smallTeamException: true`)
  and have the route write the `app.sod_exception` row in the same transaction. The guard then
  needs `small_team_mode AND EXISTS sod_exception(rule='SOD_SECURITY_NOTICE_SELF_ACK', subject=notice id, actor=acknowledged_by)`.
  The SoD engine compares steps on the same subject, and this conflict crosses subjects
  (`bank_detail_change.request` / `remittance_change.request` against an acknowledgement of a
  notice), so the controller writes the exception directly, as ADR-0026 small-team exceptions are
  shaped. A DEFERRED constraint trigger is not needed if the exception is inserted before the
  acknowledgement.
  (b) Or make it `smallTeamException: false`, as `SOD_REFUND_RESEND_SELF_CONFIRM` is, and accept
  that a sole administrator's own change keeps alerting until another person confirms it. This
  matches the ADR's own driver ("the person behind a fraudulent change must not be able to make it
  alone").
  Either way, add a test where small-team mode is on with no exception row and the
  acknowledgement is refused (for (a)).

### MINOR-1: The free-text note gets around the last-3-digits masking

- Where: `0094…sql` `note` CHECK (length only). The note is returned to every
  `security_notices.read` holder (`apps/api/src/security-notices/security-notices.controller.ts`
  `noRecipientView` → `acknowledgement.note`; `security-notice-visibility.ts:79-85`) and copied
  into the audit log (`security-notices.controller.ts:211-214`, `after.note`).
- Scenario: an administrator writes "Called Jo on 02 9xxx xxxx, confirmed BSB 062-000 acct
  12345678". The full account number and phone number can then be read by the Auditor role
  (§6.4 "every read"), by any API token scoped `security_notices.read` (that scope is still
  token-grantable), and by audit-log readers. Masking (last 3 digits) is bypassed by free text.
- Fix: add a hint at the UI field ("don't include account numbers"). Server-side, refuse or mask
  runs of 6 or more digits in `note`, or at least drop `note` from the audit `after` (keep a
  hash or length).

### MINOR-2: No tests for a revoked role or an inactive acknowledger

- Where: the guard at `0094…sql:84-90` checks `r.revoked_at IS NULL AND u.status = 'active'`. The
  db test (`security-notice-acknowledgement.db.test.ts:266,281`) only covers an Accountant and a
  role-less direct insert.
- Scenario: a later rewrite of the guard drops `revoked_at IS NULL` or `u.status = 'active'`, and
  no test fails, so an offboarded Finance Admin with a live session could silence alerts.
- Fix: add two cases, one with a revoked `finance_admin` role and one with a suspended user that
  still has the role.

### MINOR-3: Role-change race is accepted without saying so

- Where: `0094…sql:84-90` reads `app.user_role` without a lock.
- Scenario: under READ COMMITTED, an Owner revokes F's Finance Admin role while F's acknowledgement
  is in flight. If the acknowledgement's guard ran before the revoke committed, it commits too.
  The window is milliseconds and both acts are audited. The precedent (0021
  `sod_exception_ack`, `user_may_manage_sod`) has the same window. This is acceptable, but
  ADR-0129 should say so. Optionally use `FOR SHARE OF r`, which conflicts with the revoke's
  `UPDATE` and serialises the two.

### MINOR-4: An owner can get around any SoD rule with a second user they control (general, not new)

- Scenario: an Owner who asked for the change invites a second user with an email they control,
  gives it `finance_admin`, and acknowledges as that user. The guard cannot catch this, and it is
  the same for every SoD rule in the product. Mitigation: invites and role grants are audited.
  `users.manage` and `users.roles.assign` are not token scopes, and neither is step-up.
- Recommendation (not for this task): put a recent user invite or role grant on the same weekly
  review report. Out of scope for T-0289.

## Checklist (role file checks 1–8 plus the caller's items)

| # | Check | Verdict | Evidence |
|---|---|---|---|
| 1 | New table has `tenant_id`, RLS ENABLE + FORCE, `tenant_isolation` policy USING + WITH CHECK | pass | `0094…sql:110-115` |
| 1b | Cross-tenant suite covers the table (select, insert, update, delete) | pass | `packages/db/src/testing/cross-tenant.ts:501,876`; `rls.db.test.ts` 1065/1065 green; module test `:336` (sees, counts, acknowledges nothing of the other tenant) |
| 1c | Cross-tenant insert: the guard returns early when the tenant differs and RLS WITH CHECK refuses it with 42501; composite tenant FKs on the notice and user | pass | `0094…sql:62-64`, FKs `:41-43` |
| 2 | lf_app grants: SELECT and INSERT only, with no UPDATE or DELETE grant | pass | `0094…sql:116` |
| 6 | Append-only: BEFORE UPDATE OR DELETE → `app.sod_never_changed`; no update or delete path in the module or API | pass | `0094…sql:108-109`; test `:320`; module only inserts or does nothing on conflict |
| 6b | No ledger writes | pass | the diff touches no `journal_*`, `account_balance`, `subledger_entry` or `allocation` |
| 3 | Insert guard: recipient notices refused | pass | `0094…sql:78-81` (`IS DISTINCT FROM 'no_recipient'`, so a missing notice is also refused); module pre-check too |
| 3b | Insert guard: only an active Owner or Finance Admin with an unrevoked role | pass (test gap MINOR-2) | `0094…sql:82-90` |
| 3c | Insert guard: the requester is refused unless in small-team mode | **fail** (MAJOR-1) | `0094…sql:91-99`: no `sod_exception` requirement, unlike 0025/0071 |
| 3d | `acknowledged_at` comes from the DB clock, and lf_app cannot set it | pass | `0094…sql:59-61`; test `:281` |
| 3e | `acknowledged_by` comes from the session principal, not the body | pass | controller `authz.userId()`; no DB binding to the session user, but the same holds for every SoD table (no `current_setting('app.user_id')` anywhere in migrations) |
| 3f | Concurrency on the notice: `FOR SHARE OF n` in the guard and module, plus UNIQUE per notice and `ON CONFLICT DO NOTHING`, then re-read | pass | `0094…sql:70,76`; module `acknowledgeSecurityNotice` |
| P | `security_notices.acknowledge` is never a token scope | pass | `0094…sql` `token_scope_allowed` now includes it; `catalogue.ts:365` `TOKEN_FORBIDDEN_SCOPES`; api-db test SS-PLAT-249; rbac matrix 76/76 |
| P2 | `permission_known` rewrite keeps every earlier entry | pass | Compared entry by entry with `0089_ap_payment_batch_cancel.sql` (latest earlier definition): all 0089 entries are present and only `security_notices.acknowledge` is added. The `token_scope_allowed` deny list keeps all 12 of 0089's entries and adds 1. |
| I | Idempotency and replay: can a different user replay someone else's key? | pass | Key required, not stored, idempotent by state. Replay (200) only if `byUserId === acknowledgedBy && note === trimmed note`; anyone else gets 409 `ALREADY_ACKNOWLEDGED`. The race loser follows the same rule. A different user cannot "replay" another user's act. |
| A | Audit entry | pass (see MINOR-1 on note content) | `security-notices.controller.ts:211-214`, `entityType security_notice_acknowledgement`, interceptor-written |
| 5 | CSRF | pass | global `apps/api/src/security/csrf.ts` (Sec-Fetch-Site / Origin) covers every unsafe method with a session cookie; tokens cannot hold the permission |
| 5b | Rate limiting / webhooks | n/a | no new public or unauthenticated surface |
| S | No step-up | pass (accepted with reasoning) | See "Step-up" below. |
| X | Note injection / XSS in web | pass | `SecurityNoticesPage.tsx:308` renders `{n.acknowledgement.note}` as a React text node; no `dangerouslySetInnerHTML`; `salesforce_account_url` href unchanged by this task (T-0300/DL-1213 cover it). The note goes to the API as JSON, and SQL uses parameter binding (Kysely). |
| M | `/auth/me` leakage | pass | `auth.controller.ts`: both counts only when effective permissions include `security_notices.read`, and each key only when above zero; counts run under RLS in the session tenant. Only counts are returned, never notice details. |
| 4 | Secrets in diff, fixtures, logs, screenshots | pass | nothing sensitive in the diff; evidence screenshots use fixture names; no `.env*` touched |
| 7 | Dependencies | pass | no `package.json` changes; `pnpm audit --prod`: 5 moderate, all existing transitive advisories, none added by this diff |
| 8 | Logs structured, PII redacted | pass (MINOR-1 is about the audit and API payload, not the app logs) | no body logging in `main.ts`/`app.ts`/`security.ts` |
| Q | Visibility query join | pass (info) | `security-notice-visibility.ts:82-85` joins the acknowledgement without `a.tenant_id = n.tenant_id`. It is safe because FORCE RLS limits both relations to the session tenant. Adding the tenant predicate would be defence in depth and lets the join use the UNIQUE `(tenant_id, …)` indexes. |

### Step-up (asked explicitly)

I agree with ADR-0129 option 3 / RQ-0211 F5 that step-up is not required, for these reasons:

- The acts this follows (bank-detail change request and verify, remittance change request and
  approve) are already step-up (`bank-detail-changes.controller.ts:146,202`,
  `remittance-account.controller.ts:148,180`). An attacker with only a stolen session cookie (no
  MFA) cannot make the change, so there is nothing for them to silence.
- An attacker who can pass MFA once (for example a real-time phishing proxy) would pass step-up
  on the acknowledgement as well, so step-up adds little here. The control that matters is the
  requester ≠ acknowledger rule, which is why MAJOR-1 matters.
- ADR-0116 and ADR-0027 keep step-up for acts that move money or change bank details, periods or
  tokens. This acknowledgement does none of these, and the notice and its acknowledgement stay
  listed with who, when and how.
- Residual risk: a hijacked session of a **second** administrator (no MFA) could silence the alert
  for a change made by a first, MFA-capable attacker. That requires two compromised accounts, which
  is outside the single-actor threat SoD is built for. Accept it, and revisit if MAJOR-1 option (b)
  is not taken.

## Commands run

```
git log --oneline -5; git diff 258da88 06f3cdb --stat
git diff 258da88 06f3cdb -- apps/api/src/security-notices/security-notices.controller.ts apps/api/src/auth/auth.controller.ts packages/modules/email/src/security-notice-visibility.ts packages/modules/email/src/index.ts apps/web/src/Shell.tsx apps/web/src/notices/client.ts
awk on 0089/0094 permission_known + token_scope_allowed (entry-by-entry comparison)
service postgresql start
npx vitest run --project db packages/modules/email/src/security-notice-acknowledgement.db.test.ts packages/modules/email/src/security-notice-visibility.db.test.ts   -> 2 files, 12 tests passed
npx vitest run --project api-db apps/api/src/security-notices/                                                                                                       -> 3 files, 15 tests passed
npx vitest run --project unit packages/shared/src/rbac/rbac.matrix.test.ts                                                                                            -> 76 passed
npx vitest run --project db packages/db/src/rls.db.test.ts                                                                                                            -> 1065 passed
pnpm audit --prod                                                                                                                                                     -> 5 moderate (existing, no new deps)
```

## Draft decision-log entries (drafts only, not written to the log)

### DL-1214 — Round-17 security review: ADR-0129 (acknowledging no-recipient notices) fails on one major finding; acceptance is conditional
- Date: 2026-11-30 · Author: claude (security-reviewer) · Task: T-0289 · Links: ADR-0129, RQ-0211, DL-0691
- Decision: the independent security review required by DL-0691 finds no blockers and one major
  finding (MAJOR-1). ADR-0129 stays Accepted only on the condition that the small-team exception is
  brought into line with 0025/0071, or removed, before T-0289 is marked done.
- Reason: design §6.5 requires small-team exceptions to be visible on the weekly review report.
  RQ-0211 S3 cites that requirement, and the guard does not enforce it.

### DL-1221 — The requester's own acknowledgement in small-team mode needs a recorded SoD exception (planned fix for T-0289)
- Decision: add `SOD_SECURITY_NOTICE_SELF_ACK` (`smallTeamException: true`). The route writes the
  `app.sod_exception` row, and the 0094 guard is replaced in a new forward migration
  (CREATE OR REPLACE FUNCTION) to require `small_team_mode AND EXISTS sod_exception(...)`.
  Alternative considered: no small-team exception (as `SOD_REFUND_RESEND_SELF_CONFIRM`). It was
  rejected only if sole-administrator tenants must be able to clear the alert.
- Reason: "weakened visibly, never silently" (design §6.5); keep parity with 0025/0071.

### DL-1222 — Acknowledging a no-recipient notice stays without step-up (confirmed by security review)
- Decision: confirm ADR-0129 option 3 (no step-up).
- Reason: the changes it follows are already step-up. Step-up adds nothing against an attacker who
  can pass MFA. The requester ≠ acknowledger rule is the effective control. The residual risk
  (two compromised accounts) is outside the single-actor SoD threat model.

### DL-1223 — Acknowledgement notes: warn against account numbers; add tests for a revoked role and an inactive user (follow-ups)
- Decision: (1) add a UI hint, and either refuse or mask runs of 6 or more digits in `note`, or
  drop `note` from the audit `after`. (2) Add db tests for a revoked `finance_admin` role and a
  suspended user. (3) Document the unlocked role re-check race in ADR-0129's consequences, the
  same as 0021. (4) Add the tenant predicate to the visibility join.
- Reason: MINOR-1..3 and the info note in this review. None of them blocks the task.
