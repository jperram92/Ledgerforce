---
id: RQ-0209
title: How are no-recipient security notices shown, should a contact added later receive them, and how are failing notices noticed outside Settings?
status: answered
opened: 2026-11-30
resolved: 2026-11-30
opened_by: claude
linked_tasks: [T-0219, T-0220]
linked_adrs: [ADR-0127, ADR-0097, ADR-0092, ADR-0030, ADR-0086]
superseded_by:
---

# RQ-0209 — Undeliverable security notices: visibility and the shell alert

## Question

T-0197 (ADR-0092) emails two security notices: `app.remittance_account_notice` (0072) and
`app.bank_detail_change_notice` (0025). When nobody is on record to receive one, the database writes
a single `no_recipient` row that the dispatcher never selects. T-0209 (ADR-0097) shows only
`failed` notices, on Settings → Failed security notices.

- **Q1 (T-0219).** If a contact is added after the change, should the old notice be sent to that
  contact (a fresh notice to the new address)?
- **Q2 (T-0219).** How, where and to whom are `no_recipient` notices shown, and what does the
  screen tell the administrator to do?
- **Q3 (T-0220).** Where does the shell show that notices are failing, without a new permission
  and without polling more than the shell already does? How cheap is the count?
- **Q4 (T-0220).** Which notices does that count include?

## Why it matters

