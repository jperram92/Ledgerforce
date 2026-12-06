---
adr: 0127
title: "Undeliverable (no-recipient) security notices are listed; failing notices are counted on /auth/me for a shell alert"
status: Accepted
date: 2026-11-30
author: claude
category: security
human_gate: yes (accepted under the owner's delegation DL-0691, with research RQ-0209)
supersedes: none
superseded_by: none
---

# ADR-0127: Undeliverable security notices and the failing-notices shell alert

## Status

Accepted on 2026-11-30 by claude under the product owner's standing instruction DL-0691, backed by
RQ-0209. It adds one API route and one optional response field (public API, design §10.6) that
expose security-control information, so it is a security record. No table, migration or permission
is added. Cross-provider review by codex still applies to the code. Decision log: DL-1170..DL-1175.
Tasks: T-0219, T-0220. Amends ADR-0097 by addition only (ADR-0097 is not edited).

## Context and problem statement

A security notice (ADR-0092) with nobody to receive it is written as `no_recipient` and never sent;
ADR-0097's list shows only `failed` notices, so nobody learns of it (T-0219). And the failed list is
seen only by someone who opens Settings (T-0220).

## Decision drivers

- The notice's addressee is the *previous* remittance contact, snapshotted at request time
  (design §6.5 rule 2, migration 0025); standards notify stored addresses through a channel
  independent of the change (NIST SP 800-63B-4; RQ-0209 S5).
- `no_recipient` rows are immutable and never resolve; failed rows resolve when delivered.
- Contacts are mastered in Salesforce (design D1); LedgerForce has no contact editor.
- The shell makes one request (`GET /auth/me`) and every e2e spec fakes the API per path (RQ-0209 F6).
- Same readers as ADR-0097: `security_notices.read` (Owner, Finance Admin, Auditor).

## Considered options

1. **Q1 — re-target the old notice to a contact added later.** Rejected: that contact is not the
   previous contact and may have been added by the requester (not independent); comparable software
   only re-sends to the original recipient (RQ-0209 S7).
2. **List no-recipient notices on the same screen, read-only, with where to act** (chosen).
3. **Shell count by a new route** (`GET /security-notices/failed/count`) polled by the shell.
   Rejected: a second request on every page and focus; every faked e2e spec would 404 on it.
4. **Shell count as an optional field on `GET /auth/me`** (chosen).
5. Count `no_recipient` notices too. Rejected for now: the alert could never clear without an
   acknowledgement (follow-up T-0289).

## Decision outcome

- **No re-send.** A contact added after a change never receives that change's notice. The screen
  tells the administrator to confirm by phone on a number held before the change and to add a
  Remittance contact in Salesforce for next time.
- **`GET /security-notices/no-recipient`** (`security_notices.read`): `{ notices: [{ kind, id,
  context, account_last3, created_at, change_id, salesforce_account_url }] }`, newest first,
  RLS-scoped to the tenant. `salesforce_account_url` is `<instance_url>/<Account id>` from the
  company's active Salesforce connection and the party's `salesforce_account_id`, else null.
  Account numbers only as the last 3 digits from the masked payload; there is no recipient to mask.
- **`GET /auth/me`** gains `attention: { failed_security_notices: n }` only when the caller holds
  `security_notices.read` (effective permissions, so an API token without the scope gets nothing)
  and `n > 0`; otherwise the body is unchanged. `n` counts `status = 'failed'` rows of both notice
  tables in the tenant (partial index `*_notice_pending_idx`).
- **Web.** Settings → Failed security notices gains a second table "Not sent: no address on record"
  with why and what to do, and "Open <supplier> in Salesforce" (contacts live there) or "People
  and roles" (`/settings/users`). The shell shows a one-line alert under the top bar on every page except
  that list: "N security notice(s) could not be emailed" and a link "Review failed security
  notices". Words only (no bell, no dot; G5, P13).

### Amendment after security review r16 (2026-12-06, T-0300, DL-1213, DL-1261, DL-1262)

- "Open in Salesforce" is returned by the module and rendered by the web only for an https
  instance URL on `*.salesforce.com` or `*.force.com` without port or credentials; any other
  address gives no link (m-4, RQ-0214 Q1, SS-PLAT-262).
- An API token never receives the `/auth/me` counts: the route is session-only (ADR-0027); a test
  holds that for a token with and without `security_notices.read` (m-3, SS-PLAT-262).

### Consequences

- Good: an undeliverable fraud-control notice reaches the administrators; failing notices are seen
  from any page; no extra request, permission or table.
- Bad: `/auth/me` now reads two more tables for administrators (index-backed counts).
- Neutral: no-recipient notices stay listed for good until T-0289 adds acknowledgement.

## Compliance and verification

| Check | Where |
|---|---|
| Listing, readers, tenant isolation, masking | `packages/modules/email/src/security-notice-retry.db.test.ts`, `apps/api/src/security-notices/security-notices-undeliverable.db.test.ts` |
| `/auth/me` count only for readers, only when > 0 | `apps/api/src/security-notices/security-notices-undeliverable.db.test.ts` |
| Screen, links, shell alert at 1440 and 390 with axe | `tests/e2e/web/security-notices.spec.ts` |

## Links

RQ-0209, RQ-0179, ADR-0097, ADR-0092, ADR-0086, ADR-0030, DL-0691, T-0209, T-0219, T-0220, T-0289.
