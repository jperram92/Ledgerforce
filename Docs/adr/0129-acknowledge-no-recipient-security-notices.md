---
adr: 0129
title: "No-recipient security notices are acknowledged in an append-only record (who, when, how confirmed); unacknowledged ones join the shell alert"
status: Accepted
date: 2026-11-30
author: claude
category: security
human_gate: yes (delegated, DL-0691, with research RQ-0211; back to Proposed after security review 1 failed on MAJOR-1, DL-1214; accepted again 2026-12-01 after re-review 2 passed, DL-1235)
supersedes: none
superseded_by: none
---

# ADR-0129: Acknowledging no-recipient security notices

## Status

Accepted again on 2026-12-01 after independent security re-review 2 passed with no blocker or
major (DL-1235; `.agent/evidence/T-0289/security-review-2.md`). Low and info findings are carded as
T-0304. The Codex cross-provider review (gate 8) is still pending.

Accepted on 2026-11-30 by claude under the product owner's standing instruction DL-0691, backed by
RQ-0211. It adds a tenant-owned table, a permission, a route and a response field that concern a
fraud control, so it is a security record. An independent security review follows (DL-0691);
cross-provider review applies to the code. Decision log: DL-1195..DL-1199. Task: T-0289. Amends
ADR-0127 by addition only (ADR-0127 is not edited): its "no-recipient notices stay listed for good
until T-0289" and "only failed notices are counted" now read with this ADR.

### Status history

- 2026-11-30: accepted under DL-0691 with RQ-0211.
- 2026-11-30: independent security review 1 FAILED (`.agent/evidence/T-0289/security-review-1.md`,
  DL-1214): one major, four minors. Set back to **Proposed** until re-review 2 passes. The fixes are
  in "Amendment after security review 1" below (migration 0096 locally, DL-1221..DL-1223).
- 2026-12-06: amended for T-0322 (note-filter scope after the T-0315 review LOW-2; RQ-0219,
  DL-1320, DL-1321). Status unchanged; an independent security review of T-0322 follows.
- 2026-12-06: amended for T-0334 (T-0322 security review LOW-3, INFO-4, INFO-5; DL-1327,
  DL-1345, DL-1346). Status unchanged; the filter's behaviour is unchanged.

## Context and problem statement

A security notice with nobody to receive it (`no_recipient`, migrations 0025/0072) never resolves.
ADR-0127 lists them but leaves them out of the shell alert, because nothing could clear it. The
control's fallback is a person confirming the change another way (phone on a number held before the
change). That confirmation must be recorded, and an unconfirmed notice must be in front of the
administrators from every page.

## Decision drivers

- The acknowledgement silences the alert, so the person behind a fraudulent change must not be
  able to make it alone (RQ-0211 F4).
- Project precedent: `app.sod_exception_ack` (0021) — insert-only, who/when from the database, the
  right re-checked in the database (RQ-0211 S2).
- Comparable systems keep who, when and a comment, and keep the item listed (GitHub alert
  dismissal, Odoo activity feedback; RQ-0211 S5, S6).
- No new shell request (ADR-0127).

## Considered options

1. Reuse `security_notices.retry`. Rejected: a retry token scope would also silence the alert;
   different act (RQ-0211 F1).
2. **New permission `security_notices.acknowledge`, Owner and Finance Admin, not a token scope, not
   step-up** (chosen).
3. Make it step-up. Rejected: moves no money and changes no bank details; the change itself was
   stepped-up (RQ-0211 F5).
4. Allow withdrawal ("un-acknowledge"). Rejected: append-only evidence; a wrong note stays visible.
5. No SoD rule. Rejected: one person could change the account and silence the alert.

## Decision outcome

- **Table `app.security_notice_acknowledgement`** (migration 0094 locally): `notice_kind`, exactly
  one of `remittance_notice_id` / `bank_detail_notice_id` (composite tenant foreign keys), `note`
  (10..1000 characters after trimming), `acknowledged_by`, `acknowledged_at` (database clock,
  forced). UNIQUE per notice. Tenant-owned: RLS ENABLE + FORCE, `tenant_isolation`, `lf_app`
  SELECT, INSERT; UPDATE/DELETE refused by `app.sod_never_changed`.
- **Guard (BEFORE INSERT, 23514):** the notice is `no_recipient`; the acknowledger is an active
  user with an unrevoked `owner` or `finance_admin` role; the acknowledger is not the change's
  requester (`bank_detail_change.requested_by` / `remittance_account_change.requested_by`) unless
  the tenant's latest `app.sod_settings.small_team_mode` is true (as 0071). Another tenant's row is
  left to RLS (as 0080).
- **Permission** `security_notices.acknowledge` (write): Owner, Finance Admin. In
  `TOKEN_FORBIDDEN_SCOPES` and `app.token_scope_allowed`; mirrored in `app.permission_known`.
- **`POST /security-notices/:kind/:id/acknowledge`** (`Idempotency-Key`, body `{note}`): 201 new;
  200 same user + same note (replay); 409 `security_notice_already_acknowledged`; 409
  `security_notice_not_no_recipient`; 403 `security_notice_acknowledger_requested_change`; 404
  unknown; 400 `invalid_note`. Audited by the interceptor with `security_notice_acknowledgement`.
