---
id: RQ-0218
title: How do the Salesforce request functions take only a checked instance origin, and which hosts may the Pub/Sub client send the access token to?
status: answered
opened: 2026-12-06
resolved: 2026-12-06
opened_by: claude
linked_tasks: [T-0321]
linked_adrs: [ADR-0007, ADR-0032]
superseded_by:
---

# RQ-0218 — Checked instance origin at the request functions; Pub/Sub host allowlist

## Question

- **Q1.** T-0314 security review LOW-1 (`.agent/evidence/T-0314/security-review-1.md`, DL-1300):
  `restGet` (`polling/query-client.ts`), `sendCollection` (`writeback/collections.ts`) and
  `pubSubMetadata` (`pubsub/client.ts`) accept any `instanceUrl: string`, and
  `getConnection`/`listConnections` return the raw stored `instance_url`. How do we make a raw or
  stale URL impossible to pass, both at compile time and at run time?
- **Q2.** INFO-1: `createPubSubClient(endpoint)` sends the token (gRPC metadata `accesstoken`)
  to any TLS host. Which hosts and ports does Salesforce document for the Pub/Sub API?
- **Q3.** What do comparable clients do, and is there any reason to accept other hosts?

## Why it matters

The bearer token goes wherever the session's origin or the gRPC endpoint points (design §6.1
"integration token theft", ADR-0007). A later poller or reconciliation worker wired from the
connection view (`listConnections(...)[0].instanceUrl`) would otherwise send it to an old,
unchecked host stored before T-0314 (the 0017 CHECK accepts any `https://host[:port]`).

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | https://developer.salesforce.com/docs/platform/pub-sub-api/guide/pub-sub-endpoints.html (via WebSearch extracts; WebFetch → `getaddrinfo ENOTFOUND`) | 2026-12-06 | vendor doc (extract) | "Pub/Sub API provides a global endpoint and a region-specific endpoint. Replace the {port} placeholder with the port that Pub/Sub API uses: 443 or 7443. For example, the global endpoint with the 443 port is api.pubsub.salesforce.com:443." The region-specific endpoint is for data-in-transit privacy requirements: processing "occurs via the Salesforce service located in Germany". Do not allowlist IP addresses; they change. |
| S2 | https://help.salesforce.com/s/articleView?id=release-notes.rn_pub_sub_api_changes.htm&release=242 (via WebSearch extract) | 2026-12-06 | vendor release note (extract) | Winter '23: region endpoint `api.deu.pubsub.salesforce.com:443` (Frankfurt) alongside global `api.pubsub.salesforce.com:443`; port 443 was added for all Pub/Sub endpoints, 7443 remains valid. |
| S3 | https://developer.salesforce.com/docs/platform/pub-sub-api/guide/qs-build-python-client.html (WebSearch extract) | 2026-12-06 | vendor doc (extract) | The quick start opens a gRPC channel to `api.pubsub.salesforce.com:7443`; 443 also works. |
| S4 | https://central.ballerina.io/ballerinax/salesforce.pubsub/latest (WebSearch extract) | 2026-12-06 | comparable OSS client | The same endpoint `api.pubsub.salesforce.com:7443` serves production and sandbox orgs; only the login host differs. |
| S5 | https://github.com/pozil/pub-sub-api-node-client (v4-documentation.md, WebSearch extract) | 2026-12-06 | comparable OSS client | `PUB_SUB_ENDPOINT` is configuration, default `api.pubsub.salesforce.com:7443`; no host allowlist. GitHub API access to the vendor sample repo `forcedotcom/pub-sub-api` is not enabled in this session. |
| S6 | RQ-0036 S6, F1; `pubsub/proto.ts` `PUBSUB_DEFAULT_ENDPOINT` | 2026-12-06 | primary (project) | Global endpoint, port 443 or 7443, TLS; metadata `accesstoken`, `instanceurl`, `tenantid`. |
| S7 | RQ-0215 (conclusion), `instance-host.ts` `trustedInstanceOrigin` | 2026-12-06 | primary (project) | REST/query hosts: `https://<name>.my.salesforce.com` (and sandbox/develop/scratch partitions) only, no port, no path. |
| S8 | TypeScript handbook, "branded"/nominal types via intersection with a `unique symbol` property (https://www.typescriptlang.org/docs/handbook/symbols.html#unique-symbol); in-repo precedent `SfNumber`/`SfReference` (writeback/batch.ts) | 2026-12-06 | primary (language) | A `declare const brand: unique symbol` that is not exported makes `string & { [brand]: … }` constructible only by an `as` cast in the declaring module; a plain `string` is a type error at every other call site. |

## Findings

1. **Compile time (Q1).** A branded `TrustedInstanceOrigin` (S8) produced only by
   `trustedInstanceOrigin()` (which checks, S7) — and therefore by `getAccessToken` and
   `exchangeJwtAssertion`, which return its result — makes `{ instanceUrl: '<raw string>' }` or the
   old `view.instanceUrl: string | null` a type error in `RestSession`, `QuerySession` and
   `PubSubAuth`. `@ts-expect-error` in a test file proves the refusal: if the brand is ever
   removed, the directive becomes unused and `pnpm typecheck` fails.
2. **Run time (Q1).** A cast (`as never`), plain JavaScript or a deserialized object bypasses the
   type. The sinks therefore re-run `trustedInstanceOrigin` and refuse with the existing permanent
   `SalesforceAuthError('untrusted_instance_url')` (hostname only, RQ-0215) before the gate, before
   building the URL and before any HTTP call. They also check that the final URL's origin is the
   checked origin: `origin + path` with a path not starting with `/` (for example `@evil.example/`
   or `.evil.example/`) would otherwise change the host.
3. **View (Q1).** `getConnection`/`listConnections` return `instanceUrl` through
   `trustedInstanceOrigin` — the checked origin, or `null` when nothing or an untrusted host is on
   file. `getAccessToken` still refuses such a row on load (T-0314), which is where the administrator
   sees the `untrusted_instance_url` sync issue.
4. **Pub/Sub hosts (Q2).** Documented: `api.pubsub.salesforce.com` (global) and
   `api.deu.pubsub.salesforce.com` (Germany, data in transit), each on port 443 or 7443 (S1, S2,
   S3). No other host, no IP (S1). Sandboxes use the same endpoint (S4).
5. **Comparable systems (Q3).** The vendor sample, pozil's Node client and Ballerina take the
   endpoint as configuration with no allowlist (S4, S5); none restricts it. LedgerForce is stricter
   because the endpoint is operator configuration that would otherwise receive a live token.

## Conclusion / decision

- `instance-host.ts` exports `type TrustedInstanceOrigin` (branded, unforgeable outside the module)
  and `trustedInstanceOrigin(url): TrustedInstanceOrigin | null` stays the only producer;
  `AccessToken.instanceUrl`, `TokenGrant.instanceUrl` carry it.
- `RestSession.instanceUrl`, `QuerySession.instanceUrl`, `PubSubAuth.instanceUrl` are
  `TrustedInstanceOrigin`; `restGet`, `sendCollection` and `pubSubMetadata` re-check at run time
  and refuse with `untrusted_instance_url` before sending.
- `SalesforceConnectionView.instanceUrl: TrustedInstanceOrigin | null`.
- `createPubSubClient` accepts `host:port` with host `api.pubsub.salesforce.com` or
  `api.deu.pubsub.salesforce.com` (case-insensitive) and port 443 or 7443; a loopback
  `127.0.0.1|localhost|[::1]:port` stays allowed for the local fake server (TLS or plaintext);
  anything else throws `SalesforceConfigError` before a channel is created.
- Decisions: DL-1315 (branded origin + run-time re-check), DL-1316 (view), DL-1317 (Pub/Sub
  allowlist).

## Confidence

High for Q1 (language semantics, verified by `tsc` with `@ts-expect-error`). Medium-high for Q2:
the global host and both ports are confirmed by several vendor extracts; the Germany host
`api.deu.pubsub.salesforce.com` comes from one release-note extract (S2) because developer.salesforce.com
and help.salesforce.com are not reachable from this environment. If Salesforce adds a region host,
the allowlist (`PUBSUB_ENDPOINT_HOSTS`) refuses it with a clear configuration error — fail closed —
and a one-line change plus a new RQ row adds it.

## Follow-ups

- None required. If another regional Pub/Sub host is published, supersede this record and extend
  `PUBSUB_ENDPOINT_HOSTS`.
