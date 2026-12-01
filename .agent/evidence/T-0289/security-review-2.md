# Security re-review 2 — T-0289 / ADR-0129 (acknowledging no-recipient security notices)

- Reviewer: claude (security-reviewer role, independent of the build session), 2026-12-01
- Branch / commit: `claude/loving-lovelace-nozqpk` @ `12b3d11` (merge of `feat/T-0289-secfix`, fix `de886ee`; code diff vs review-1 commit `06f3cdb`)
- Mode: read-only; nothing committed.

## Verdict: PASS — 0 blockers, 0 majors; 2 low, 3 info

MAJOR-1 is fixed at both layers (API SoD engine and DB guard) and matches 0025/0071. The
interceptor change applies only to routes that opt in (one route), so the other 17 SoD routes are
unchanged. MINOR-1 to MINOR-4 are addressed. The remaining items are low or info and do not
block acceptance of ADR-0129.

## MAJOR-1 — fixed

| Question | Verdict | Evidence |
|---|---|---|
| DB guard needs small-team mode **and** a matching `sod_exception` row (rule, step, subject = notice, actor) | pass | `packages/db/migrations/0096_platform_security_notice_self_ack.sql:116-130`; same shape as `0025…sql:259-264`, `0071…sql:138-143` |
| Can the exception be for another notice or rule? | pass | The guard matches `rule='SOD_SECURITY_NOTICE_SELF_ACK'`, `step`, `subject_type='security_notice'`, `subject_id = notice_id::text`, `actor_user_id = NEW.acknowledged_by` (`0096:124-128`). `recordSod` writes only `decision.rules` for step `security_notice.acknowledge` (`apps/api/src/sod/sod.service.ts:234-242`), with subject id = URL `:id` lowercased (`security-notices.controller.ts:119`). The handler inserts the same URL id (`:236-241`). The db test proves that an exception for another notice does not count (`security-notice-acknowledgement.db.test.ts:326-343`). |
| Same transaction, rolled back on failure | pass | `tenant.interceptor.ts:178-183`: `recordSod(trx, …)` runs inside `withTenant` before `next.handle()`. Any refusal (400 note, 409, 404, DB 23514) throws, so the whole transaction rolls back, exception row included. The module has no savepoint that would swallow the error (`security-notice-acknowledgement.ts:117-129`). |
| Can a non-small-team tenant forge `sod_exception: {reason}`? | pass | `packages/shared/src/sod/evaluate.ts:99-103`: `excusable` needs `smallTeamMode && otherEligible === 0`, otherwise deny with `small_team_exception_required: false`, whatever the body says. Independently, the DB guard reads `small_team_mode` (`0096:117-121`), so even a direct lf_app insert of an exception row is refused outside small-team mode. The API is stricter than the DB: in small-team mode with another eligible holder of `security_notices.acknowledge`, the requester is still refused. |
| On the weekly review report | pass | `app.sod_exception_report` (0021:341-363) lists every `sod_exception` row in the week. The db test shows the row with `acknowledged: false` and exactly one `sod.exception_recorded` audit row (`security-notice-acknowledgement.db.test.ts:346-385`). The api-db test shows the exception row written by the route (`security-notices-acknowledge.db.test.ts:389-…`). The web label exists (`apps/web/src/admin/messages.ts:75`). |
| Does 0096 keep every 0094 check? | pass | Compared line by line with `0094…sql:51-101`: forced `acknowledged_at`, early return for another tenant, `no_recipient` with `IS DISTINCT FROM` (a missing notice is refused), the role/active/unrevoked predicate (unchanged, now `FOR SHARE OF r`), requester (stricter). Same trigger (CREATE OR REPLACE FUNCTION only). `sod_step_known` / `sod_rule_known` are strict supersets of 0077, the latest earlier definition: only `security_notice.create`, `security_notice.acknowledge` and `SOD_SECURITY_NOTICE_SELF_ACK` are added (diff of extracted lists). |
| Interceptor change: does it affect other SoD routes? | pass | `recordFirst` is true only when the declaration has `recordBeforeHandler: true` (`sod.decorator.ts:48-59`). The only user is `security-notices.controller.ts:223` (grep). For every other route the order is unchanged: handler, then `recordSod`, then audit. `@OwnTransactions` refuses `@SoD` (`tenant.interceptor.ts:282-284`, bootstrap check), so that path cannot silently drop the flag. 0025/0071 use DEFERRED commit-time checks and keep working (bank-detail, remittance, bills, batches, refunds, invoices, journals, period reopen: 174 api-db tests green). |

