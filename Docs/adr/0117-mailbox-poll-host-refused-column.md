---
adr: 0117
title: "Bills mailbox poll: a destination-guard refusal is stored in host_refused_at and shown as host_not_allowed"
status: Accepted
date: 2026-11-30
author: claude
category: data
human_gate: no (data-model change; the security rules it records are ADR-0111 and its addendum, unchanged)
supersedes: none
superseded_by: none
---

# ADR-0117: A refused mailbox host gets its own column

## Status

Accepted on 2026-11-30 by claude. It adds a column, a CHECK and a grant to
`app.bill_inbox_mailbox` (data model), so design §10.6 requires this record. Task: T-0251.
Decision log: DL-1070..DL-1072. It implements ADR-0111 rule 3 (the poller uses the destination
guard) for the stored status and replaces the DL-0998 stop-gap (refusal stored as
`connect_failed`). ADR-0111 and its addendum are not edited, and their security rules are
unchanged.

## Context and problem statement

Since T-0237's security fixes (DL-0998), the worker's poller has connected through
`guardedImapConnector`: port 993 only, no localhost, no non-public IP literal, and a pinned
connection to the address that was checked. Two different refusals reach the poller:

1. **Refused outright** (`MailboxDestinationError`, class `host_not_allowed`). The stored host is
   `localhost`, a non-public IP literal, or the port is not 993. Such a row can exist when it was
   saved while the install switch `LF_MAILBOX_ALLOW_PRIVATE_HOSTS` was on and the switch was later
   turned off, or when it was written before the API's host check. The tenant typed this value
   and can see it, so naming the class reveals nothing.
2. **A name that resolves to a non-public address.** Security review r13 F4 (DL-1015) requires this
   to answer `connect_failed`, exactly like a name that does not resolve. Otherwise a tenant could
   find out which internal names exist in the deployment's split-horizon DNS.

The stop-gap stored (1) as `connect_failed` because the `last_error` CHECK from migration 0074
does not allow `host_not_allowed`. That CHECK cannot be widened. The migration runner refuses
`DROP CONSTRAINT`, and adding a second CHECK can only narrow the allowed values, because
PostgreSQL requires every CHECK on a row to pass (PostgreSQL 17 manual, §5.5.1 "Check
Constraints"; `ALTER TABLE … ADD table_constraint`).

## Decision drivers

- Forward-only, additive migrations (AGENTS.md §0.6). No DROP, no RENAME, no type change.
- Keep the F4 oracle closed: only refusal (1) may be shown as `host_not_allowed`.
- One outcome per poll, and the read model shows the latest one.
- Follow the precedent of `secret_rotation_failed_at` (migration 0086, ADR-0108), which solved
  the same CHECK limit for `token_rotation_failed`.

## Considered options

1. **Column `host_refused_at timestamptz`** (chosen). The poller sets it to the poll time when
   the guard refuses, with `last_error` NULL, and clears it after any other outcome. A CHECK
   `host_refused_at IS NULL OR last_error IS NULL` enforces one outcome. The module's view
   reports `lastError = last_error ?? (host_refused_at ? 'host_not_allowed' : null)`.
2. **A new error-class column `poll_error`** with a wider CHECK, with `last_error` marked
   deprecated. This is the canonical add–backfill–deprecate pattern. But FORCE RLS hides the rows
   from the migrator, so no backfill is possible in SQL. Every reader would have to coalesce two
   columns, and the next new class would hit the same CHECK limit again.
3. **A class lookup table plus a foreign key.** New classes would be added by inserting a row,
   with no migration on the mailbox table. This is the most extensible option, but too much scope
   for one class, and it changes every writer.
4. **Keep the stop-gap** (`connect_failed`). An administrator would be told to check the server
   name when the real problem is the port or a private literal. Rejected: that is the card's
   acceptance criterion.

## Decision outcome

Option 1, in migration 0091:

- `ADD COLUMN host_refused_at timestamptz` (nullable, no default) with a column comment.
- `ADD CONSTRAINT bill_inbox_mailbox_host_refused_ck CHECK (host_refused_at IS NULL OR last_error IS NULL)`.
  Existing rows have NULL, so the constraint validates at once.
- `GRANT UPDATE (host_refused_at)` to `lf_app`. It is not a secret column, so the 0083 secret
  guard ignores it. RLS ENABLE + FORCE and `tenant_isolation` from 0074 still apply.
- The poller records `MailboxDestinationError` (`ImapConnectRefusal`) as `host_not_allowed`
  through this column. A name with a non-public address still throws `ImapError('connect_failed')`
  inside the guard and is stored as `connect_failed`. Clearing on a token-rotation failure keeps
  the one-outcome rule.
- The API passes the class through unchanged. The Settings screen explains it as a poll status
  ("connects only to a mail server's public address on port 993, not to localhost or a private or
  internal network address").

If a further class is ever needed, option 3 should be preferred over another one-off column
(note for future work, no card yet).

### Consequences

- Good: administrators see the real reason (port or private literal), the F4 oracle stays closed,
  and the migration is purely additive.
- Bad: the stored state is split over `last_error`, `secret_rotation_failed_at` and
  `host_refused_at`. Readers must use the module's view (or the API), not the raw column.

## Validation

`packages/modules/ap/src/inbox-mailbox-host-refused.db.test.ts` (SS-PLAT-218..220),
`inbox-mailbox-guard.db.test.ts` (SS-PLAT-207, now `host_not_allowed`),
`apps/api/src/ap/bills-mailbox.db.test.ts` (SS-PLAT-219/220 via the API),
`apps/web/src/settings/mailbox-logic.test.ts` and `tests/e2e/web/settings-bills-mailbox.spec.ts`
(SS-PLAT-219 screen). Evidence: `.agent/evidence/T-0251/`.

## Links

ADR-0111 (rules 2–3, addendum), ADR-0108 (0086 precedent), RQ-0193, DL-0998, DL-1015, DL-1070..1072.