- **`GET /security-notices/no-recipient`** adds `acknowledgement: { by, at, note } | null`
  (`by` = display name). Acknowledged notices stay listed.
- **`GET /auth/me`** `attention` gains `unacknowledged_no_recipient_security_notices`, present only
  when above zero, for holders of `security_notices.read` only (effective permissions). Partial
  indexes on `status = 'no_recipient'` keep the count cheap.
- **Web.** Each unacknowledged row of "Not sent: no address on record" has "Record how you
  confirmed it" (holders of the permission), opening a note field and "Acknowledge"; acknowledged
  rows say who, when and the note. The shell alert words both counts and keeps one link.

### Amendment after security review 1 (2026-12-01, DL-1221..DL-1223)

- **MAJOR-1 fixed (option a).** A self-acknowledgement in small-team mode left no SoD exception, so
  it was not on the weekly review (design §6.5 "weakened visibly, never silently"). Now:
  - SoD rule `SOD_SECURITY_NOTICE_SELF_ACK` (`smallTeamException: true`) on step
    `security_notice.acknowledge`, conflicting with `security_notice.create`: the requester of the
    change the notice reports, which the route reports as the notice's creator (ADR-0073).
  - The route declares `@SoD('security_notice.acknowledge', …, { recordBeforeHandler: true })`. The
    requester gets 403 `sod_violation` (audited), unless small-team mode is on, nobody else holds
    `security_notices.acknowledge`, and the body carries `sod_exception: {reason}`. The interceptor
    then writes the `app.sod_exception` row (and the `sod_action`) **before** the insert, in the
    same transaction.
  - Migration 0096 (local number) replaces the guard (CREATE OR REPLACE; every 0094 check kept).
    The requester is refused unless small-team mode is on **and** a matching exception row
    (rule, step, subject = notice, actor) already exists, as in 0025 and 0071. The superseded test
    expectation (small-team mode alone was enough) is recorded in DL-1221.
  - The old 403 `security_notice_acknowledger_requested_change` still answers if the database guard
    refuses on a path the engine did not catch.
- **MINOR-1 (chosen: refuse numbers, keep the note in the audit).** Notes holding 6 or more digits,
  alone or split by single spaces or hyphens, are refused by the database, the module (400
  `note_contains_number`) and the screen, which also shows a hint. Precedent: free-text reasons go
  into the audit `after` (remittance `reason`, `sod_exception.reason`). The exposure is on the list
  that every reader sees, which dropping the note from the audit would not fix (DL-1222).
- **MINOR-2.** Tests for a revoked Finance Admin role and a disabled user (SS-PLAT-255).
- **MINOR-3.** The guard reads the role grant `FOR SHARE OF r`, so a concurrent revoke and an
  acknowledgement serialise: the revoke waits for the commit, or the acknowledgement waits and then
  fails.
- **MINOR-4 (no code change).** An Owner can get around this rule, as any SoD rule, with a second
  user they control: they invite an address they own and give it Finance Admin. Invites and role
  grants are audited and are not token scopes. Putting recent invites and grants on the weekly
  review is a separate product decision, not part of T-0289.
- **Info item.** The visibility join now has the tenant predicate (defence in depth; FORCE RLS
  already scoped both sides).
- **Step-up.** Still not required (the review agrees, DL-1223).

### Amendment after security re-review 2 (2026-12-06, T-0304, DL-1263, DL-1264)

Additive; nothing above is withdrawn.

- **LOW-1.** A replay by the person who already acknowledged the notice is not checked or recorded
  by SoD again: the route reports `performedBy` (the acknowledgement's `acknowledged_by`, an
  insert-only row) and TenantInterceptor skips the check and the record when it is the actor. The
  small-team requester's replay therefore writes no second `sod_exception` or `sod_action`, and a
  replay without `sod_exception` answers 200 as the API contract promises. A different note is
  still 409 and writes nothing (SS-PLAT-263).
- **LOW-2.** The note filter of MINOR-1 is one shared check (`noteHoldsNumber`,
  `@ledgerforce/shared/guards`) mirrored by `app.note_holds_number` (migration 0098, guard body
  replaced with only the note test changed): Unicode digits, spaces and dashes are folded, `.` and
  `/` are separators too (up to three between digits), and ISO or day/month/year dates that no more
  digits touch are allowed (RQ-0214 Q2, SS-PLAT-264).
- **INFO-1.** The notice id in the URL is lowercased once, so an uppercase id is the same notice.

### Amendment for T-0322: what the note filter catches and what it deliberately does not (2026-12-06, DL-1320, DL-1321)

Additive; nothing above is withdrawn. The T-0315 security review (LOW-2, DL-1301) found numbers
that pass both copies of the filter. Scope stays as decided above: the filter stops an
**accidental paste**, not a determined insider (RQ-0219).

**Now caught** (`noteHoldsNumber` and `app.note_holds_number`, migration 0101 locally, reserved
0102; SS-PLAT-286):