The notice is a fraud control (design §6.5 rule 2; ADR-0030; ADR-0086 L2): it tells the person who
knew the old bank details that they changed, so business-email-compromise fraud is caught before a
payment. A notice that silently cannot be sent defeats the control. Sending it to the wrong person
(someone the fraudster added) also defeats it.

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | `Docs/solution-design/solution-design.md` §6.5 rule 2 | 2026-11-30 | primary (design) | "Supplier and employee bank details: requester ≠ verifier; 24-hour cooling-off …; automatic notice to the party's **previous** remittance contact." |
| S2 | `packages/db/migrations/0025_parties_bank_detail_change.sql` (column comment, `bank_detail_change_verify`) | 2026-11-30 | source code | `previous_remittance_contacts` is a "Snapshot at request time of the party's active remittance contacts with an email". At verification one notice per snapshot contact, else one `no_recipient` row. The notice guard allows only `pending/failed -> sent/failed`; a `no_recipient` row can never change. |
| S3 | `packages/db/migrations/0072_ar_remittance_hardening.sql` (`remittance_account_change_notify`) | 2026-11-30 | source code | Remittance notices go to every active Owner and Finance Admin at approval; with none, one `no_recipient` row. |
| S4 | `Docs/solution-design/solution-design.md` D1, §4.2, §5 mapping table | 2026-11-30 | primary (design) | Salesforce owns customers and contacts; "Contact + AccountContactRelation → Party contact with roles, SF → LF, master Salesforce". Contact roles include Remittance (suppliers). |
| S5 | NIST SP 800-63B-4, "Account Notifications" and authenticator binding (https://pages.nist.gov/800-63-4/sp800-63b/events/) | 2026-11-30 | standard | "When an authenticator is added, the CSP SHALL notify the subscriber via a mechanism independent of the transaction binding the new authenticator." "Events that require notification SHALL cause a notification to be sent to the notification addresses stored in the subscriber account." "The notification SHALL provide clear instructions … in case the recipient repudiates the event." |
| S6 | Odoo 17 `addons/mail/models/mail_notification.py` (https://raw.githubusercontent.com/odoo/odoo/17.0/addons/mail/models/mail_notification.py) | 2026-11-30 | source code (comparable OSS ERP) | Notification `failure_type` includes `("mail_email_missing", "Missing email address")`: a message with no address is a visible delivery failure, not silently dropped. |
| S7 | Odoo 17 `addons/mail/wizard/mail_resend_message.py` (https://raw.githubusercontent.com/odoo/odoo/17.0/addons/mail/wizard/mail_resend_message.py) | 2026-11-30 | source code (comparable OSS ERP) | The resend wizard lists the *same* partners the message failed for (`notification_status in ('exception','bounce')`), lets the user correct their email, and re-sends to them; it never adds new recipients. |
| S8 | `Docs/ui/principles.md` P8, P9, P13; `apps/web/src/Shell.tsx` header comment (G5) | 2026-11-30 | primary (project) | P8: weakened controls are visible, e.g. "Home shows the Controls card when exceptions > 0". P9: sync health is always in the top bar as a word. P13: no anonymous "Pending" badge; name who acts. Shell: "no icon sidebar, no search/bell/avatar (genericness G5)". |
| S9 | `apps/web/src/Shell.tsx`, `apps/web/src/App.tsx`; `grep -rln "'/auth/me'" tests/e2e` (33 specs) | 2026-11-30 | source code | The shell makes one request, `GET /auth/me`, on mount and on window focus (TanStack Query defaults, no interval). Every e2e spec fakes the API per path and fails on console errors; a new shell request would 404 in those fakes. |
| S10 | `packages/db/migrations/0025…` and `0072…` indexes `*_notice_pending_idx ON (tenant_id, created_at) WHERE status IN ('pending','failed')` | 2026-11-30 | source code | A count of `status = 'failed'` per tenant is answered from a partial index that holds only undelivered notices. |
| S11 | RQ-0179 (T-0209), ADR-0097 | 2026-11-30 | primary (project) | `security_notices.read` (Owner, Finance Admin, Auditor) reads the failure list; follow-ups T-0219 and T-0220. |

Primary Australian law sites (legislation.gov.au, ato.gov.au) are not reachable from this
environment and are not needed here: the question is a product control choice, not a legal rule.

## Findings

1. The notice's addressee is defined at request time: the *previous* remittance contacts (S1, S2).
   A contact added after the change did not know the old details and is not "previous". In the
   attack the control targets, the fraudster asks for the change by email; a contact added later —
   possibly from the same request — is exactly the channel that is not independent (S5).
2. Standards send change notices to the addresses already stored, through a channel independent of
   the change (S5). Comparable software re-sends a failed message only to its original recipients
   with a corrected address (S7); it never re-targets it to someone new.
3. `no_recipient` rows are immutable (S2, S3): no status change, no recipient. A later delivery
   would need a new notice row and a dispatcher path; nothing in the design asks for it.
4. Showing an address-less message as a delivery failure is what comparable software does (S6).
5. Contacts are mastered in Salesforce (S4); LedgerForce has no screen to add a party contact, and
   Purchases → Bank details lists only changes still waiting for verification, so it cannot show a
   verified change. A party synced from Salesforce has `salesforce_account_id`, and the company's
   active `app.salesforce_connection` row has the org's `instance_url` (0017). A Salesforce record
   opens at `<instance_url>/<record id>`, which Salesforce redirects to the record page (inference
   from long-standing platform behaviour; not re-verified here, confidence medium). For remittance
   notices, "nobody to tell" means no active Owner or Finance Admin: the fix is People and roles
   (`/settings/users`).
6. The shell already asks `GET /auth/me` on every page and on focus (S9). Adding a second shell
   request would double those calls and break every faked e2e spec; adding an optional field to
   `/auth/me` costs no request. The count of `failed` notices is a partial-index lookup (S10).
7. A `no_recipient` notice never resolves (F3). Counting it in a shell alert would show the alert
   forever with no action that clears it (P8 pairs a visible exception with an acknowledgement).
   Failed notices clear themselves once delivered.

## Conclusion / decision

- **Q1. No.** A contact added later does not receive the old notice, automatically or on request.
  The screen says so and tells the administrator to confirm the change by phone on a number the
  business already had before the change (the same out-of-band rule as verification), and to add a
  Remittance contact in Salesforce so the next change is emailed. Recorded in DL-1171.
- **Q2.** `GET /security-notices/no-recipient` (`security_notices.read`; Owner, Finance Admin,
  Auditor): every `no_recipient` notice of the tenant, newest first, with kind, id, context
  (company or supplier name), new account last 3 digits from the masked payload, created time, the
  change id and `salesforce_account_url` (supplier notices whose party is linked to Salesforce and
  whose company has an active connection, else null). Shown on the same Settings screen in a second
  table, "Not sent: no address on record", with why, what to do, and "Open <supplier> in
  Salesforce" (where contacts are added) or "People and roles" (`/settings/users`) for remittance
  notices. No acknowledgement in this card.
- **Q3.** An optional `attention.failed_security_notices` count on `GET /auth/me`, present only for
  holders of `security_notices.read` when the count is above zero. The shell shows a one-line alert
  under the top bar on every page (except the list itself): "N security notices could not be
  emailed …" with a link "Review failed security notices". Words, not a bell or a dot (G5, P13).
  No new permission, no new request, no interval.
- **Q4.** Only `failed` notices. Counting `no_recipient` notices needs an acknowledgement so the
  alert can clear; that is follow-up card T-0289.

## Confidence

`high` for Q1 (design text, schema and NIST read directly; comparable OSS behaviour read in
source). `high` for Q3/Q4 cost and request count (project source). `medium` for the alert wording
and placement (a UI choice following the project's principles; no single standard).

## Follow-ups

- T-0289: acknowledge a no-recipient notice (who, when, "phoned the supplier") so unacknowledged
  ones can join the shell alert.

**Affects:** packages/modules/email, apps/api (security-notices, auth/me), apps/web (notices screen,
shell), ADR-0127.
