---
id: RQ-0211
title: Who may acknowledge a no-recipient security notice, what the acknowledgement records, and how the shell alert words both counts?
status: answered
opened: 2026-11-30
resolved: 2026-11-30
opened_by: claude
linked_tasks: [T-0289]
linked_adrs: [ADR-0129, ADR-0127, ADR-0097, ADR-0092, ADR-0027, ADR-0026]
superseded_by:
---

# RQ-0211 — Acknowledging no-recipient security notices

## Question

T-0219 lists security notices that had nobody on record to receive them (`no_recipient`, migrations
0025 and 0072); T-0220 counts only `failed` notices on `GET /auth/me` because a `no_recipient`
notice never resolves and the shell alert could never clear (RQ-0209 Q4, DL-1174). T-0289 lets an
administrator acknowledge one, so unacknowledged ones can join the alert.

- **Q1.** Which permission: reuse `security_notices.retry`, or a new one? May an API token or a
  step-up-less session do it?
- **Q2.** What does an acknowledgement record, how many per notice, and can it be withdrawn?
- **Q3.** Is there a separation-of-duties rule (who must *not* acknowledge)?
- **Q4.** Idempotency and replay of the acknowledge route.
- **Q5.** How do `/auth/me` and the shell alert word the two counts, and what stays on the list?

## Why it matters

