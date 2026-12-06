# Security review: T-0314 and T-0315 (claude, independent reviewer, read-only)

Branch `claude/loving-lovelace-nozqpk` at 3f3e3e8 (merges d670c73 T-0314 and c60fe0f T-0315).
Nothing was committed. The only files written in the repo were temporary probe tests, deleted afterwards (`git status` clean).

## Verdicts

| Card | Verdict |
|---|---|
| T-0314: Salesforce bearer token goes only to My Domain | **PASS** (1 LOW, 2 INFO) |
| T-0315: note filter, receipt insert trigger, SoD replay opt-in | **PASS** (1 LOW, 2 INFO) |

## Commands run

- `npx vitest run --project unit packages/connectors/salesforce/src/instance-host.contract.test.ts packages/connectors/salesforce/src/jwt-bearer.contract.test.ts packages/shared/src/guards` → 4 files, 25 tests passed
- `npx vitest run --project db packages/connectors/salesforce/src/connection-store.db.test.ts apps/worker/src/sync-issues.db.test.ts` → 2 files, 19 tests passed (local initdb cluster, PG 16.15)
- `npx vitest run --project unit packages/shared/src/guards/note-number.test.ts` → 9 passed
- `npx vitest run --project api-unit apps/api/src/sod/sod-routes.test.ts` → 3 passed
- `npx vitest run --project db packages/modules/email/src/security-notice-acknowledgement.db.test.ts` → 15 passed
- `npx vitest run --project api-db apps/api/src/ap/sendgrid-inbound.db.test.ts apps/api/src/sod/sod.db.test.ts` → 2 files, 51 passed
- Temporary probe (unit): 32 hostile URLs run through `trustedInstanceOrigin`. File deleted.
- Temporary probe (db, as `lf_app`): TEMP privilege, temp-view shadowing of `pg_roles`, note-filter bypass inputs, timing on 1000 to 2000 characters. File deleted.
- `pnpm audit --prod` → No known vulnerabilities found.

## T-0314 checks

| Check | Result | Evidence |
|---|---|---|
| Host-matching bypasses | pass | Probe results. Refused: trailing dot `a.my.salesforce.com.`, `my.salesforce.com`, `.my.salesforce.com`, `a.my.salesforce.com.evil.com`, `x.my.salesforce.com@evil.com`, `evil.com@x.my.salesforce.com`, `evil.com\@x…`, `:8443`, empty `?` and `#`, `?x`, backslash forms, `.lightning.force.com`, `na1.salesforce.com`. Accepted, but each normalises to a `*.my.salesforce.com` origin, and that origin is what callers get: upper case, `:443`, `/.`, `/..`, `/%2e`, fullwidth dots, `%2e` in the host, tab/newline/leading space, `HTTPS:`, `https:host`, `https:/host`, Cyrillic or punycode labels under `.my.salesforce.com`. `token-client.ts:148` also requires an ASCII `^https://[A-Za-z0-9.-]+(:port)?/?$` before the host check, and the 0017 CHECK constrains stored values. |
| Token not used, stored or logged before the check | pass | `token-client.ts:153-156` throws before returning the grant. `connection-store.ts:262-265` checks the stored host before `openField` decrypts the cached token (line 273). The grant is sealed and stored only after `exchangeJwtAssertion` returns (306-322). The error `description` carries only the hostname (`refusedHostOf`, regex `[a-z0-9.-]`). The connector has no logging. |
| Every bearer-token sender goes through the checked origin | pass today, see LOW-1 | Write-back is the only production path that obtains a token (`writeback.ts:131-137`, using `getAccessToken().instanceUrl`). Polling `restGet` (`query-client.ts:40`), `sendCollection` (`collections.ts:252`), reconcile (`nightly.ts:170,193`) and the Pub/Sub subscriber take an injected session and have no production wiring in `apps/*` yet. None of them checks the host itself. REST clients use `redirect: 'error'` (`collections.ts:20`, `query-client.ts:25`, `token-client.ts:17`). This connector has no PKCE or web-server flow (`auth_flow` `authorization_code_pkce` exists in the schema only, and `getAccessToken` refuses it). |
| Pub/Sub | pass, see INFO-2 | The token goes as gRPC metadata to the configured endpoint (default `api.pubsub.salesforce.com:7443`, TLS), not to `instance_url` (`pubsub/client.ts:32-35, 58-71`). |
| Refusing `.force.com` and legacy hosts (RQ-0215) | pass (acceptable) | Sign-in happens only at login/test.salesforce.com (`jwt.ts`), and enhanced domains are mandatory, so `instance_url` is always `*.my.salesforce.com`, including non-enhanced sandboxes such as `x--sbx.cs42.my.salesforce.com`. `.force.com` hosts run customer code (Sites, Experience Cloud, Visualforce) and must not receive the token. Recovery is to save the connection again (DL-1281). Gov and China realms are already out of scope via `assertLoginUrl`. |
| Sync issue recording | pass | `sync-issues.db.test.ts` (in the DB run) records `untrusted_instance_url` with the hostname only. |

