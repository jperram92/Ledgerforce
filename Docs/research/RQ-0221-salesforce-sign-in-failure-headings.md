---
id: RQ-0221
title: Which Salesforce sign-in and connection-setting failures can reach the Sync issues inbox, what does each mean, and who should do what to fix it?
status: answered
opened: 2026-12-06
resolved: 2026-12-06
opened_by: claude
linked_tasks: [T-0320]
linked_adrs: [ADR-0007, ADR-0040]
superseded_by:
---

# RQ-0221 — Plain-language headings and next steps for Salesforce sign-in failures

## Question

- **Q1.** Which errors can the Salesforce connector throw while it signs in (before any record is
  sent), and which of them can end up as a Sync issue?
- **Q2.** What exactly does a Sync issue store for them (`describeFailure`, packages/outbox), and
  does it contain a token, an assertion or a host that was not stored before?
- **Q3.** What does each failure mean, and what should an administrator do — who (the Salesforce
  admin in Salesforce Setup, or whoever runs the LedgerForce server) and where?
- **Q4.** Where should the mapping live: expose the code as `kind` on the error (connector /
  outbox), or map `name` + code in the web?

## Why it matters

Today every sign-in failure shows "Something went wrong while sending" (T-0314 DL-1281). A
non-accountant owner (design §1) cannot act on "salesforce auth failed (not_preauthorized)". UI
principle P9 says sync failures land in the inbox "with the error in plain words"; P12 says plain
words first. The `untrusted_instance_url` refusal (T-0314, RQ-0215) is a security event that must
be explained without alarming and without naming anything new.

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | `grep -rn "SalesforceAuthError(\|SalesforceConfigError(" packages apps` (packages/connectors/salesforce/src/token-client.ts, jwt.ts, certificate.ts, connection-store.ts, request-origin.ts, pubsub/client.ts) | 2026-12-06 | primary (project code) | `SalesforceAuthErrorCode` has 11 codes: `not_preauthorized`, `invalid_audience`, `invalid_assertion`, `invalid_user`, `ip_restricted`, `invalid_grant`, `invalid_client`, `unsupported_grant_type`, `token_endpoint_unavailable`, `malformed_response`, `untrusted_instance_url`. The message is `salesforce auth failed (<code>): <hint>`; `retryable` only for `token_endpoint_unavailable`; `description` (Salesforce's `error_description`, or the refused host) is a separate field. `SalesforceConfigError` has no code; its messages: `connection has no JWT bearer key`, `audience must be https://login.salesforce.com or https://test.salesforce.com, got "…"`, `private key is not a readable PEM key`, `private key must be RSA (got …)`, `RSA key must be at least 2048 bits (got …)`, `assertion lifetime must be 1–180 seconds`, `consumer key is required`, `integration username is required`, `consumer key is invalid`, `integration username must look like user@domain`, the three certificate messages, and two `pubsub:` endpoint messages. `SalesforceConnectionNotFound`: `no active Salesforce connection with that id`. |
| S2 | packages/connectors/salesforce/src/writeback/writeback.ts (`salesforceWriteBackHandler`) and connection-store.ts (`getAccessToken`) | 2026-12-06 | primary (project code) | The outbox handler lists the company's active connection, then `getAccessToken` (row lock): it throws `SalesforceConnectionNotFound` if the row went inactive in between, `SalesforceAuthError('untrusted_instance_url')` for a stored non-My-Domain host, `SalesforceConfigError('connection has no JWT bearer key')`, `assertLoginUrl`'s config error, `buildJwtAssertion`'s config errors, and every `exchangeJwtAssertion` code. Certificate and Pub/Sub messages are thrown at set-up / subscribe time, not by the outbox handler. |
| S3 | packages/outbox/src/sync-issues.ts (`describeFailure`) and apps/worker/src/outbox-worker.ts | 2026-12-06 | primary (project code) | Stored per failure: `errorName` (the class name), `errorKind` (only an `e.kind` string), `errorCode` (only an `e.errorCode` string), `httpStatus` (`e.status`), `retryable`, and `message` (`error.message`, ≤ 1000 chars). `SalesforceAuthError` has `code`, not `kind`/`errorCode`, so it is stored with kind and code null; its `description` is not stored. |
| S4 | RQ-0024 Finding 4 and sources S3, S7, S8 (Salesforce Help "OAuth 2.0 flow errors"; Paragon, Boomi, Trailblazer community; salesforcedictionary.com) | 2026-12-06 (re-read in repo; vendor pages not reachable from this environment, see S9) | primary extract + secondary | Causes per `invalid_grant` description: "user hasn't approved this consumer" (app not pre-authorised, or the user lacks the profile / permission set); "audience is invalid" (production vs sandbox login URL); "invalid assertion" (key does not match the uploaded certificate, certificate expired, clock skew); "inactive user" (deactivated or frozen); "ip restricted or invalid login hours"; `invalid_client_id` (consumer key unknown to the org); `unsupported_grant_type` (OAuth settings / digital signature missing). |
| S5 | RQ-0215 (instance hosts) and RQ-0218 | 2026-12-06 | primary (project research) | `untrusted_instance_url`: the token response (or the stored connection) named a host that is not the org's My Domain `*.my.salesforce.com`; the token was not sent. The refused host is in `description` only. |
| S6 | https://raw.githubusercontent.com/alphagov/govuk-design-system/main/src/components/error-message/index.md | 2026-12-06 | standard (GOV.UK Design System) | "In the error message explain what went wrong and how to fix it." "Describe what has happened and tell them how to fix it … plain English … get to the point." Avoid "technical jargon like 'form post error', 'unspecified error'". "Be specific: an error for a specific situation is more helpful." |
| S7 | https://raw.githubusercontent.com/w3c/wcag/main/understanding/20/error-suggestion.html (WCAG 2.2 SC 3.3.3 Error Suggestion) | 2026-12-06 | standard (W3C) | "Where errors are detected, suggest known ways to correct them." People "may abandon … because they may be unsure of how to correct the error even though they are aware that it has occurred." |
| S8 | https://raw.githubusercontent.com/forcedotcom/sfdx-core/main/messages/core.md ; https://raw.githubusercontent.com/jsforce/jsforce/main/src/oauth2.ts | 2026-12-06 | comparable OSS (Salesforce CLI; jsforce) | The Salesforce CLI pairs an error with an `.actions` list ("Re-authenticate to the org, then try again"), but for JWT it only wraps the raw error ("Error authenticating with JWT config due to: %s"). jsforce rethrows Salesforce's `error` / `error_description` unchanged. Neither maps codes to a next step. Commercial integration platforms (Boomi, Paragon; S4) publish per-error help pages with the cause and the Setup change — the pattern adopted here, inline. |
| S9 | help.salesforce.com, developer.salesforce.com, design-system.service.gov.uk, w3.org, useparagon.com via curl → proxy `CONNECT 403` | 2026-12-06 | — | Not reachable from this environment; vendor wording is cited from RQ-0024's extracts, standards from their GitHub sources. |
| S10 | apps/web/src/setup/wizard-logic.ts step 5; apps/web/src/router.tsx | 2026-12-06 | primary (project code) | "There is no LedgerForce screen for this yet: Salesforce is connected from the LedgerForce package in your Salesforce org." No Settings route edits the Salesforce connection; the self-host connection details (login URL, username, consumer key, key and certificate) are set by whoever runs the server. |

## Findings

1. **Codes that reach the inbox (Q1; S1, S2).** All 11 `SalesforceAuthError` codes can reach the
   write-back handler and so the inbox. Of the `SalesforceConfigError` messages, the outbox path
   can produce: no JWT key; login URL not Salesforce's; private key unreadable / not RSA / too
   small; assertion lifetime; consumer key or username missing. Certificate and `pubsub:` messages
   are thrown at set-up or subscribe time but share the class, so a generic "settings" heading
   covers them if they ever arrive. `SalesforceConnectionNotFound` arrives only in a race (the
   connection was switched off between listing and signing in).
2. **What is stored (Q2; S3).** Name, null kind, null code, the HTTP status, retryable and the
   message `salesforce auth failed (<code>): <fixed hint>`. The hint is a constant per code; the
   `untrusted_instance_url` hint contains only the placeholder `https://<name>.my.salesforce.com`.
   Neither the assertion, the access token, Salesforce's `error_description` nor the refused host
   is stored. The web must therefore read the code from the message (anchored at the start:
   `salesforce auth failed (code)`), and must show nothing it does not already get.
3. **Meaning and who acts (Q3; S4, S5, S10).** Two actors fix these: **your Salesforce admin**
   (Salesforce Setup: the LedgerForce External Client App's policies, OAuth settings and
   certificate; the integration user; IP / login-hour policies; My Domain) and **whoever runs your
   LedgerForce server** (the connection details: login address, integration username, consumer
   key, private key; the server clock). There is no LedgerForce Settings screen for the connection
   yet (S10), so the card's suggested "re-save the Salesforce connection in Settings" would send
   people to a screen that does not exist; the next step names the server operator instead.
   Transient codes (`token_endpoint_unavailable`, `malformed_response`) mirror the existing
   `unavailable` / `malformed_response` delivery kinds.
4. **Where to map (Q4).** Mapping in the web from `name` + the code in the message covers every
   issue already stored (Finding 2) without a data change; adding `kind`/`errorCode` in the
   connector would only help new issues and would change the stored contract read by other
   screens (the refunds controller reads `coalesce(error_code, error_name)`). The web also accepts
   a `code` field if a later change stores one.
5. **Wording standard (S6, S7, P9, P12).** Heading = what happened, in plain words, without the
   code; next step = who does what, where, then "retry". Keep the raw code visible as secondary
   text (the detail page's "Error code" row), matching the existing kinds and Salesforce codes.

## Conclusion / decision

| Code / message | Heading | Who acts, where |
|---|---|---|
| `not_preauthorized` | Salesforce has not approved LedgerForce for the integration user | Salesforce admin: External Client App → admin-approved users; give the integration user the LedgerForce permission set |
| `invalid_audience` | The Salesforce login address does not match your org | Server operator: login.salesforce.com for production and Developer Edition, test.salesforce.com for a sandbox |
| `invalid_assertion` | Salesforce did not accept LedgerForce's signed sign-in | Salesforce admin: certificate in the app matches and has not expired; server operator: key and clock |
| `invalid_user` | Salesforce does not know the integration user, or the user is inactive or frozen | Salesforce admin: Setup → Users |
| `ip_restricted` | Salesforce refused the sign-in from this server's address or at this time | Salesforce admin: IP ranges / login hours of the profile, or the app's IP relaxation |
| `invalid_grant` | Salesforce refused the sign-in | Salesforce admin: check the app and the integration user; read the message |
| `invalid_client` | Salesforce does not recognise LedgerForce's consumer key | Salesforce admin copies the key from this org's app; server operator updates it |
| `unsupported_grant_type` | The LedgerForce app in Salesforce does not allow certificate sign-in | Salesforce admin: OAuth settings → JWT bearer flow, upload the certificate |
| `token_endpoint_unavailable` | Salesforce's sign-in service could not be reached | none; retry when Salesforce is back |
| `malformed_response` | Salesforce's sign-in answer could not be read | retry once; report if it repeats |
| `untrusted_instance_url` | Salesforce named an address that is not your org's My Domain | nothing was sent there; server operator checks the connection is for your org and saves it again; Salesforce admin checks My Domain |
| other `SalesforceAuthError` | Salesforce refused LedgerForce's sign-in | read the message; Salesforce admin |
| config: no JWT key | The Salesforce connection has no signing key | server operator sets the connection up again |
| config: login URL | The Salesforce login address is not one LedgerForce accepts | server operator |
| config: private key | LedgerForce's Salesforce signing key cannot be used | server operator replaces it (RSA ≥ 2048); Salesforce admin uploads the new certificate |
| config: consumer key / username | The Salesforce connection is missing details | server operator |
| config: certificate | The Salesforce certificate cannot be used | server operator + Salesforce admin |
| other `SalesforceConfigError` | LedgerForce's Salesforce settings are not valid | server operator |
| `SalesforceConnectionNotFound` | The Salesforce connection was switched off | server operator if it should be on; otherwise ignore |

Map in `apps/web/src/sync/logic.ts` (`explainError`) by error name; the auth code is taken from
`code` if present, else from the message prefix. The detail page shows the recognised auth code as
the error code. No connector or outbox change; a worker unit test pins the stored message format
and that it holds no token, assertion, `error_description` or refused host.

## Confidence

High for Q1, Q2 and Q4 (project code, executed tests). Medium-high for Q3: Salesforce's own pages
were not reachable here; the causes come from RQ-0024's extracts, which agree across vendor and
secondary sources. Exact Setup menu names change between releases, so the steps name the object
(External Client App, integration user, My Domain) rather than click paths.

## Follow-ups

- A LedgerForce screen for the Salesforce connection would let the next steps link to it; until
  then they name whoever runs the server. Not split into a card here: design §5.2 connects the
  self-host org from the LedgerForce package in Salesforce (wizard step 5).
