---
adr: 0151
title: "Connecting Salesforce from the product: LedgerForce makes the key pair, a pending key becomes active only after one good token exchange, one org per company once data has moved"
status: Accepted
date: 2026-12-27
author: claude
category: security
human_gate: yes (delegated, DL-0691) — independent security review done (PASS, 7 Low, 6 Info; .agent/evidence/T-0518/security-review-1.md), fixes DL-1855
supersedes: none (amends ADR-0007 on who makes the key; the uploaded-key path stays a library function with no route)
superseded_by: none
---

# ADR-0151: Connecting Salesforce from the product

## Status

Accepted, 2026-12-28 (T-0518), under the standing delegation of security ADRs (DL-0691), after an
independent security review (PASS, 7 Low, 6 Info; `.agent/evidence/T-0518/security-review-1.md`)
whose findings are fixed as recorded in DL-1855 and below. The text was brought in line with the
code before acceptance (decisions 1, 3, 5, 9, 10). Proposed 2026-12-27. Research: RQ-0271 (answered; Q5 moved to T-0520), RQ-0270 (G6,
G7, C1). Decisions: DL-1828 to DL-1830. The plan was accepted by the coordinator on 2026-12-27 with
five changes, all of which are in this ADR; two further points of 2026-12-27 (what an org change
resets, and one definition of "nothing moved" under a lock) are decisions 5a and 5b. The names in decision 7 are proposed to builder E for
T-0519, through the coordinator.

## Context and problem statement

`createJwtConnection` (T-0063) seals an uploaded private key, but no route calls it, so a customer
cannot connect Salesforce. Wizard step 5 then cannot be completed, and nothing flows in (RQ-0270 G6,
G7). Asking a business owner to make, hold and paste an RSA private key is unsafe and hard to do.
The worker's inbound path (T-0519) needs more from a connection than the store holds today: the org
id, the setup rows and a start/stop signal (RQ-0271 F2).

## Decision

1. **LedgerForce makes the key pair; no route accepts or returns a private key.**
   - "Prepare" generates an RSA 2048 key pair with `node:crypto` and seals the private key at once
     (envelope encryption, ADR-0018). The seal is AAD-bound to tenant, company, the key-pair row and
     the field.
   - It writes a self-signed X.509 v3 certificate (sha256WithRSAEncryption, CN `LedgerForce
     connection` (fixed: no company or personal name in a file that leaves LedgerForce), a random 16-byte positive serial, valid 12 months as design §5.2 says).
   - Only the certificate is offered for download and for upload into the customer's Salesforce
     External Client App.
   - The certificate writer is the minimal DER writer that already exists for tests
     (`testing/keys.ts`, DL-0108), moved into production code. No new runtime dependency. Tests
     check every certificate it writes against `node:crypto` `X509Certificate` (parse, `verify`
     with the public key, subject, dates, key size) and against `openssl x509 -text` and
     `openssl verify` where openssl is present (RQ-0271 F7).
   - `createJwtConnection` (upload) stays as a library function for scripts and tests; no route
     calls it.
2. **Two steps; a pending key is never a connection.**
   - "Prepare" writes a row in the new table `app.salesforce_key_pair` with status `pending`.
     Preparing again discards the earlier pending row of the company (`discarded`).
   - "Check and connect" takes the consumer key, the integration username and production or
     sandbox (`https://login.salesforce.com` / `https://test.salesforce.com`). It makes one token
     exchange with the pending key, in memory. Only when that succeeds does one transaction:
     - write the `app.salesforce_connection` row (`active`), with the private key sealed again under
       the connection row's AAD;
     - mark the key pair `used`;
     - supersede the earlier active row;
     - write the setup rows and the event (decision 7) and the audit entry.
   - `pending`, `discarded` and `used` key pairs never complete wizard step 5. The worker never
     reads them, because they are not in `salesforce_connection`.
