---
id: RQ-0271
title: Connecting Salesforce from the product — what the connection API must hold so the worker's inbound path (T-0519) can run
status: answered
opened: 2026-12-27
resolved: 2026-12-27
opened_by: claude
linked_tasks: [T-0518, T-0519, T-0516]
linked_adrs: [ADR-0007, ADR-0018, ADR-0151]
superseded_by:
---

# RQ-0271 — Connect Salesforce from the product (T-0518)

Status `open` only for Q5 (a My Domain token endpoint). Every other question is answered from the
code on `claude/loving-lovelace-nozqpk` (d3e498c5) and RQ-0024, RQ-0036, RQ-0215, RQ-0270.

## Question

- **Q1.** What exists to build a connection API on (T-0063, T-0314, T-0321), and what is missing?
- **Q2.** What does the worker's inbound path (T-0519, RQ-0270 C2) need from a connection, and does
  the planned C1 API supply all of it?
- **Q3.** Replacing the key and disconnecting: what happens to the replay cursors, polling
  watermarks and imported records, and what if the new key belongs to another org?
- **Q4.** Permission, step-up, idempotency, audit, secrets and the plain words for each refusal.
- **Q5.** Must the token request be able to go to the org's My Domain host (with `aud` still
  login/test) for orgs that block login.salesforce.com?

## Findings

### F1 — What exists (Q1)

| Piece | Where | State |
|---|---|---|
| Sealed store: `createJwtConnection` (validates login URL, username, consumer key, RSA ≥ 2048 key matching the certificate; seals the key AAD-bound to tenant/company/row; the earlier active row becomes `superseded`) | `packages/connectors/salesforce/src/connection-store.ts:75` | built, tested; **no caller in `apps/`** (RQ-0270 G6) |
| `getAccessToken` (row lock, cached sealed token, re-sign after 15 min, stored host re-checked) and `invalidateAccessToken` | same file | built, used by the write-back |
| Token exchange with mapped refusals (`SalesforceAuthError`, eleven codes with hints, T-0320 plain words) | `token-client.ts` | built |
| Login URL: only `https://login.salesforce.com` / `https://test.salesforce.com` (code and 0017 CHECK) | `jwt.ts`, migration 0017 | built |
| Instance URL: only `https://<name>.my.salesforce.com`, branded `TrustedInstanceOrigin`; request functions accept only a checked origin | `instance-host.ts`, `request-origin.ts` (T-0314, T-0321) | built |
| Billing trigger: `setSalesforceBillingSettings` (object, won stages, billing format) | `billing/source.ts:86` | built; **no route** |
| Disconnect | — | **missing**: no function sets `status = 'disabled'` |
| Org id of the connection | — | **missing**: not stored. The token response carries it in `id` (`https://login.salesforce.com/id/<orgId>/<userId>`, RQ-0024 F3, fixture `oauth2-token-responses.json`), but `TokenGrant` drops it |
| Test-only token endpoint that verifies the RS256 signature with the uploaded certificate | `testing/fake-token-endpoint.ts` | built: the API tests can use it through an injected `HttpPost` |

Wizard step 5 (`packages/modules/setup/src/wizard-validators.ts:114`) passes with an `active`
connection row plus a `salesforce_billing_settings` row. So the API must write the row only after a
successful exchange (AC-1); otherwise an unchecked key completes the step.

### F2 — What T-0519 needs from a connection (Q2)

Read from the subscriber (`pubsub/subscriber.ts`, `client.ts`), the poller (`polling/poller.ts`),
the nightly run (`reconcile/nightly.ts`) and the closed-won source (`billing/source.ts`):

