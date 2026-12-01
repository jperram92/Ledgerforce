# Independent security review r16 — ADR-0126 (T-0223) and ADR-0127 (T-0219/T-0220)

Reviewer: claude (security-reviewer role), independent of the builder session. Read-only on product code.
Branch claude/loving-lovelace-nozqpk @ 01674a6. Date 2026-11-30.
Location: scratchpad, because `Docs/security/reviews/` does not exist. Earlier reviews (r8, r11, T-0192) went into the task card or evidence, not a reviews directory.

## Verdicts

| ADR | Verdict | Blockers | Majors | Minors / info |
|---|---|---|---|---|
| ADR-0126 SendGrid Inbound Parse (T-0223) | **PASS** | 0 | 0 | 2 minor, 3 info |
| ADR-0127 no-recipient notices + /auth/me attention (T-0219/T-0220) | **PASS** | 0 | 0 | 2 minor, 1 info |

ADR-0126 can move from Proposed to Accepted under DL-0691. ADR-0127's acceptance under DL-0691 is confirmed by this review. The minors are suggested follow-ups and do not block either ADR.

## Commands run
- `npx vitest run --project unit packages/modules/ap/src/sendgrid-inbound.test.ts` gave 10/10 passed.
- `npx vitest run --project api-db apps/api/src/ap/sendgrid-inbound.db.test.ts apps/api/src/security-notices` gave 3 files, 29/29 passed.
- `pnpm audit --prod` found 5 moderate advisories (nodemailer 10.1.2 ×3, seroval 1.6.9 ×2). Both packages were already there. These changes add no runtime dependency: the only package.json change is a `./testing/sendgrid` export.
- `git show e19a997`, `git diff 2fe08b4 608bbaa`, and greps of migrations 0011, 0017 and 0093.

## ADR-0126 — check table

| Check | Result | Evidence |
|---|---|---|
| Signature checked over raw bytes before the form is parsed | pass | sendgrid-inbound.ts:154-163. The signed message is `Buffer.concat([timestamp, body])` (l.83); `parseMultipartForm` runs only after that. |
| Key type pinned to EC P-256 | pass | sendgrid-inbound.ts:56 (`ec` and `prime256v1`). config.ts:210-219 rejects any bad key at startup with a ConfigError that contains no key material. An empty element such as `a,,b` fails the regex at l.48. |
| Header formats | pass | l.34 timestamp is 1–12 digits; l.36 signature is base64 of 8–96 characters; any other format is `bad_signature`. Duplicate headers are joined with ", " (controller l.43-46) and then fail the regex. |
| Timestamp window | pass | ±300 s using BigInt arithmetic (l.95-97), checked only after the signature passes, so a forgery never learns anything about the window. |
| Replay key and ECDSA malleability | pass | The key is SHA-256(ts ‖ body), not the signature (l.63). The unit test at l.131 shows the (r, n−s) twin verifies but gives the same key. Joining ts ‖ body is unambiguous because the body must start with `--` (inbound-webhook.ts:134). |
| Duplicate answers | pass | The receipt is inserted with ON CONFLICT DO NOTHING before the MIME parse (l.191-198). A re-signed retry falls back to the Message-ID or SHA idempotency in `ingestBillEmail` and answers `duplicate`. Covered by db tests l.240 and l.247. |
| Unsigned Content-Type cannot reparse the body | pass | The first line must equal `--<boundary>` followed by CRLF or `--` (inbound-webhook.ts:134-143), so a prefix boundary is rejected or yields no parts (`misconfigured_route`). Covered by db test l.340. |
| Body size and slots shared with Mailgun | pass, see info I-2 | inbound-body.ts:37, 104-110 and app.ts use one middleware instance, so slots, the byte budget and the per-client cap are shared. Rate class: rate-limit.ts:40. |
| Envelope limits | pass | At most 50 string recipients in a JSON object (l.100-121). Each part has a header limit and MAX_PARTS (inbound-webhook.ts:145-148). |
| Tenant routing | pass | Only `bills-<26 base32>@<configured domain>` addresses are routed, through `app.bill_inbox_route()` (l.169-183). Each company is handled in its own `withTenant` transaction. |
| RLS on the new table | pass | 0093: ENABLE and FORCE, USING and WITH CHECK on `app.tenant_id`, a composite FK to company and to bill_inbox_item (so it cannot link across tenants or companies), and grants of SELECT, INSERT and UPDATE(inbox_item_id) only. It is in the cross-tenant generator (packages/db/src/testing/cross-tenant.ts:268). db test l.527. |
| No tenant oracle | pass | One 406 `unknown_recipient` covers every failure (l.183), and only after the signature check, so an unauthenticated caller cannot probe. db tests l.449 and l.467. |
| Logging has no content | pass | The controller logs only `failureLine(e)` (class + SQLSTATE) (controller l.81). Known errors are not logged. |
| Retry-timestamp risk (rule 7) | accepted residual risk | Documented in ADR-0126 rule 7. Follow-up card `.agent/backlog/T-0287.md` exists. Widening the window later is safe because receipts are permanent. |

### Findings (ADR-0126)