## Findings (ranked)

### LOW-1: A replay by the requester writes a second exception row; a replay without the body gets 403

- Where: `tenant.interceptor.ts:179-180` and `sod.service.ts:232-247`, with the replay path in
  `security-notice-acknowledgement.ts:107-112` (`created: false`, 200).
- Scenario: in small-team mode the sole admin F (the requester) acknowledges with
  `sod_exception: {reason}`. The response is lost, and the client retries with the same body (or
  the web sends a new key on a second press). The SoD check passes again, `recordSod` writes a
  **second** `sod_exception` row and another `sod_action` **before** the handler, and the handler
  returns 200 replay. The transaction commits, so the weekly report shows two exceptions for one
  acknowledgement. If the retry omits `sod_exception`, it gets 403 `sod_violation` (and a
  `sod_violation` audit row) instead of the 200 replay the API contract promises
  (`apps/api/AGENTS.md`: "returns the same result on replay").
- Security impact: none in the weakening direction. It over-reports and is not silent. The
  after-handler routes have the same "record on replay" pattern for `sod_action`.
- Fix (optional, follow-up): in `noticeSubject` or the handler, skip recording when an
  acknowledgement by the same actor already exists, or have `recordSod` skip the exception when
  one already exists for (rule, subject, actor). Add an api-db replay test for the small-team path.

### LOW-2: The note number filter has gaps and one false positive (acceptable)

- Where: `0096:94-97`, `packages/modules/email/src/security-notice-acknowledgement.ts:25`,
  `apps/web/src/notices/logic.ts` (same regex `[0-9]([ -]?[0-9]){5,}`).
- Bypasses checked (node, same regex): `123.456.78`, `12/34/56/78`, `12  34  56  78` (double
  spaces), fullwidth `１２３４５６７８`, Arabic-Indic digits: all **accepted**. `0412 345 678`,
  `062-000`, `062–000 12345`: refused.
- False positive: an ISO date `2026-11-30` is **refused** (8 digits joined by hyphens), and the
  hint suggests `30/11/2026` works, which it does.
- Judgement: this does not matter for security. The writer is an Owner or Finance Admin who
  already sees the unmasked data. The control is there to stop an accidental disclosure to
  Auditor/token readers, not a determined insider, and the UI hint covers the deliberate case.
  Optional: also treat `.` and `/` as separators and normalise Unicode digits (`\p{Nd}`), and
  allow ISO dates. Not blocking.

### INFO-1: Uppercase UUID in the URL gives a 404 after a successful insert (rolled back)

- `security-notices.controller.ts:242-244` compares `n.id === id` with the raw param, while the
  SoD subject is lowercased. With an uppercase id the insert succeeds, the `find` fails, and the
  route throws 404, so the transaction rolls back. Fail-closed and functional only (it existed
  before review 1). Optional: lowercase `id` once at the start of the handler.

### INFO-2: MINOR-3 lock covers the role row, not the user's status

- `0096:103-109` `FOR SHARE OF r` serialises against a role revoke (lf_app holds column
  `UPDATE` on `user_role`, `0016:56`, so the lock is permitted; tests pass). A concurrent
  **disable** of `app_user` is not serialised (`u` is not locked). The window is milliseconds and
  both acts are audited, the same as 0021. Acceptable; it could be stated in the ADR.

### INFO-3: The DB does not tie the exception to the small-team toggle time (as precedent)

- Scenario B from review 1 (toggle on, self-acknowledge, toggle off) is still possible, but it now
  leaves a `sod_exception` row on the weekly report and an audit row, so it is visible. This is
  the same as 0025/0071. Pass.

## MINOR items from review 1

| Item | Verdict | Evidence |
|---|---|---|
| MINOR-1 note with 6+ digit runs refused at DB, module, UI; hint shown | pass (LOW-2 residuals) | `0096:94-97`; module `:98-99` → 400 `note_contains_number` (`controller.ts:130-131`); web hint and preflight `SecurityNoticesPage.tsx` (aria-describedby); db test `security-notice-acknowledgement.db.test.ts:408-425` (module and direct insert both refused) |
| MINOR-2 tests for revoked role and disabled user | pass | `security-notice-acknowledgement.db.test.ts:387-406` (both `NOT_ALLOWED`) |
| MINOR-3 `FOR SHARE OF r` | pass (INFO-2) | `0096:103-109` |
| MINOR-4 documented | pass | ADR-0129 "Amendment after security review 1", MINOR-4 bullet |
| Info: tenant predicate on the visibility join | pass | `security-notice-visibility.ts` diff (now has the tenant predicate) |