| # | Need | Supplied today? | C1 must |
|---|---|---|---|
| N1 | An active connection per company, and a token plus checked instance origin | yes (`getAccessToken`) | create it only after one good exchange |
| N2 | **The 18-character org id**, sent as `tenantid` on every Pub/Sub call | **no** | parse `id` from the token response, store it (new column `org_id`, additive migration), return it in the view |
| N3 | Which objects sync and how (`salesforce_sync_object`: CDC or polling per entity; watermark null = first full read) | no rows until someone calls `configureSyncObject` | seed the seven inbound entities (Account, Contact, Product2, Opportunity, Order, OpportunityLineItem, OrderItem) on first connect, in polling mode by default (works without CDC set up in the org); the mode can be changed later (T-0519 or C3) |
| N4 | The reconciliation schedule (`salesforce_reconciliation`) | no row | seed it on first connect (`configureReconciliation`, default daily, due now) |
| N5 | A signal to start or stop work for a company | none | write an outbox event in the same transaction: `salesforce.connection.activated` / `.replaced` / `.disconnected` (company, connection id, no secrets). T-0519 also sweeps active connections on start (enumerating tenants with `app.platform_active_tenant_ids`, 0064), so a lost event loses nothing |
| N6 | Cursors that stay valid: the replay cursor (0026), inbox and watermarks are keyed by company, not by connection row | yes, they survive a key replacement | refuse a replacement whose org id differs (F3) |
| N7 | The billing trigger | default (Opportunity, Closed Won) is used when no row exists | `PUT /setup/salesforce/billing` writes it (step 5) |
| N8 | The LedgerForce package installed in the org (fields such as `LF_Id__c`, T-0062), or polling's describe and the write-back fail later | not checked | the check (F4) describes Account once and reports a missing package in plain words, without refusing the save |
| N9 | The Pub/Sub endpoint | allowlisted default `api.pubsub.salesforce.com:7443` | nothing per connection |
| N10 | A stop that takes effect | `getAccessToken` reads only `active` rows | disconnect sets `disabled` and clears the cached token in one transaction; T-0519 ends its streams when the event comes or the next token call fails |

So C1 as planned in RQ-0270 gives T-0519 everything **only if N2–N5 and N10 are added**. Without
N2 the CDC subscriber cannot run at all. Without N3–N5 the worker has nothing to start from.

### F3 — Replace and disconnect (Q3)

- A replacement (new key, same org) is a new row; the old one becomes `superseded`. Cursors,
  watermarks and imported records stay, because they are keyed by company.
- A key for **another org** would carry on from the old org's replay id and watermark and match
  records by Salesforce id from a different org. That gives duplicate customers and wrong
  write-backs. Proposal: one org per company. A connection whose org id differs from the org the
  company was first connected to is refused in plain words: "This key signs in to a different
  Salesforce org. A company stays connected to one org." This follows the one-basis precedent
  (DL-1809). Moving to another org is a later card.
- A disconnect keeps every imported record and every cursor. Connecting the same org again later
  carries on from them (CDC replay ids older than 72 hours are refused by Salesforce, and the
  subscriber already falls back to polling plus the nightly replay, T-0065/T-0070).

### F4 — The check (AC-1, AC-2)

The check runs at save, at "test connection" and at key replacement: one token exchange through
the existing code, using the uploaded key in memory before it is saved. Then one REST describe of
Account on the checked instance origin. Results:
- `connected`;
- each `SalesforceAuthError` code with its hint (T-0320 words);
- `package_missing` (a warning, saved anyway);
- `untrusted_instance_url` (refused, T-0314).

The stored `last_checked_at` and `last_check_result` (new columns) show the state on the step-5
screen.

### F5 — Permission, step-up, idempotency, audit, secrets (Q4)

- **Permission**: `settings.setup.manage` (Owner and Finance Admin), as for bank accounts. The key
  gives read and write access to the customer's CRM, so every mutating route also needs a fresh
  step-up (300 s), as `POST /setup/bank-accounts` does.
- **Idempotency**: an Idempotency-Key on each POST/PUT. The replay record is the active row with the
  same certificate fingerprint, username and consumer key: the same request again answers 200
  `replayed`, and nothing is exchanged again.