**m-1 (minor): the "link once" rule for `inbox_item_id` is not enforced.**
Location: packages/db/migrations/0093_ap_inbound_delivery_receipt.sql:17 says "linking the item once", but line 44 grants `UPDATE (inbox_item_id)` with no trigger to stop a second update.
- Failure scenario: any lf_app code path, including a future bug or an injected query inside a tenant transaction, can re-point or set to NULL `inbox_item_id` on a receipt that is meant to be permanent. The receipt no longer proves which item a signed delivery produced.
- What it cannot do: replay protection is unaffected, because the key columns cannot be updated, and the composite FK keeps any link inside the same tenant and company.
- Fix: a new forward-only migration with a BEFORE UPDATE trigger that refuses the update when `OLD.inbox_item_id IS NOT NULL` or when the new value is NULL. Add a db test.

**m-2 (minor): the shared reader takes its limits from whichever route is configured first.**
Location: app.ts, `opts.mailgunInbound?.limits ?? opts.sendgridInbound?.limits`.
- Failure scenario: when both routes are configured, any SendGrid-specific `limits` are silently ignored. An operator who tightens SendGrid bounds believes they apply, but they do not.
- Fix: refuse at startup when both are configured and both set limits that differ, or document a single limits source.
- Defaults are safe either way, so this is minor.

**I-1 (info): keys are parsed again on every request** (sendgrid-inbound.ts:153). They were already validated at startup, so this cannot cause a 500. It is a small cost per request; the parsed `KeyObject`s could be cached.

**I-2 (info): one budget for both providers.** An unauthenticated client that holds the shared slots (4 globally, 1 per IP, with minimum-rate and timeout rules) delays both Mailgun and SendGrid deliveries. ADR-0126 rule 2 accepts this on purpose. Both providers retry a 503 (`Retry-After: 30`), so nothing is lost.

**I-3 (info): partial delivery to several companies.** Each company commits on its own (l.189-215). Errors from ingest are content-based (inbox.ts:100, 145), so they are the same for every company. A transient error after company A has committed is retried by SendGrid: A then answers `duplicate` and B is delivered. No failure scenario was found. It could be worth one db test.

## ADR-0127 — check table

| Check | Result | Evidence |
|---|---|---|
| Permission on `/security-notices/no-recipient` | pass | security-notices.controller.ts uses `@RequirePermission('security_notices.read')`. db test l.229: Accountant and clerk get 403. |
| `/auth/me` count only for holders | pass | auth.controller.ts:65 checks `scope().access.permissions` (effective permissions) before the query. db test l.253: accountant, clerk, approver and another tenant get the unchanged body. |
| TenantTx / RLS | pass | Both queries run in `this.tx.get()` (auth.controller.ts:66 and the controller method). Plain SQL over RLS-forced tables. Tests on other tenants: module l.276 and l.300, api l.229 and l.253. Roles are tenant-wide, which matches the existing failed-notices list. |
| Account digits | pass | Values come only from the masked payload, reduced to the last 3 digits (security-notice-visibility.ts:76). The api test checks the full digits never appear (l.225). |
| Salesforce href construction | pass, see m-4 | `instance_url` CHECK is `^https://[A-Za-z0-9.-]+(:[0-9]+)?$` (0017:38). `salesforce_account_id` CHECK is `^[a-zA-Z0-9]{18}$` (0011:46). So the href is always `https://host[:port]/<18 alnum>`: no `javascript:` or `data:` scheme, and no path, query or userinfo injection. A NULL value stays NULL. The link uses `rel="noreferrer noopener"` (SecurityNoticesPage.tsx:239). React escapes the text. |

### Findings (ADR-0127)

**m-3 (minor, test gap): the claim that a scoped token gets no attention count is untested.**
Location: auth.controller.ts:45 states it, but the db tests only use session roles.
- Failure scenario: if `scope().access.permissions` were changed to role permissions, an API token without `security_notices.read`, held by an Owner, would receive the count without any test failing.
- Fix: add an api-db test that calls `/auth/me` with such a token.

**m-4 (minor, defence in depth): the Salesforce host is not checked against Salesforce domains.**
Location: security-notice-visibility.ts:62 and SecurityNoticesPage.tsx:239.
- The host is any HTTPS host allowed by the 0017 CHECK. It is not restricted to `*.salesforce.com`, `*.force.com` or `*.my.salesforce.com`.
- Failure scenario: an `instance_url` poisoned through a compromised or misconfigured OAuth token response would show administrators an "Open <supplier> in Salesforce" link to an attacker's host. That is phishing during exactly the step where they are verifying a bank change.
- Impact is limited: the same host already receives the connection's access token, so the link is not the main risk.
- Fix: on the web side, render the link only when `new URL(u).protocol === 'https:'` and the hostname ends in an allowlisted Salesforce suffix; otherwise show the "not linked" text. Optionally apply the same allowlist on the server.

**I-4 (info):** `countFailingSecurityNotices` runs on every `/auth/me` for holders. It is two counts over partial indexes (pending and failed only), so the cost is bounded and there is no DoS concern.

## Draft decision-log entries (not written to the log)

- **DL-1210**: Independent security review r16 of ADR-0126 / T-0223: PASS with 0 blockers, 0 majors and minors m-1 and m-2. ADR-0126 may move to Accepted under DL-0691. m-1 and m-2 go to a follow-up card.
- **DL-1211**: Independent security review r16 of ADR-0127 / T-0219 and T-0220: PASS with 0 blockers, 0 majors and minors m-3 and m-4. Acceptance under DL-0691 is confirmed. m-3 and m-4 go to a follow-up card.
- **DL-1212** (proposed): Receipts in `app.inbound_delivery_receipt` link their item at most once, enforced by a trigger in a new migration (m-1).
- **DL-1213** (proposed): External links built from stored integration URLs are rendered only for an https scheme on an allowlisted provider domain (m-4).