## Role checklist (re-run on the delta)

| # | Check | Verdict | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | No new table; `sod_exception` is already RLS FORCE (0021:177-182); the guard reads only rows of `NEW.tenant_id` |
| 2 | Roles | pass | Guard is not SECURITY DEFINER and runs as lf_app; no new grants |
| 3 | Money-movement SoD controls | pass | MAJOR-1 fixed; the exception is visible on the weekly report |
| 4 | Secrets | pass | none in diff, fixtures or screenshots; no `.env*` read |
| 5 | CSRF / idempotency | pass (LOW-1) | unchanged global CSRF; key required |
| 6 | Ledger / append-only | pass | no ledger tables touched; `sod_exception` stays insert-only (0021:210) |
| 7 | Dependencies | pass | no `package.json` changes in the delta; `pnpm audit --prod` not re-run (no dependency change since review 1, which recorded 5 existing moderate advisories) |
| 8 | Logs | pass | no new logging |

## Commands run

```
git log --oneline -5; git show --stat de886ee
git diff 06f3cdb HEAD --stat -- apps packages
git diff 06f3cdb HEAD -- apps/api/src/sod apps/api/src/tenancy packages/shared/src/sod \
  apps/api/src/security-notices/security-notices.controller.ts \
  packages/modules/email/src/security-notice-acknowledgement.ts apps/web/src/notices
grep -rn recordBeforeHandler apps packages        -> one route only
awk-extracted sod_step_known / sod_rule_known lists from 0077 vs 0096, diff -> additions only
node regex probe of the note filter (bypass and false-positive cases above)
service postgresql start
npx vitest run --project db packages/modules/email/src packages/db/src/sod.db.test.ts
  -> 8 files, 48 tests passed
npx vitest run --project api-db apps/api/src/security-notices apps/api/src/sod apps/api/src/parties apps/api/src/setup/remittance
  -> 9 files, 65 tests passed
npx vitest run --project api-db <18 SoD-route files in ap/ ar/ journals/ periods/ setup/> apps/api/src/tenancy
  -> 21 files, 174 tests passed
npx vitest run --project unit packages/shared/src/sod apps/web/src/notices
  -> 1 file, 50 tests passed (web notices tests belong to the web project; not run here)
```

## Draft decision-log entries (drafts only, not written to the log)

### DL-1235 — Security re-review 2: ADR-0129 passes; it may be Accepted again
- Date: 2026-12-01 · Author: claude (security-reviewer) · Task: T-0289 · Links: ADR-0129, DL-1214, DL-1221, DL-0691
- Decision: the independent re-review finds MAJOR-1 fixed (small-team mode AND a recorded
  `SOD_SECURITY_NOTICE_SELF_ACK` exception at both the API and the DB, on the weekly report, written
  in the request transaction and rolled back on failure) and MINOR-1..4 addressed. No blockers or
  majors. ADR-0129 may return to Accepted under the DL-0691 delegation.
- Reason: the security-review condition of DL-1214 is met.

### DL-1236 — `recordBeforeHandler` is opt-in and limited to routes whose DB guard needs the exception first
- Decision: keep the default (record after the handler) for every SoD route. Use
  `recordBeforeHandler` only where a BEFORE-INSERT guard requires the exception row. Routes using
  DEFERRED commit-time checks (0025, 0071) stay on the default.
- Reason: the reviewed change affects only the opted-in route, and 174 SoD-route tests stay green.

### DL-1237 — Follow-ups from re-review 2 (non-blocking)
- Decision: open a follow-up card for (1) the requester's replay in small-team mode, which writes
  a duplicate exception and returns 403 instead of 200 without the body (LOW-1), with an api-db
  replay test; (2) optionally widen the note filter (`.`, `/`, Unicode digits) and allow ISO dates
  (LOW-2); (3) lowercase `:id` once in the acknowledge handler (INFO-1).
- Reason: none of these weakens the control, but replays should stay idempotent and the report
  should not double-count.