The notice is a fraud control (design §6.5 rule 2; ADR-0030, ADR-0086 L2): it tells the people
who knew the old bank details that they changed. When nobody can be told, the control falls back on
a person confirming the change another way. An acknowledgement is that person's attestation, and it
silences the alert, so it is itself a security-relevant act: the insider or compromised account
behind a fraudulent change would like to silence it.

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | RQ-0209, ADR-0127, DL-1171, DL-1174 | 2026-11-30 | primary (project) | No-recipient notices never resolve; the alert counts only `failed` ones until an acknowledgement exists; the advice is "phone the supplier on a number you had before the change". |
| S2 | `packages/db/migrations/0021_auth_sod.sql` (`app.sod_exception_ack`, `user_may_manage_sod`) | 2026-11-30 | source code | The project's precedent acknowledgement: insert-only, who and when set by the database, the acknowledger's right re-checked in the database from `app.user_role` (active user, unrevoked role), audited. |
| S3 | `packages/db/migrations/0071_ar_remittance_account.sql` (`SOD_REMITTANCE_SELF_APPROVAL`), `0025` (`bank_detail_change.requested_by`) | 2026-11-30 | source code | Changes record `requested_by`; the requester may not approve a remittance change unless the tenant is in small-team mode (latest `app.sod_settings.small_team_mode`) with a recorded SoD exception. Bank-detail changes: requester ≠ verifier. |
| S4 | `packages/shared/src/rbac/catalogue.ts` (`STEP_UP_PERMISSIONS`, `TOKEN_FORBIDDEN_SCOPES`, ADR-0027) | 2026-11-30 | source code | Step-up is reserved for acts that move money or change bank details or periods; tokens are refused step-up permissions and administrative ones ("a token is a bearer credential that skips the interactive login"). |
| S5 | GitHub REST API description, `PATCH /repos/{owner}/{repo}/dependabot/alerts/{alert_number}` and code-scanning alert schema (https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.yaml) | 2026-11-30 | vendor spec (comparable commercial system) | Dismissing an alert records state, `dismissed_reason` ("Required when state is dismissed"), `dismissed_comment` (`maxLength: 280`), `dismissed_by`, `dismissed_at`; the alert stays listed as dismissed. |
| S6 | Odoo 17 `addons/mail/models/mail_activity.py`, `action_feedback` / `_action_done` (https://raw.githubusercontent.com/odoo/odoo/17.0/addons/mail/models/mail_activity.py) | 2026-11-30 | source code (comparable OSS ERP) | Marking an activity done posts a message on the record with the user's feedback, authored by the current user: the closing note is kept with who and when. |
| S7 | NIST SP 800-63B-4 "Account Notifications" (quoted in RQ-0209 S5; pages.nist.gov not reachable today) | 2026-11-30 (via RQ-0209) | standard | Notifications go through a channel independent of the event; the recipient can repudiate. A person confirming by phone on a number held before the change keeps that independence. |
| S8 | `apps/web/src/Shell.tsx` (AttentionAlert), `Docs/ui/principles.md` P8, P13 | 2026-11-30 | primary (project) | The alert is words with who acts and a link; P8 pairs a visible exception with an acknowledgement (the weekly SoD exceptions report). |

Primary Australian sources (legislation.gov.au, ato.gov.au, cyber.gov.au) and docs.github.com are
not reachable from this environment; this is a product-control choice and does not rest on them.
The ACSC's business-email-compromise advice ("verify using contact details you already hold") is
not quoted here because it could not be re-read today.

## Findings

1. An acknowledgement is not a retry: retry re-sends to the original recipient; acknowledgement
   attests that a person confirmed the change some other way. One permission for both would give
   every holder of a "retry" token scope the power to silence the fraud alert (S4).
2. Comparable systems record who, when, a reason and a comment, and keep the item listed as
   dismissed (S5, S6). GitHub caps the comment at 280 characters and makes the reason mandatory; the
   reason here is always "confirmed another way", so the note carries the "how".
3. The project's own acknowledgement (S2) is insert-only with who/when from the database and the
   acknowledger's right re-checked in the database. The same shape fits.
4. The person who asked for the change is the one a fraudster controls (or is). Letting them
   acknowledge would let one person both make the change and silence the only remaining alert. The
   project already refuses the requester as approver except in small-team mode (S3).
5. Step-up (S4) is for acts that move money or change bank details; an acknowledgement changes
   neither, and the changes it follows were already stepped-up at request and verification. Tokens
   are refused administrative acts; an attestation that a human phoned someone is one a bearer
   credential cannot truthfully make.
6. The alert (S8) already names failed notices and links to their list; the same list carries the
   no-recipient table, so one link serves both counts.

## Conclusion / decision

- **Q1.** New permission `security_notices.acknowledge` (write), Owner and Finance Admin only (the
  card's actors; the Auditor stays read-only, the Accountant does not get it, as for retry). It is
  **not a token scope** (added to `TOKEN_FORBIDDEN_SCOPES`, mirrored in `app.token_scope_allowed`)
  and **not step-up** (F5). Reusing `security_notices.retry` was rejected (F1).
- **Q2.** `app.security_notice_acknowledgement`: one row per notice (UNIQUE per notice id), the
  notice kind and exactly one notice id (composite tenant foreign keys, as 0073/0080), a note of 10
  to 1000 characters after trimming ("how you confirmed it"), `acknowledged_by`, `acknowledged_at`
  (database clock). Insert-only (`app.sod_never_changed` on UPDATE/DELETE), RLS ENABLE + FORCE,
  `lf_app` SELECT, INSERT. No withdrawal: a wrong acknowledgement stays as evidence; the note is the
  record of what was done. 10 characters minimum refuses "ok"/"done" without demanding a form.
- **Q3.** A BEFORE INSERT guard refuses (23514) unless the notice is `no_recipient`, the
  acknowledger is an active user with an unrevoked Owner or Finance Admin role, and the acknowledger
  is not the change's requester — except when the tenant is in small-team mode (latest
  `app.sod_settings`), where one person may hold every role (as 0071). The API answers 403
  `{error:'security_notice_acknowledger_requested_change'}` for the requester.
- **Q4.** `POST /security-notices/:kind/:id/acknowledge` with `Idempotency-Key` (required, not
  stored: idempotent by state like retry) and `{note}`: 201 new; 200 when the same user replays the
  same note; 409 `security_notice_already_acknowledged` otherwise; 409 `security_notice_not_no_recipient`
  for a notice that had a recipient; 404 for an unknown notice; 400 for a missing or short note.
  Audited (`security_notice_acknowledgement`).
- **Q5.** `GET /security-notices/no-recipient` adds `acknowledgement: {by, at, note} | null` per
  notice; acknowledged notices stay listed (S5). `/auth/me` `attention` gains
  `unacknowledged_no_recipient_security_notices` beside `failed_security_notices`, each present
  only when above zero, for holders of `security_notices.read` only. The shell alert words both:
  "2 security notices could not be emailed. 1 security notice was not sent because nobody was on
  record to receive it; confirm the change another way and record how." with the existing link
  "Review failed security notices". Partial indexes on `status = 'no_recipient'` keep the count
  cheap.

## Confidence

`high` for Q1–Q4 (project precedents read in source; comparable systems read in source/spec).
`medium` for the alert wording (UI choice following P8/P13).

## Follow-ups

None required for the control. A later card could let the acknowledgement carry the phone number
used (masked), if reviewers want it; not in design scope today.

**Affects:** packages/db (migration 0094), packages/shared (rbac), packages/modules/email,
apps/api (security-notices, auth/me), apps/web (notices screen, shell), ADR-0129.