### Findings, ranked

**LOW-1: no host check at the request sinks, and the view exposes the raw stored URL.**
`restGet` (`packages/connectors/salesforce/src/polling/query-client.ts:40`), `sendCollection` (`writeback/collections.ts:252`) and `pubSubMetadata` (`pubsub/client.ts:34`) accept any `instanceUrl: string`. `getConnection`/`listConnections` return `instanceUrl: r.instance_url` unchecked (`connection-store.ts:163`).
Failure scenario: a later card wires the poller or reconciliation in `apps/worker` and builds `QuerySession.instanceUrl` from `listConnections(...)[0].instanceUrl`, the obvious field, instead of from `getAccessToken().instanceUrl`. For a connection row written before T-0314 with `instance_url = https://attacker.example`, the bearer token from a later `getAccessToken` would then go to the attacker host. Write-back is safe today because it takes both values from `getAccessToken`.
Fix: call `trustedInstanceOrigin` inside `restGet`/`sendCollection` and throw `untrusted_instance_url` on null, or use a branded `TrustedInstanceOrigin` type that only `getAccessToken` can produce. Also return the view's `instanceUrl` through `trustedInstanceOrigin` (or null).

**INFO-1: `createPubSubClient(endpoint)` sends the token to any TLS host the caller passes** (`pubsub/client.ts:58-71`). Only plaintext is limited to loopback. A misconfigured endpoint would leak the token. Suggestion: allow only `api.pubsub.salesforce.com:443|7443` unless the endpoint is the loopback test server.

**INFO-2: odd-but-harmless accepted forms.** `https://a..my.salesforce.com` is accepted (`instance-host.ts:30-34`). The label is empty and DNS-invalid, and the host is still under `my.salesforce.com`. The `*.my.salesforce.com` wildcard also admits any org's My Domain. That matters only if the TLS-protected token response from login.salesforce.com is forged, which is the accepted residual in RQ-0215.

## T-0315 checks

| Check | Result | Evidence |
|---|---|---|
| SQL and TS parity | pass | Same tables (zeros, 30 removed ranges, 21 digit forms, spaces, dashes, dots, slashes, group separators), the same step 1b and the same patterns. The DB parity test (15 tests) passed. My probe got identical answers from both for 9 extra adversarial inputs and 7 long inputs. Both iterate by code point (`for…of` vs `regexp_split_to_table(note,'')` + `ascii()`, UTF-8 DB). |
| Remaining bypasses | see LOW-2 | Probe results. |
| ReDoS / performance | pass | 1000 to 2000 character inputs (`'1 '×500`, `'1-'×500`, `'12 x '×200`, 1000 tag characters, 90 dates, a commas run): PG about 2.1 ms per call, TS under 0.1 ms. In `[0-9](?:[-/. ]{0,3}[0-9]){5,}` the digit and separator classes are disjoint, so backtracking stays linear per start position. PG builds its roughly 5k-row fold CTE on every call, which is fine for an insert-time check. |
| PG16/17 compatibility | pass (PG16 tested) | Run on PG 16.15. ARE lookbehind, `regexp_split_to_table … WITH ORDINALITY`, `ascii()` on UTF-8 and `string_agg … ORDER BY` all exist in 16 and 17. PG17 was not run because no PG17 binary is available here. |
| 0100 receipt insert trigger | pass | A linked insert is refused for every role (`0100…sql:21-24`). `received_at := clock_timestamp()` unless superuser (25-27). The api-db tests pass. `lf_app` cannot UPDATE `received_at` (0093 grants; SS-PLAT-241 test) and does not own the table, so it cannot disable the trigger. |
| Superuser exception safe | pass, see INFO-3 | `app.sod_is_superuser()` checks `rolsuper` of `current_user` (`0021_auth_sod.sql:216-220`). `lf_app` and `lf_migrator` are not superusers, and the trigger function is not SECURITY DEFINER. This is the same pattern as 0094 and 0021. |
| SoD replay opt-in | pass | `tenant.interceptor.ts:256`: `storedReplay = sod.replayBy === 'stored' && subject.performedBy === userId`, so the subject alone cannot opt in. The decorator rejects any other value (`sod.decorator.ts:72-73`). `sod-routes.test.ts` pins the 1 opt-in route and the 20 non-opt-in routes. I confirmed that all 43 `@Controller` classes under `apps/api/src` are in `API_CONTROLLERS` (`app.ts:181-224`), so the enumeration is complete. With SoD declared, a missing user or a non-permission route still fails closed (`tenant.interceptor.ts:250-251`). |

