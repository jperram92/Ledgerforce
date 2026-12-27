---
adr: 0151
title: "Connecting Salesforce from the product: LedgerForce makes the key pair, a pending key becomes active only after one good token exchange, one org per company once data has moved"
status: Proposed
date: 2026-12-27
author: claude
category: security
human_gate: yes (delegated, DL-0691) — independent security review before acceptance
supersedes: none (amends ADR-0007 on who makes the key; the uploaded-key path stays a library function with no route)
superseded_by: none
---

# ADR-0151: Connecting Salesforce from the product

## Status

Proposed, 2026-12-27 (T-0518). Research: RQ-0271 (answered; Q5 moved to T-0520), RQ-0270 (G6,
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
     <company legal name>`, a random 16-byte positive serial, valid 12 months as design §5.2 says).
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
   plain words), then one describe of Account on the checked instance origin:
   - when the LedgerForce package fields are missing, the check answers `package_missing` as a
     warning, and the connection is still saved;
   - `untrusted_instance_url` is refused (T-0314, T-0321).
   The result and the time are stored (`last_check_result`, `last_checked_at`). "Test connection"
   runs the same check on the active connection.
4. **The token host stays login/test.** A My Domain token endpoint (RQ-0271 Q5) goes to T-0520's
   check with a real org.
5. **One org per company once data has moved.**
   - The org id is parsed from the token response's `id` (`…/id/<orgId>/<userId>`) and stored
     (`org_id`), with `is_sandbox` (from the chosen environment, cross-checked against the
     instance host).
   - While nothing has been imported from or written back to Salesforce for the company, another
     org may be connected (the wrong org was connected, or a sandbox was tried). Everything keyed to
     the old org is reset in the same transaction (decision 5b).
   - After that, another org is refused in plain words: "This key signs in to a different Salesforce
     org. Once customers, products or invoices have moved between LedgerForce and Salesforce, a
     company stays connected to the org it started with."
   - The screen (C3) says to try a sandbox in a separate LedgerForce, because its test customers
     would stay in the books.
5a. **"Nothing moved yet" has one definition, in one function, under one lock** (coordinator, 2026-12-27).
   - `salesforceDataMoved(trx, companyId)` returns the first evidence found, or null. It looks at
     exactly these, for the company:
     1. `app.salesforce_inbound_change`, any row (an inbound record was received and handled);
     2. `app.salesforce_event_inbox`, any row (a Pub/Sub event's effects committed);
     3. `app.salesforce_billing_source`, any row (a billing mirror was imported);
     4. `app.outbox_inbox` rows of a handler `salesforce.*` for an `app.outbox_event` of the company
        (a write-back's effect committed), and `app.salesforce_writeback_reconciled` for them;
     5. links to the org's records: `app.party.salesforce_account_id`,
        `app.party_contact.salesforce_contact_id` and `app.sales_invoice.salesforce_opportunity_id`
        (any non-null).
     A reconciliation run that changed nothing (`app.salesforce_reconciliation_run`) is not
     evidence; its cursor is reset (5b).
   - The lock is a per-company Salesforce org fence, built like the BAS recording fence
     (`packages/db/src/salesforce-org-fence.ts`, transaction advisory lock):
     - every transaction that commits data from or to Salesforce takes it shared, through
       `holdSalesforceOrgFence(trx, companyId, orgId)`. It then checks that the active connection's
       `org_id` is still the org its token came from (`getAccessToken` returns `orgId`), and
       otherwise throws `SalesforceOrgChanged`, so the transaction rolls back. These are: the Pub/Sub
       apply transaction, the polling apply transaction, the billing-source import, the write-back
       and the nightly reconciliation's writes;
     - "check and connect" takes the fence exclusively before `salesforceDataMoved`. An import that
       has just started either commits first, and is then seen as evidence, or waits and is then
       refused because the org changed. It never lands the old org's data in a company now
       connected to another org.
   - Proven with two sessions: an import holding the fence makes the org change wait and then be
     refused; an org change committed first makes the import roll back.
5b. **What an allowed org change resets** (registry `ORG_KEYED_STATE` in
    `packages/connectors/salesforce/src/org-state.ts`):

    | Table | Class | On an allowed org change |
    |---|---|---|
    | `salesforce_replay_cursor` | reset | `replay_id`, `committed_at` NULL (subscribe from LATEST; the polling full read covers history) |
    | `salesforce_resync_request` | reset | open requests resolved (`resolved_at` now); they name the old org's records |
    | `salesforce_sync_object` | reset | `watermark`, `next_poll_at`, `last_polled_at`, `last_poll_source`, `last_poll_records`, `last_poll_error` NULL; the 0050 guard (watermark never backward) gets one exception, a reset to NULL inside `resetOrgKeyedState`, marked by a transaction-local setting the guard checks together with an exclusive fence holder |
    | `salesforce_reconciliation` | reset | `next_run_at`, `writeback_checked_until`, `last_started_at` NULL |
    | `salesforce_inbound_change`, `salesforce_event_inbox`, `salesforce_billing_source`, `salesforce_billing_source_line`, `salesforce_writeback_reconciled`, `salesforce_reconciliation_run` | evidence or history | never reset; the first five block an org change (5a) |
    | `salesforce_billing_settings`, `salesforce_profile_mapping` | configuration | kept; the screen asks to check the won stages and Account types against the new org |
    | `salesforce_connection`, `salesforce_key_pair` | the connection | superseded or used as in decision 2 |
    | columns `party.salesforce_account_id`, `party_contact.salesforce_contact_id`, `sales_invoice.salesforce_opportunity_id` | evidence | never reset; block an org change |

    A database test lists every table in `app` whose name starts with `salesforce_`, and every
    column named `salesforce_%`, and fails for any that the registry does not classify. A table
    added later therefore fails until someone decides whether it is reset. A second test checks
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
8. **Disconnect.**
   - `disableConnection` takes the connection row lock (`FOR UPDATE`, as `getAccessToken` does),
     sets `disabled`, `disabled_at` and `disabled_by`, and clears the cached token, in one
     transaction with the event and the audit entry.
   - A write-back or import holding the row lock finishes first. One that already has a token in
     memory may finish its current request. After the disconnect commits, `getAccessToken` finds no
     active row, so nothing uses the cached token again.
   - Imported records and cursors are kept.
   - Proven with two sessions (a token call holding the lock, then a disconnect).
9. **Routes** (thin, `apps/api/src/setup/salesforce-connection.controller.ts`). Every POST/PUT needs
   an Idempotency-Key and is audited.

   | Route | Permission | Step-up | Does |
   |---|---|---|---|
   | `GET /setup/salesforce/connection` | `settings.read` | no | Active connection (org id, sandbox, login URL, username, consumer key masked to its last 4, instance origin, certificate status, last check) and the pending key pair (fingerprint, `not_after`). No secret, no token. |
   | `POST /setup/salesforce/connection/key-pairs` | `settings.setup.manage` | 300 s | Prepare. 201 with the certificate PEM, fingerprint and dates. A replay answers the same pending row. |
   | `GET /setup/salesforce/connection/key-pairs/:id/certificate` | `settings.read` | no | Certificate PEM as an attachment (public). |
   | `POST /setup/salesforce/connection` `{key_pair_id, consumer_key, username, environment}` | `settings.setup.manage` | 300 s | Check and connect. 201, or 200 replayed for the same key pair, username, consumer key and environment. Auth refusals 422 with code and plain words; `ORG_CHANGE_REFUSED` 409. |
   | `POST /setup/salesforce/connection/check` | `settings.setup.manage` | no | Test connection; updates the check columns and the token cache. |
   | `POST /setup/salesforce/connection/disconnect` | `settings.setup.manage` | 300 s | Disconnect. |
   | `GET` / `PUT /setup/salesforce/billing` `{invoice_trigger, won_stages}` | read / `settings.setup.manage` | no | `setSalesforceBillingSettings`. Completes step 5 with an active connection. |

   - Without a key service the routes answer 503 `kms_not_configured` (ADR-0030).
   - Another tenant's company or key pair answers 404 (RLS).
   - The token client is injectable in `createApi`, so tests use the existing fake token endpoint.
10. **Secrets and personal data.**
    - The private key is never in a request, response, log line, audit row or error message.
    - The access token is never returned.
    - The username and consumer key are not secret, but they are personal or internal: the audit
      masks them (username `a***@domain`, consumer key last 4); they are not written to logs. The
      certificate is public.
11. **Data model** (migration 0122, additive):
    - the new table `app.salesforce_key_pair`:
      - tenant_id, company_id;
      - the sealed private key columns, as in 0017;
      - `certificate_pem`, `cert_sha256`, `cert_not_before`, `cert_not_after`;
      - status `pending|used|discarded`;
      - created_by, created_at, used_at, `connection_id`;
      - RLS ENABLE + FORCE; one pending row per company (partial unique index); lf_app may insert,
        select, and update only the status columns;
    - on `app.salesforce_connection`, new columns `org_id` (CHECK `^00D[0-9A-Za-z]{12}([0-9A-Za-z]{3})?$`),
      `is_sandbox`, `key_pair_id`, `last_checked_at`, `last_check_result`, `disabled_at`,
      `disabled_by`.
    - No CHECK is dropped: a pending key is a row in its own table, not a new connection status.
    - Both tables join the cross-tenant suite.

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
