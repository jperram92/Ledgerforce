---
id: RQ-0215
title: Which hosts may the Salesforce connector send its bearer token to (the token response's instance_url), and should `.force.com` be accepted for API calls?
status: answered
opened: 2026-12-06
resolved: 2026-12-06
opened_by: claude
linked_tasks: [T-0314]
linked_adrs: [ADR-0007]
superseded_by:
---

# RQ-0215 — Salesforce API instance hosts

## Question

- **Q1.** `exchangeJwtAssertion` (packages/connectors/salesforce/src/token-client.ts) accepts any
  `https://host[:port]` as `instance_url`, and `getAccessToken` returns the cached
  `salesforce_connection.instance_url` (migration 0017 CHECK: `^https://[A-Za-z0-9.-]+(:[0-9]+)?$`).
  The REST write-back (`writeback/collections.ts`) and the query client (`polling/query-client.ts`)
  then send `Authorization: Bearer <token>` to that host. Which hosts legitimately serve the
  Salesforce REST API for the orgs this connector can sign in to?
- **Q2.** Security review INFO-B (`.agent/evidence/T-0300/security-review-1.md`) suggests narrowing
  `.force.com` for API calls. Should the API host check be narrower than the link check
  `salesforceHref` (`.salesforce.com`, `.force.com`)?
- **Q3.** Where must the check run so that no request carries the token to an unchecked host, and
  how is a refusal recorded?

## Why it matters

A tampered or misconfigured token response (or a row written before this check) would make the
connector hand a live Salesforce access token to another host (design §6.1 "integration token
theft"; ADR-0007). TLS proves the identity of the host, not that the host is Salesforce's.

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | https://raw.githubusercontent.com/forcedotcom/sfdx-core/main/src/util/sfdcUrl.ts (`isSalesforceDomain`, `toLightningDomain`) | 2026-12-06 | source code (vendor, Salesforce CLI) | Suffix allowlist `.cloudforce.com`, `.content.force.com`, `.force.com`, `.salesforce.com`, `.salesforceliveagent.com`, `.salesforce.mil`, `.secure.force.com`, `.crmforce.mil`, `.sfcrmproducts.cn`; `toLightningDomain` maps `.my.salesforce.mil` → `.lightning.crmforce.mil` and `.my.sfcrmproducts.cn` → `.lightning.sfcrmapps.cn`; a comment names `sandbox.my.salesforce.com` and `scratch.my.salesforce.com` as enhanced-domain hosts. The allowlist is "is this a Salesforce-owned domain", not "is this an API host". |
| S2 | https://raw.githubusercontent.com/forcedotcom/sfdx-core/main/src/org/authInfo.ts | 2026-12-06 | source code (vendor) | The CLI stores `authFields.instance_url` from the token response and calls it (`retrieveUserInfo(instance_url, access_token)`) with no domain check; only a DNS lookup in `authJwt`. Sandbox detection uses `instanceUrl.includes('.sandbox.')`. |
| S3 | https://raw.githubusercontent.com/jsforce/jsforce/main/src/oauth2.ts | 2026-12-06 | source code (comparable OSS client) | `JSON.parse(response.body)` is returned `as TokenResponse` with no check of `instance_url`. |
| S4 | https://raw.githubusercontent.com/SFDO-Tooling/CumulusCI/main/cumulusci/oauth/salesforce.py | 2026-12-06 | source code (comparable OSS client) | `ENHANCED_DOMAIN_SUBSTRING = "sandbox.my.salesforce.com"`, `SANDBOX_DOMAIN_RE = ^https://([\w\d-]+\.)?(test\|cs\d+)(\.my)?\.salesforce\.com/?$`; no validation of `instance_url`. |
| S5 | WebSearch "Salesforce My Domain URL formats enhanced domains …" → developer.salesforce.com identityImplGuide pages "My Domain URL Formats", "Enhanced Domains", "What Determines Your URL Formats?" (result snippets only) | 2026-12-06 | vendor doc (snippets via search; page not re-read) | Production login `MyDomainName.my.salesforce.com`; sandbox `MyDomainName--SandboxName.sandbox.my.salesforce.com`; partition values include `scratch` and `develop`; with enhanced domains "instance names are removed" from URLs and references to the instance URL should be replaced with the My Domain URL. |
| S6 | WebSearch "Salesforce Government Cloud Plus My Domain login URL …" (snippets: developer.salesforce.com Agentforce Vibes government-cloud guide; fivetran.com gov-cloud migration note) | 2026-12-06 | vendor doc + secondary (snippets) | Government Cloud orgs must sign in through their own login host; the default `login.salesforce.com` "won't work for Government Cloud orgs". |
| S7 | developer.salesforce.com, help.salesforce.com via WebFetch → `getaddrinfo ENOTFOUND` | 2026-12-06 | — | Not reachable from this environment. Vendor pages are cited from search snippets (S5, S6) and vendor source code (S1, S2); primary pages were not re-read. |
| S8 | packages/connectors/salesforce/src/jwt.ts (`SALESFORCE_LOGIN_URLS`), RQ-0024, RQ-0214, fixtures/documented/oauth2-token-responses.json | 2026-12-06 | primary (project) | The connector signs in only at `https://login.salesforce.com` or `https://test.salesforce.com`; the documented success response's `instance_url` is `https://harbour-dev-ed.develop.my.salesforce.com`. RQ-0214 Q1 chose the link suffixes `.salesforce.com` and `.force.com`. |

## Findings

1. **API hosts of the orgs we can reach.** The connector's audience and token host is fixed to
   `login.salesforce.com` / `test.salesforce.com` (S8). Orgs reached through those hosts are
   commercial-realm orgs (production, Developer Edition, sandbox, scratch, Hyperforce included).
   My Domain is mandatory and enhanced domains remove instance names from URLs (S5), so the
   `instance_url` those orgs return is the org's My Domain: `*.my.salesforce.com`
   (`<name>.my.salesforce.com`, `<name>--<sbx>.sandbox.my.salesforce.com`,
   `<name>.develop.my.salesforce.com`, `<name>.scratch.my.salesforce.com`; S1, S5, S8).
2. **Other realms.** Government Cloud (`*.my.salesforce.mil`) and the Alibaba-operated China
   realm (`*.my.sfcrmproducts.cn`) exist (S1) but sign in through their own login hosts (S6), which
   `assertLoginUrl` refuses today. A token from `login.salesforce.com` naming such a host is
   therefore not a legitimate answer for this connector. Accepting them later means widening the
   login URLs too — one decision, not a silent suffix.
3. **`.force.com` is not an API host for us.** `*.lightning.force.com` is the Lightning UI,
   `*.my.site.com` / `*.force.com` / `*.secure.force.com` serve customer Sites and Experience Cloud
   pages, `*.content.force.com` and `*.visualforce.com` serve customer content (S1). Customer code
   runs on several of them, so a request carrying our bearer token must not go there. The legacy
   instance hosts (`na1.salesforce.com`, `cs42.salesforce.com`) predate enhanced domains (S5) and
   are not what the login hosts return now (Finding 1).
4. **Peers do not check.** The Salesforce CLI, jsforce and CumulusCI all trust `instance_url`
   from the token response (S2, S3, S4). There is no vendor-provided validator; the check is ours.
   The safe pattern is the one RQ-0214 used: parse with the WHATWG parser, require `https:`, no
   port, no credentials, a dot-prefixed suffix match on the lower-cased hostname (S1 uses
   `endsWith` on dot-prefixed suffixes).
5. **Where the token leaves.** Only `getAccessToken` (connection-store.ts) hands a token and an
   instance URL to callers; it gets them either from `exchangeJwtAssertion` (fresh) or from the
   row (cached). Checking in both places stops every path. A cached row with a bad host must be
   refused before the token is even decrypted.
6. **Recording.** Connector sign-in failures are `SalesforceAuthError` with a stable `code`;
   `retryable === false` makes the outbox dead-letter at once and the dead-letter worker records a
   Sync issue (packages/outbox `isPermanentFailure`, `describeFailure`; SS-PLAT-91). A wrong host
   will not fix itself on retry, so the new code is permanent. The error must not carry the token
   (RQ-0024 F4); naming the refused host (a hostname, not a secret) helps the administrator.

## Conclusion / decision

- **Q1/Q2.** The connector sends its token only to an `instance_url` that `salesforceHref`
  (`@ledgerforce/shared/guards`) accepts **and** whose host ends in `.my.salesforce.com`, with no
  path beyond `/`, no query and no fragment. The value used is the origin
  (`https://<host>`). `.force.com`, legacy pod hosts and the `.mil` / `.cn` realms are refused for
  API calls; the link check (`salesforceHref`) is unchanged.
- **Q3.** `exchangeJwtAssertion` refuses a bad `instance_url` with
  `SalesforceAuthError('untrusted_instance_url')` (not retryable) before returning, so the token
  is neither stored nor used; `getAccessToken` checks the stored `instance_url` on every load
  (before decrypting a cached token) and throws the same error. The outbox records it as a Sync
  issue like every other permanent sign-in failure. No migration: the row is never written with a
  refused host, and old rows are refused on load.
- Category security, decided under the standing delegation DL-0691 (DL-1280). No ADR: no new
  runtime dependency, data model, public API or integration contract change — it enforces the
  documented My Domain answer inside ADR-0007's flow (design §10.6).

## Confidence

`medium-high`. The My Domain formats are from vendor source code (S1) and vendor documentation
snippets (S5); the vendor pages themselves could not be re-read (S7). The risk of a wrong refusal
is an org that still answers with a legacy pod host; it would surface as an open Sync issue naming
the host, not as silent data loss.

## Follow-ups

- If a tenant needs Government Cloud or the China realm: new card widening `SALESFORCE_LOGIN_URLS`
  and the API suffixes together (DL entry).
- Replace S5 snippets with a re-read of the vendor pages and a redacted scratch-org recording when
  the network allows (RQ-0024 follow-up).
- T-0320: explain Salesforce sign-in failures (`SalesforceAuthError` codes) in plain words on the
  Sync issues screen.

**Affects:** packages/connectors/salesforce (token-client, connection-store), packages/shared/guards (reused, unchanged)