3. **The check.** One token exchange (existing code; refusals keep their eleven codes and T-0320's
   plain words); `untrusted_instance_url` is refused (T-0314, T-0321). The answer must name an org,
   and on Test connection the connection's org (decision 5c): otherwise the result is `org_unknown`
   or `org_changed` and no token is stored. The result and the time are stored
   (`last_check_result`, `last_checked_at`). "Test connection" runs the same check on the active
   connection. **Not built here, for T-0520:** a describe of Account after the exchange (and with it
   a `package_missing` warning when the LedgerForce package fields are missing), and a cross-check
   of the sandbox choice against the instance host. Both need a real org to confirm their answers.
4. **The token host stays login/test.** A My Domain token endpoint (RQ-0271 Q5) goes to T-0520's
   check with a real org.
5. **One org per company once data has moved.**
   - The org id is parsed from the token response's `id` (`…/id/<orgId>/<userId>`) and stored
     (`org_id`), with `is_sandbox` (from the chosen environment; the cross-check against the
     instance host is T-0520's, decision 3).
   - While nothing has been imported from or written back to Salesforce for the company, another
     org may be connected (the wrong org was connected, or a sandbox was tried). Everything keyed to
     the old org is reset in the same transaction (decision 5b).
   - After that, another org is refused in plain words: "This key signs in to a different Salesforce
     org. Once customers, products or invoices have moved between LedgerForce and Salesforce, a
     company stays connected to the org it started with."
   - The screen (C3) says to try a sandbox in a separate LedgerForce, because its test customers
     would stay in the books.
5c. **Every token is checked against the connection's org** (security review 1 L1, L2, L5; DL-1855).
   - One helper, `orgOfGrant(recordedOrgId, grant)` in `token-client.ts`, is called by every way to
     a token: connect, `obtainAccessToken`, `getAccessToken` (the write-back) and Test connection.
     An answer that names no org, or another org than the recorded one, throws
     `SalesforceOrgMismatch` (permanent, `retryable: false`) before anything is stored or sent. Its
     message names both orgs, says that a refreshed sandbox is the usual cause and what to do; a
     write-back that meets it becomes a Sync issue at once.
   - `obtainAccessToken` releases its claim in its own committed transaction before it throws, so
     the next caller does not wait for the claim limit.
   - A connection without a recorded org (made by script before T-0518) learns it from the next
     successful exchange, before anything is read or written with the token. While it has none and
     data has moved, connecting any org is refused (`ORG_CHANGE_REFUSED`) until Test connection has
     recorded the org.
5a. **"Nothing moved yet" has one definition, in one function, under one lock** (coordinator, 2026-12-27).
   - `salesforceDataMoved(trx, companyId)` returns the first evidence found, or null. It looks at
     exactly these, for the company:
     0. an import or poll that has started (coordinator, 2026-12-28): any `app.salesforce_sync_object`
        row with `watermark`, `last_polled_at` or `deletes_checked_until` set, or `catch_up` true
        (T-0519's column);
     1. `app.salesforce_inbound_change`, any row (an inbound record was received and handled);
     2. `app.salesforce_event_inbox`, any row (a Pub/Sub event's effects committed);
     3. `app.salesforce_billing_source`, any row (a billing mirror was imported);
     4. `app.outbox_inbox` rows of a handler `salesforce.*` for an `app.outbox_event` of the company
        (a write-back's effect committed), and `app.salesforce_writeback_reconciled` for them;
     5. links to the org's records: `app.party.salesforce_account_id`,
        `app.party_contact.salesforce_contact_id`, `app.sales_invoice.salesforce_opportunity_id`
        and `app.product.salesforce_product2_id` (any non-null; the product column was found by the
        registry test, 2026-12-28).
     A reconciliation run that changed nothing (`app.salesforce_reconciliation_run`) is not
     evidence; its cursor is reset (5b).
   - The lock is T-0519's per-company inbound lock, one definition (`lockInbound(trx, companyId)`,
     `packages/connectors/salesforce/src/inbound/apply.ts`, ADR-0152 decision 3; superseding the
     separate org fence drafted here on 2026-12-27):
     - every apply transaction (import step, poll, resync, nightly replay) holds it. After taking
       it, it checks with `assertActiveOrg(trx, companyId, orgId)` that the active connection's
       `org_id` is still the org its token came from (the token helper returns `orgId`), and
       otherwise throws `SalesforceOrgChanged`, so the transaction rolls back. A page fetched outside
       any transaction before an org change is therefore never applied after it;
     - the write-back holds the connection row lock through `getAccessToken` in its transaction
       until T-0525. An org change supersedes that row, so the two wait for each other, and a
       committed write-back is evidence (item 4);
     - "check and connect" takes `lockInbound` and the active row lock before `salesforceDataMoved`.
       An import that has just started either commits first, and is then seen as evidence, or waits
       and is then refused because the org changed. It never lands the old org's data in a company
       now connected to another org.
   - Proven with two sessions: an import holding the inbound lock makes the org change wait and
     then be refused; an org change committed first makes the import roll back.
5b. **What an allowed org change resets** (registry `ORG_KEYED_STATE` in
    `packages/connectors/salesforce/src/org-state.ts`):

    | Table | Class | On an allowed org change |
    |---|---|---|
    | `salesforce_replay_cursor` | reset | `replay_id`, `committed_at` NULL (subscribe from LATEST; the polling full read covers history) |
    | `salesforce_resync_request` | reset | open requests resolved (`resolved_at` now); they name the old org's records |
    | `salesforce_sync_object` | reset | `watermark`, `next_poll_at`, `last_polled_at`, `last_poll_source`, `last_poll_records`, `last_poll_error`, `deletes_checked_until` NULL, `catch_up` false. The 0050 guard (watermark never backward) gets one exception: a reset to NULL by `resetOrgKeyedState`, under `lockInbound`. Only reachable while nothing moved (5a), so in practice the rows hold no watermark |
    | `salesforce_reconciliation` | reset | `next_run_at`, `writeback_checked_until`, `last_started_at` NULL |
    | `salesforce_inbound_change`, `salesforce_event_inbox`, `salesforce_billing_source`, `salesforce_billing_source_line`, `salesforce_writeback_reconciled`, `salesforce_reconciliation_run` | evidence or history | never reset; the first five block an org change (5a) |
    | `salesforce_billing_settings`, `salesforce_profile_mapping` | configuration | kept; the screen asks to check the won stages and Account types against the new org |
    | `salesforce_connection`, `salesforce_key_pair` | the connection | superseded or used as in decision 2 |
    | columns `party.salesforce_account_id`, `party_contact.salesforce_contact_id`, `sales_invoice.salesforce_opportunity_id`, `product.salesforce_product2_id` | evidence | never reset; block an org change |

    A database test lists every table in `app` whose name starts with `salesforce_`, and every
    column named `salesforce_%`, and fails for any that the registry does not classify. A table
    added later therefore fails until someone decides whether it is reset. The reset runs under
    `lockInbound` (coordinator, 2026-12-28). The first release polls only (ADR-0152), so the replay
    cursor and inbox rows exist only once T-0524 adds the stream; they are classified now. A second test checks
    that after an allowed change every reset column above is NULL.

6. **Replace and expiry without downtime.**
   - A replacement prepares a new key pair while the active connection keeps working. The new key
     is pending until its check passes; then it supersedes the old one in one transaction.
   - The certificate's `not_after` is stored. From 60 days before it, the connection view says
     `expiring_soon` and a Sync issue `salesforce_certificate_expiring` is opened, once per
     connection, through `raiseCertificateExpiryIssues(trx, asOf)`. The worker's daily schedule
     calls it (T-0519). This changes the design's 30-day alert to the coordinator's 60 days
     (DL-1829).
7. **Setup rows and events are written in the activation transaction** (names proposed to T-0519):
   - `app.salesforce_sync_object`: one row per inbound entity (Account, Contact, Product2,
     Opportunity, Order, OpportunityLineItem, OrderItem), mode `polling`, interval 900 s, overlap
     300 s, watermark null (the first full read). Existing rows are kept, except on an allowed org
     change, which resets their watermark to null.
   - `app.salesforce_reconciliation`: interval 86,400 s, `next_run_at` null (due now). An existing
     row is kept.
   - Outbox topics, aggregate type `salesforce_connection`, aggregate id the connection id, payload
     `{companyId, connectionId, orgId, isSandbox, previousConnectionId, orgChanged}` with no secret,
     username or consumer key:
     - `salesforce.connection.activated`: first connection of the company, or after a disconnect;
     - `salesforce.connection.replaced`: a new key for the same org, or an allowed org change
       (`orgChanged: true`);
     - `salesforce.connection.disconnected`.
   - T-0519 also sweeps active connections when it starts (`app.platform_active_tenant_ids`), so a
     lost event loses nothing.
8. **Token helper with no open transaction during the exchange, and disconnect** (coordinator,
   2026-12-28; ADR-0152 decision 4; supersedes the row-lock-only design drafted here).
   - `obtainAccessToken(db, kms, tenantId, connectionId, opts)`, used by T-0519. It works in three
     steps:
     1. Claim, in a short transaction. It locks the active row. A cached token younger than 15
        minutes is opened and returned. Otherwise, when there is no claim, or the claim is older
        than the claim limit (30 s, so a crash frees it), it writes
        `refresh_claim_id` (random) and `refresh_claimed_at` and commits. When another live claim
        exists, it waits briefly and starts again, so two workers make one exchange.
     2. Exchange, outside any transaction. It opens the sealed key in memory, signs, and calls the
        token endpoint.
     3. Store, in a short transaction. It locks the row again. Only when the row is still `active`
        and still holds this claim does it seal and store the token, set `org_id` if it is unset,
        and clear the claim. Otherwise the token is discarded and the caller gets
        `SalesforceConnectionNotFound`. A disconnect or a replaced key between steps 1 and 3
        therefore wins.
   - `getAccessToken(trx, …)` stays for the write-back until T-0525.
   - `disableConnection` locks the row, sets `disabled`, `disabled_at` and `disabled_by`, clears the
     cached token and the claim, and writes the event and the audit entry, all in one transaction.
     After it commits, no helper returns the cached token and no claim can store one. An apply
     transaction then fails `assertActiveOrg`. Imported records and cursors are kept.
   - Proven with two sessions:
     - two helpers at once make one exchange;
     - a crashed claim is taken over after the limit;
     - a disconnect, or a new key, between the claim and the store wins;
     - an apply transaction after a disconnect is refused.
8a. **`invoice_from`** (coordinator, 2026-12-28; the rule and the drafting are T-0519's, ADR-0152
    decision 5).
    - Column `app.salesforce_billing_settings.invoice_from date`, the name agreed with ADR-0152.
    - `PUT /setup/salesforce/billing` requires it. `GET` offers a default: the day of the first
      connection in the report time zone (`app.sod_settings.report_timezone`, default Australia/Sydney).
    - It must be a real date, not before the first tax settings row, and not after today plus one
      year.
    - A change is audited (before and after).
9. **Routes** (thin, `apps/api/src/setup/salesforce-connection.controller.ts`). Every POST/PUT needs
   an Idempotency-Key and is audited.

   | Route | Permission | Step-up | Does |
   |---|---|---|---|
   | `GET /setup/salesforce/connection` | `settings.read` | no | Active connection (org id, sandbox, login URL, username, consumer key masked to its last 4, instance origin, certificate status, last check) and the pending key pair (fingerprint, `not_after`). No secret, no token. |
   | `POST /setup/salesforce/connection/key-pairs` | `settings.setup.manage` | 300 s | Prepare. 201 with the certificate PEM, fingerprint and dates. A replay answers the same pending row. |
   | `GET /setup/salesforce/connection/key-pairs/:id/certificate` | `settings.read` | no | Certificate PEM as an attachment (public). |
   | `POST /setup/salesforce/connection` `{key_pair_id, consumer_key, username, environment}` | `settings.setup.manage` | 300 s | Check and connect. 201, or 200 replayed for the same key pair, username, consumer key and environment. Auth refusals 422 with code and plain words; `ORG_CHANGE_REFUSED` 409. |
   | `POST /setup/salesforce/connection/check` | `settings.setup.manage` | no | Test connection; updates the check columns and the token cache. Refused to API tokens (403 `token_not_allowed`). |
   | `POST /setup/salesforce/connection/disconnect` | `settings.setup.manage` | 300 s | Disconnect. |
   | `GET` / `PUT /setup/salesforce/billing` `{invoice_trigger, won_stages, invoice_from, confirm_invoice_from?}` | read / `settings.setup.manage` | 300 s when `invoice_from` moves earlier | `setBillingSetup`. Completes step 5 with an active connection. A day earlier than the one in force (saved, else the default, else today in the report time zone when never connected) drafts invoices for deals already won: it needs a 300 s step-up and `confirm_invoice_from` equal to the day (else 409 `INVOICE_FROM_EARLIER` with words naming the day), and is refused to API tokens (403 `token_not_allowed`). |

   - Connect and check run their own short transactions (`@OwnTransactions({ mutating: true })`,
     on the allow-list of DL-1855, the ADR-0108 amendment of security review 1 L7): no pooled
     connection or lock is held during the exchange (at most 15 s). The access checks are repeated
     in each transaction, and the request audit row is written with `AuditTrail.record` in the
     transaction that makes the change (the `beforeCommit` hook of `connectSalesforce` and
     `checkConnection`). This supersedes the request-transaction design of DL-1846.
   - A connect replay answers only a connection that is still active (security review 1 L4).
   - Prepare stores its Idempotency-Key on the key pair, so a replay answers the same row. The
     connector functions write no audit rows; the API's request row does, with masked details.
   - Without a key service the routes answer 503 `kms_not_configured` (ADR-0030).
   - Another tenant's company or key pair answers 404 (RLS).
   - The token client is injectable in `createApi`, so tests use the existing fake token endpoint.
10. **Secrets and personal data.**
    - The private key is never in a request, response, log line, audit row or error message.
    - The access token is never returned.
    - The username and consumer key are not secret, but they are personal or internal: the audit
      keeps only the last 4 characters of each (`…` and the last 4); they are not written to logs.
      The certificate is public.
11. **Data model** (migration 0124 on this branch, renumbered from 0123 at the merge of T-0464; the final number is settled at the merge with T-0516, additive):
    - the new table `app.salesforce_key_pair`:
      - tenant_id, company_id;
      - the sealed private key columns, as in 0017;
      - `certificate_pem`, `cert_sha256`, `cert_not_before`, `cert_not_after`;
      - status `pending|used|discarded`;
      - created_by, created_at, used_at, `connection_id`;
      - RLS ENABLE + FORCE; one pending row per company (partial unique index); lf_app may insert,
        select, and update only the status columns;
    - on `app.salesforce_connection`, new columns `refresh_claim_id`, `refresh_claimed_at`, `org_id` (CHECK `^00D[0-9A-Za-z]{12}([0-9A-Za-z]{3})?$`),
      `is_sandbox`, `key_pair_id`, `last_checked_at`, `last_check_result`, `disabled_at`,
      `disabled_by`.
    - No CHECK is dropped: a pending key is a row in its own table, not a new connection status.
    - Both tables join the cross-tenant suite.
    - Security review 1 L6 (DL-1855): a used key pair names a real connection of its company
      (foreign key `(tenant_id, company_id, connection_id)` to a new unique key on the
      connection), and a superseded or disabled connection never becomes active again (trigger,
      `check_violation`).

## Consequences

- A customer connects without ever handling a private key. The only thing that leaves LedgerForce is
  a public certificate.
- The certificate writer becomes production code and gets its own tests. It is small (about 80
  lines) and writes one fixed structure. A wrong encoding is caught by `X509Certificate` and
  openssl in tests, and by Salesforce's upload in T-0520.
- Rotation every 12 months needs a new certificate uploaded in Salesforce. The 60-day warning and
  the pending replacement keep the connection working meanwhile.
- One org per company after data has moved, like one GST basis per company (DL-1809). A move to
  another org is a later card.

## Alternatives considered

- **Upload a key pair made by the owner** (RQ-0270 C1 as first planned): rejected by the
  coordinator. It puts private key handling on a business owner.
- **A certificate library** (e.g. node-forge, @peculiar/x509): a new runtime dependency, which needs
  an ADR and supply-chain review, for a structure we already write and test.
- **A `pending` status in `salesforce_connection`**: it needs the 0017 status CHECK dropped and
  re-added (directive 6), and every reader (wizard, write-back, worker) would have to exclude it.
- **The salesforce CLI or openssl at run time**: an external binary in the API container, and the
  key would pass through files.
