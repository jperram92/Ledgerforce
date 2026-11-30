---
adr: 0129
title: "No-recipient security notices are acknowledged in an append-only record (who, when, how confirmed); unacknowledged ones join the shell alert"
status: Accepted
date: 2026-11-30
author: claude
category: security
human_gate: yes (accepted under the owner's delegation DL-0691, with research RQ-0211; independent security review to follow)
supersedes: none
superseded_by: none
---

# ADR-0129: Acknowledging no-recipient security notices

## Status

Accepted on 2026-11-30 by claude under the product owner's standing instruction DL-0691, backed by
RQ-0211. It adds a tenant-owned table, a permission, a route and a response field that concern a
fraud control, so it is a security record. An independent security review follows (DL-0691);
cross-provider review applies to the code. Decision log: DL-1195..DL-1199. Task: T-0289. Amends
ADR-0127 by addition only (ADR-0127 is not edited): its "no-recipient notices stay listed for good
until T-0289" and "only failed notices are counted" now read with this ADR.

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

### Consequences

- Good: the fallback check is recorded with who/when/how; the alert clears when every notice is
  acknowledged and delivered; the requester cannot silence it alone.
- Bad: a tenant whose only administrator requested the change must turn on small-team mode first.
- Neutral: one more table and two index-backed counts on `/auth/me` for administrators.

## Compliance and verification

| Check | Where |
|---|---|
| Append-only, one per notice, guard (status, role, requester, small team), RLS | `packages/modules/email/src/security-notice-acknowledgement.db.test.ts`, cross-tenant suite |
| Route statuses, permission, token scope, audit, `/auth/me` counts | `apps/api/src/security-notices/security-notices-acknowledge.db.test.ts`, `packages/shared/src/rbac/rbac.matrix.test.ts` |
| Screen and alert at 1440/390 with axe | `tests/e2e/web/security-notices.spec.ts` |

## Links

RQ-0211, RQ-0209, ADR-0127, ADR-0097, ADR-0092, ADR-0027, ADR-0026, DL-0691, T-0219, T-0220, T-0289.