- generic combining marks between digits — the five script-independent blocks U+0300-036F,
  U+1AB0-1AFF, U+1DC0-1DFF, U+20D0-20FF, U+FE20-FE2F are removed (an "underlined" or accented paste);
- `:` and `|` as separators, with their fullwidth, ratio, modifier and box-drawing look-alikes
  ("BSB 062:000 acct 1234:5678", `12|34|56|78`, a pasted table);
- runs of spaces count as one separator (`12    34    56`);
- a comma with a space before it joins digits (`12 , 345 , 678`, `12 ,345`).

**Kept as prose:** clock times `H:MM` and `HH:MM:SS` (hour 0-23) that no digit touches through
`:`, `|` or `.` — "10:30", "10:30-11:45", "2:15 pm", "30/11/2026 10:30" (this last one was wrongly
refused before and is now accepted); "ext 204, 205" (comma then space); dates as before.

**Deliberately not caught** (pinned as `false` in `NOTE_NUMBER_CASES`, so changing it is a visible
decision):

- numerals that are not Unicode decimal digits — CJK 一二三…, Kharoshthi, Roman Ⅰ-Ⅻ and other
  `Numeric_Type=Numeric` characters: no bank or phone system writes numbers in them, so they come
  from deliberate transcription, and CJK numerals are also ordinary words;
- six digits written exactly as a valid clock time with seconds (`12:34:56`), which cannot be told
  from a time;
- script-specific combining marks between digits, look-alike letters (`O`, `l`) and other
  punctuation (`·`, `×`), as already recorded in RQ-0216.

### Amendment for T-0334: accepted time-shaped and colon look-alike encodings; seeded parity fuzz (2026-12-06, DL-1345, DL-1346)

The T-0322 security review (`.agent/evidence/T-0322/security-review-1.md`, DL-1327) accepted two
more encodings under this ADR's accidental-paste scope. Neither is an accidental paste: both need
the writer to type the number in a shape no bank, phone or accounting system prints. They are
pinned as `false` (accepted) in `NOTE_NUMBER_CASES`, so the unit test and the PostgreSQL parity
test fail if either copy of the filter starts refusing them, and tightening becomes a visible
decision with its own record.

- **Time-shaped digit groups next to other digits (LOW-3).** A clock time `H:MM` or `HH:MM:SS`
  becomes part of a number only when a digit touches it through `:`, `|` or `.`. Through a space,
  `-` or `/` it stays a time, so `'12:34 56:78'` and `'Acct 12345 1:23'` (an 8-digit account
  written as 5 digits and a time) are accepted, like `'12:34 12:34 12:34'`. Making the rule
  stricter would refuse ordinary prose such as "30/11/2026 10:30" again (the reason for the T-0322
  time rule).
- **Colon look-alikes that are not folded (INFO-4).** Only `：﹕∶꞉` fold to `:`. U+02D0 `ː`
  (modifier letter triangular colon), U+02F8 `˸` (modifier letter raised colon), U+05C3 `׃`
  (Hebrew punctuation sof pasuq) and U+205A `⁚` (two dot punctuation) do not, so
  `'Account 12ː34ː56ː78 confirmed.'` is accepted, in the same class as `12;34;56` and `12~34~56`.

The PostgreSQL and TypeScript copies agree because, at every position, only one alternative of
the group-join and time patterns satisfies its lookarounds, so PostgreSQL's longest match and
JavaScript's first match pick the same text (INFO-5). To keep that true, the db parity test now
also runs a seeded fast-check comparison of `app.note_holds_number` and `noteHoldsNumber` over
random strings of digits, separators, look-alikes, combining marks and spaces (fixed seed, a
few hundred runs, SS-PLAT-293); an edit to one copy that changes what either matches fails CI.

### Consequences

- Good: the fallback check is recorded with who/when/how; the alert clears when every notice is
  acknowledged and delivered; the requester cannot silence it alone.
- Bad: a tenant whose only administrator requested the change must turn on small-team mode first.
- Neutral: one more table and two index-backed counts on `/auth/me` for administrators.

## Compliance and verification

| Check | Where |
|---|---|
| Append-only, one per notice, guard (status, role, requester, small team + exception, revoked/disabled, numbers), RLS | `packages/modules/email/src/security-notice-acknowledgement.db.test.ts`, cross-tenant suite |
| SoD rule `SOD_SECURITY_NOTICE_SELF_ACK` and its mirrors | `packages/shared/src/sod/sod.rules.test.ts`, `packages/db/src/sod.db.test.ts` |
| Route statuses, permission, token scope, audit, `/auth/me` counts | `apps/api/src/security-notices/security-notices-acknowledge.db.test.ts`, `packages/shared/src/rbac/rbac.matrix.test.ts` |
| Screen and alert at 1440/390 with axe | `tests/e2e/web/security-notices.spec.ts` |

## Links

RQ-0211, RQ-0209, ADR-0127, ADR-0097, ADR-0092, ADR-0027, ADR-0026, DL-0691, T-0219, T-0220, T-0289.
