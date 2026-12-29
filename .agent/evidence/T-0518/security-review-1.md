# Security review T-0518: connecting Salesforce from the product

**Verdict: PASS.** No Critical, High or Medium. 7 Low, 6 Info.
Head 921e1925, merge base a17a6bc0. Reviewer: claude, independent of the builder. Date 2026-12-28.

**ADR-0151 can be accepted once its text matches the code (I1).** Fix L1, L2 and L3 before T-0519 uses the token helper and `invoice_from`.
CS = `packages/connectors/salesforce/src`, API = `apps/api/src/setup/salesforce-connection.controller.ts`.

## Findings

### L1 (Low, the most important): the write-back path has no org check, and its token gets past the check in the new helper
`CS/connection-store.ts:244` (`getAccessToken`), `CS/connection-setup.ts` (`obtainAccessToken`, `checkConnection`).
- `getAccessToken` stores the new token without comparing `grant.orgId` with the row's `org_id`. The worker's write-back uses it today.
- Shown: the login answers for org B. The helper refuses, and "Test connection" says `org_changed`. `getAccessToken` then accepts and caches org B's token. The next `obtainAccessToken` returns that token labelled org A, and `assertActiveOrg` accepts it.
- After `org_changed` the connection stays active, so write-back goes on, into org B.
- An answer without an org id is also accepted (helper: label org A; check: `ok`), although connecting refuses it with `ORG_UNKNOWN`.
- Why Low: the same username, consumer key and certificate must answer for another org. The realistic case I see is a refreshed sandbox (my reasoning, not tested with an org). No outsider can cause it, and nothing calls `obtainAccessToken` yet. Once T-0519 does, another org's records could be imported.
- Fix (tested): refuse in `getAccessToken`, the helper and the check whenever the row has an `org_id` and the answer's differs or is missing.

### L2 (Low): after an org mismatch the claim is not released, so the next caller waits 30 s
`CS/connection-setup.ts`, `exchangeAndStore`. The update that clears the claim and `throw new SalesforceOrgChanged()` are in one transaction, so the throw rolls the update back.
- Measured: first call 13 ms, claim left; second call 30,042 ms, claim left again.
- Fix (tested): return a marker, commit, then throw. Both calls then took 10 to 15 ms and left no claim.

### L3 (Low now; decide before T-0519): `invoice_from` can be moved back by one person or an API token, without step-up
API `setBilling`; `packages/shared/src/rbac/catalogue.ts` (`TOKEN_FORBIDDEN_SCOPES`).
- `settings.setup.manage` can be a token scope. A token got 200 on PUT billing and on "Test connection". It got 401 on prepare, connect and disconnect.
- A Finance Admin with a stale sign-in moved the date from 2026-12-01 back to 2026-07-01, the first tax settings day: 200, no warning. The change is audited. Won stages can be widened in the same call.
- Once T-0519 applies the date, deals already billed elsewhere would become draft invoices. They are drafts, so a person still has to issue them. Nothing reads the column today.
- Fix (not tried): step-up on PUT billing, which also shuts out tokens; when the date moves earlier, show how many deals that adds and ask for confirmation; T-0519 to mark such drafts.

### L4 (Low): a repeated connect answers 200 for a connection that has been disconnected
API `replayOf` does not check the connection's status. Shown: connect, disconnect, connect again with the same details: 200 with the old connection id, while GET shows no connection. The screen would say "Connected".
Fix (tested): require `c.status = 'active'`; the answer is then 409 `KEY_PAIR_NOT_PENDING`.

### L5 (Low): the one-org rule is skipped when the active connection has no recorded org
`connectSalesforce`: `previousOrg` null means no evidence check. Shown: org unknown, data moved, org B accepted with `org_changed: false`. Only connections made before T-0518 by script can be like this; no route made them.
Fix (tested): with an active connection and no known org, refuse when `salesforceDataMoved` finds evidence. The message then needs its own wording.

### L6 (Low): the database does not tie a key pair to a real connection, nor keep a closed connection closed
Migration 0123. As `lf_app`, direct SQL marked a pair `used` with a random `connection_id`, and set a `disabled` connection back to `active`. No route does either. The second grant dates from 0017.
- Fix for the first (tested): a foreign key on (tenant_id, company_id, connection_id).
- Fix for the second (tried): a status rule in the trigger blocks it, but one existing test in `connection-store.db.test.ts` expects 23505 from exactly that update and then fails. That needs a decision, not a quiet test change.

### L7 (Low): a slow Salesforce can hold every API database connection
Connect and check keep the request transaction open during the exchange (up to 15 s, DL-1846); the pool is 10. Shown: with 10 checks against a 4 s endpoint, an ordinary GET took 3.4 s (5 ms without them). The limit of 300 changes per window per address does not prevent this.
Fix (not tried): allow one exchange per company and a few per process, answering 429 or 409 beyond that; or run the exchange outside the transaction.