### Findings, ranked

**LOW-2: the note filter still misses numbers that both implementations agree on (parity holds).**
These pass both `noteHoldsNumber` and `app.note_holds_number` (probe output):
- combining marks (Mn) between digits: `1̲2̲3̲4̲5̲6̲` (U+0332), `1́2́3́…` (U+0301);
- separators outside the class: `12:34:56:78`, `12|34|56|78`, four or more spaces (`12    34    56`), ` , ` with spaces;
- numerals that are not Nd: CJK `一二三四五六`, Kharoshthi `𐩀𐩁𐩂…`.
Failure scenario: an approver pastes "BSB 062:000 acct 1234:5678" or text with underline formatting, and the note (visible to Auditors and API tokens) keeps the account number.
Per ADR-0129 the check stops accidental pastes, not a determined insider. The colon and pipe cases are the most plausible accidental ones. Suggestion: remove Mn after a digit, and add `:` and `|` to the separator class, or document these as accepted.

**INFO-3: `app.sod_is_superuser()` and the new trigger function do not pin `search_path`.**
`0021_auth_sod.sql:216-220` is a `LANGUAGE sql` function that names `pg_roles` unqualified, and `0100…sql:17-31` has no `SET search_path`. PostgreSQL searches the session temp schema before `pg_catalog` for relations, so a session that can create temp objects could run `CREATE TEMP VIEW pg_roles AS SELECT current_user::name rolname, true rolsuper` and make `sod_is_superuser()` return true. That would skip the received_at stamping here and every SoD and immutability guard that uses this function.
This is mitigated today: `packages/db/bootstrap/02_database_grants.sql:11` revokes TEMPORARY from PUBLIC. My probe as `lf_app` got `has_database_privilege(TEMP)=false` and `CREATE TEMP VIEW` was denied, so `sod_is_superuser()` stayed false.
Defence in depth: a forward migration should `ALTER FUNCTION app.sod_is_superuser() SET search_path = pg_catalog, pg_temp` (the pattern in 0008, 0009, 0018, 0023, 0025) or use `pg_catalog.pg_roles`. Add a DB test asserting `lf_app` has no TEMP privilege.

**INFO-4: the `sod-routes.test.ts` enumeration reads only each controller prototype's own methods** (`Object.getOwnPropertyNames(proto)`). An inherited `@SoD` handler would not be listed. No controller uses inheritance today.

## Draft decision-log entries (report only; not written to the repo)

- **DL-1300**: Independent security review of T-0314 (claude): PASS. LOW-1, enforcing the trusted origin at the REST/Pub/Sub sinks and in the connection view, becomes a follow-up card before the poller or reconciliation is wired in `apps/worker`. INFO-1: Pub/Sub endpoint allowlist.
- **DL-1301**: Independent security review of T-0315 (claude): PASS. LOW-2, the remaining note-filter gaps (combining marks, `:`/`|` separators, non-Nd numerals), is accepted under ADR-0129 or goes to a follow-up card. The superuser exception in 0100 is accepted.
- **DL-1302**: Hardening follow-up: pin `search_path` on `app.sod_is_superuser()` (and the 0100 trigger function) by a forward migration, and add a DB test that `lf_app` has no TEMPORARY privilege. Today's safety relies only on `bootstrap/02_database_grants.sql:11` (INFO-3).