- **Secrets**:
  - the private key is accepted only in the request body, PEM, at most 16 KiB (the 0017 limit);
  - it is never returned and never written to logs, audit rows or error messages; validation errors
    name the field, not the value;
  - 503 `kms_not_configured` without a key service (ADR-0030).
- **Audit**: the login URL, the username, the consumer key masked to its last 4 characters, the
  certificate fingerprint and expiry, the org id and the check result. Never the key or the token.
- **Host rules**: the login URL is one of the two (T-0063). The instance URL comes only through
  `trustedInstanceOrigin` (T-0314, T-0321).
- **Cross-tenant**: another tenant's company answers 404 (RLS). The new columns join the
  cross-tenant suite.

### F6 — My Domain token endpoint (Q5) — open

Secondary sources (a simple-salesforce issue) say that with My Domain the token request may go to
`https://<name>.my.salesforce.com/services/oauth2/token`, while `aud` must stay
`https://login.salesforce.com` or `https://test.salesforce.com` ("invalid audience" otherwise).
Orgs that turn off login through login.salesforce.com may need this. The connector ties the token
host to the audience (`tokenEndpoint(audience)`).

The Salesforce help pages could not be fetched from this session (help.salesforce.com is not in its
allowed network). To settle it, read the "OAuth 2.0 JWT Bearer Flow for Server-to-Server
Integration" help page and record a scratch-org exchange, as RQ-0024 asked. Until then T-0518 keeps
login/test as the token host. If a My Domain host is needed, it must pass the same
`.my.salesforce.com` check as the instance URL.

### F7 — LedgerForce can make the key pair and certificate without a new dependency (addendum)

`node:crypto` makes RSA key pairs and signs; it parses certificates (`X509Certificate`) but cannot
write one. The repository already has a minimal self-signed X.509 v3 DER writer for tests
(`packages/connectors/salesforce/src/testing/keys.ts`, DL-0108). A probe on 2026-12-27 (2048-bit
key, CN "LedgerForce Harbour Co", two years) was parsed and verified by `X509Certificate`
(`verify(publicKey)` true, subject, dates, 2048 bits), read by `openssl x509 -text` (OpenSSL 3.0.13,
v3, sha256WithRSAEncryption) and accepted by `openssl verify`. Sound without a dependency; the
writer moves into production code with tests against both. Salesforce's acceptance of the upload is
part of T-0520's real-org check.

### F8 — Coordinator's decision (2026-12-27)

N1–N10, one org per company, active only after one good exchange, a warning for a missing package,
token host login/test (Q5 moved to T-0520 and closed here with that limit). Changes: LedgerForce
makes the key (F7) in two steps; another org allowed while nothing moved, `is_sandbox` stored;
username and consumer key masked in the audit, not logged; disconnect during work tested with two
sessions; setup rows and events in the activation transaction. ADR-0151 records them.

### F9 — The clicks in Salesforce Setup for the screen's step 2 (2026-12-28, coordinator screen point 3)

The names on the screen come from Salesforce's documentation for External Client Apps, read as
search extracts (developer.salesforce.com could not be opened from this session; DNS refused).
They have not been checked in a real org; T-0520 confirms or corrects them.

- Setup, Quick Find **External Client App Manager**; open the app or **New External Client App**
  (S-ECA1, S-ECA2).