### Info
- **I1. ADR-0151 says things the code does not do.** Correct the text or build them:
  - decision 3: the describe of Account and the `package_missing` warning do not exist;
  - decision 5: no cross-check of sandbox against the instance host (production login with a `.sandbox.my.salesforce.com` host was saved as production);
  - decision 1: the certificate name is fixed `LedgerForce connection`, not the company name;
  - decision 10: the audit keeps the username's last 4 characters, not `a***@domain`;
  - decision 5a: `catch_up` is not in the function yet.
- **I2.** Parallel prepares: one of three got a 500 (23505), and so did one of two with the same Idempotency-Key. Nothing wrong was saved. Answer 409 or the stored row.
- **I3.** `fetchHttpPost` reads the answer without a size limit. The host is fixed and the time is limited. A token over 8 KB gave a 500, nothing saved.
- **I4.** A successful write-back delivery counts as "data moved" even when the company had no connection and nothing was sent (`writeback.ts` returns early, the inbox row is still written). I inserted such a row: a company that first connected the wrong org could not correct it. This fails safe, but it can trap an owner.
- **I5.** Sealed keys of used, discarded, superseded and disabled rows are kept, and superseded rows keep their cached token. The screen does not say to remove the old certificate in Salesforce. Clear the token when superseding, and add that sentence.
- **I6.** A disconnect that waits behind a replacement answers 404 "no active connection" while the new connection is active.

## Answers
1. **Private key: sound.** RSA 2048 from `node:crypto`, random 16-byte serial, SHA-256. Sealed with tenant, company, row and field bound; company A's sealed connection key in company B's row failed to decrypt. No PEM, token, consumer key or full username in the audit rows, and no PEM or test secret in the API log of my probe. Without a KMS: 503. Discarded and used pairs can never be used again.
2. **Routes: sound, except L3.** Prepare, connect and disconnect need the permission and a step-up within 300 s, and refuse tokens. Cross-site: 403. Lengths are limited. Read-only roles see the org, the full integration username and a masked consumer key; no secret.
3. **Outgoing requests: sound.** Only the two login hosts; redirects refused; 15 s limit; instance must be a My Domain host. A foreign host, an IP address, a `#` trick, HTML, a missing org id and an error text with a planted secret all gave 422, with nothing saved and nothing echoed. The host in the identity URL is not checked, but only the org id is used. Sandbox: I1.
4. **One org: holds in the connect path** (L1 and L5 are the gaps). Two connects at once: one 201, one 409, one active row. A disconnect during the exchange wins (builder's test, passed). The 30 s claim and 15 s limit fit together; L2 is the fault.
5. **RLS and grants: sound.** ENABLE and FORCE, in the cross-tenant suite. Another tenant sees no rows and cannot insert for this tenant's company. Within a tenant, companies are separated by the code and the seal, not by RLS, as elsewhere. No delete; key and certificate cannot be updated. L6.
6. **`invoice_from`: yes, it can be moved back** (L3).
7. **Certificate: 12 months, warning from 60 days.** The view shows it now; the Sync issue needs T-0519, because nothing calls it yet. The connection does not depend on the app user who made it, so it goes on after they leave.
8. **ADR-0151: yes, after I1.** The design is right: the customer never handles a key.

### Salesforce's guidance
RS256, issuer, subject, audience login/test, `exp` 180 s and a pre-authorised user match the search extracts and RQ-0024. One third-party source says 5 minutes; 180 s is within both.
**Could not open** (blocked by this session's network): help.salesforce.com (the JWT bearer flow page), developer.salesforce.com, docs.aws.amazon.com and devcenter.heroku.com. So key size, certificate expiry and rotation were not checked against Salesforce's own page.

## What I ran
| Check | Result |
|---|---|
| Connection setup, expiry, connection store, RLS, search path (db) | 1203 passed |
| Connector unit tests | 116 passed |
| Salesforce connection routes (api-db) | 9 passed |
| Own probes on the original code | results above |
| With my trial fixes: connector, RLS and search path (db) | 1242 passed, 2 failed: the 23505 test in L6, and my own probe, which expected the fault of L1 |
| With my trial fixes: all of `apps/api/src/setup` (api-db), my probe included | 59 passed |
| With my trial fixes: write-back outage (worker) | 4 passed |
| `pnpm audit --prod` | no known vulnerabilities; the only new dependency is a workspace package |

Probes: `/tmp/claude-0/s/154804194945/scratchpad/secrev-t0518/probes/`. Trial fixes: `/tmp/claude-0/s/154804194945/scratchpad/secrev-t0518/fixes.patch`.

## Not checked
A real Salesforce org; the web screen in a browser (code read only); the full `verify.sh`; T-0519's code and ADR-0152, which are not in this branch.