- **Settings** tab, **OAuth Settings**, **Edit**: scope **Manage user data via APIs (api)** (S-ECA3,
  a vendor guide; Salesforce's own page for the label was not seen), **Enable JWT Bearer Flow** and
  the certificate upload (S-ECA1, S-ECA3, S-ECA4).
- **Policies** tab, **Edit**, **OAuth Policies**, **Permitted Users**: **Admin approved users are
  pre-authorized**, then the profile or permission set of the integration user (S-ECA1, S-ECA4;
  without it Salesforce answers "user hasn't approved this consumer", RQ-0024 S7).
- **Settings** tab, **OAuth Settings**, **Consumer Key and Secret**, after a code sent by email
  (S-ECA2, S-ECA5).

## Conclusion / plan for T-0518 (for the coordinator)

Written before F8; ADR-0151 supersedes items 1 and 2.


1. **Connector** (`packages/connectors/salesforce`):
   - `TokenGrant.orgId` parsed from `id`;
   - `checkJwtCredentials(input, http)`: exchange plus describe, before anything is stored;
   - `disableConnection(trx, companyId)`;
   - store `org_id`, `last_checked_at` and `last_check_result`;
   - refuse another org;
   - seed the sync objects and the reconciliation row on first connect;
   - write the outbox events.
   Migration (additive): the three columns plus a CHECK on `org_id` (`^00D[0-9A-Za-z]{12}([0-9A-Za-z]{3})?$`).
2. **API** (`apps/api/src/setup/salesforce-connection.controller.ts`), thin:
   - `GET /setup/salesforce/connection` (`settings.read`): the view, no secrets;
   - `POST /setup/salesforce/connection` (save or replace; check first, then store);
   - `POST /setup/salesforce/connection/check` (test; updates the check columns and the token cache);
   - `POST /setup/salesforce/connection/disconnect`;
   - `GET` and `PUT /setup/salesforce/billing` (trigger object, won stages).
   Each POST/PUT needs `settings.setup.manage`, an Idempotency-Key and an audit entry; the three
   connection POSTs also need step-up. `createApi` gets an injectable Salesforce `HttpPost` for tests
   (the fake token endpoint).
3. **ADR-0151** (security plus public API): the routes, one org per company, polling as the default
   mode, the events. Needs an independent security review (private key upload).
4. **Tests** (RED first): connector db tests; api-db tests for each route:
   - permission and step-up refusals;
   - replay;
   - another org refused;
   - each auth refusal in plain words;
   - no secret in any response, audit row or log line (a log capture);
   - cross-tenant 404;
   - wizard step 5 completes.
   The T-0516 end-to-end test gains the connect step.
5. **Scenarios**: SS-PLAT-578 (connect, check, replace, disconnect with a sealed key) and
   SS-PLAT-579 (billing trigger completes step 5; one org per company). DL-1828 to DL-1830.
6. **Size**: about 400 lines of product code plus tests, as the card says. The screen is C3.

## Sources consulted

- Code on d3e498c5: the files named in F1 and F2; migrations 0017, 0026, 0050, 0052, 0053, 0064.
- RQ-0024 (JWT bearer flow; token response fields), RQ-0036 (Pub/Sub metadata: `tenantid` = org id;
  reference client pozil/pub-sub-api-node-client), RQ-0215 (instance hosts), RQ-0270 (G6, G7, C1–C3).
- simple-salesforce issue #672 (My Domain token URL, `aud` login/test only) — secondary; Q5 open.
- S-ECA1 Salesforce, "Configure a JWT Bearer Flow" (Analytics SDK guide),
  https://developer.salesforce.com/docs/analytics/sdk/guide/sdk-setup-auth-extended.html — search extract, 2026-12-28.
- S-ECA2 Salesforce, "Create an External Client App in Your Org" (Salesforce DX guide),
  https://developer.salesforce.com/docs/platform/sfdx-dev/guide/sfdx-dev-auth-eca.html — search extract, 2026-12-28.
- S-ECA3 Cloudaware, "Ext client app with JWT bearer flow",
  https://docs.cloudaware.com/automation/ca-apis/connect-to-cloudaware-cmdb/ext-client-app-with-jwt-bearer-flow/ — secondary, search extract.
- S-ECA4 Snowflake, "Openflow Connector for Salesforce Bulk API: Set up Salesforce",
  https://docs.snowflake.com/user-guide/data-integration/openflow/connectors/salesforce-bulk-api/setup-salesforce — secondary, search extract.
- S-ECA5 Salesforce, "Create an OAuth-Enabled External Client App" (headless identity guide),
  https://developer.salesforce.com/docs/platform/headless-identity-impl-guide/guide/headless-identity-get-consumer-key.html — search extract.
