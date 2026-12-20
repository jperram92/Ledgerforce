# Security review: T-0391 / ADR-0143 (stored PDF download and Salesforce PDF link)

- Reviewer: claude (security-reviewer role), independent of the builder session
- Branch: `feat/T-0391-pdf-download`, head `147834da`; merge-base with origin/main `b68afd9b`
- Date: 2026-12-20
- **Verdict: PASS** (no Critical, High or Medium findings; 2 Low, 5 Info)

## Commands run

```
git fetch origin feat/T-0391-pdf-download            # FETCH_HEAD = 147834da
git diff $(git merge-base FETCH_HEAD origin/main) 147834da   # merge-base b68afd9b
git worktree add /tmp/claude-0/s/154804194945/scratchpad/rr391 147834da
pnpm install --offline --frozen-lockfile
npx vitest run --project api-unit apps/api/src/security/content-disposition.test.ts      # 6/6 pass
npx vitest run packages/connectors/salesforce/src/writeback/pdf-link.contract.test.ts    # 4/4 pass
npx vitest run --project api-db apps/api/src/ar/invoice-pdf.db.test.ts                   # 5/5 pass (local initdb PG)
npx vitest run --project api-db apps/api/src/ap/payment-batch-aba.db.test.ts             # 1/1 pass
node --experimental-strip-types cd-probe.ts   # extra encoder cases: CRLF, quote, ';', '%', U+202E, U+2028, 255x 'é'
pnpm audit --prod                                                                        # No known vulnerabilities found
git diff b68afd9b 147834da -- package.json pnpm-lock.yaml '*/package.json'               # empty: no new dependency
```

## Checklist

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | No new table. `app.document_rendition` already has `tenant_id` and RLS ENABLE + FORCE with a policy on `app.tenant_id`, and lf_app is granted only SELECT and INSERT (`packages/db/migrations/0103_documents_document_rendition.sql`). The route reads through `this.tx.get()` (TenantTx), so the tenant comes from the session or token and never from the URL (`apps/api/src/ar/invoices.controller.ts:239-262`). The cross-tenant 404s, including a request that uses the other tenant's own company id, are tested (`apps/api/src/ar/invoice-pdf.db.test.ts:128-148`). |
| 2 | Roles | pass | The test runs as `lf_app` (`invoice-pdf.db.test.ts:84`). No migration. |
| 3 | Money-movement controls | n/a / pass | The ABA download keeps its permission, step-up, audit and SoD; only the header builder changed (`apps/api/src/ap/payment-batches.controller.ts:374-375`). |
| 4 | Secrets | pass | No secrets in the diff. The fake SF token `00DTEST…!pdflink` is a fixture accepted only by the local fake server. The link holds only two UUIDs (`packages/connectors/salesforce/src/writeback/mapping.ts:298-306`). |
| 5 | Input/transport | pass | `uuid()` rejects a malformed id or company with 400 before any DB access (`invoices.controller.ts:247,251`). The CSRF guard skips safe methods, which is correct for a side-effect-free GET (`apps/api/src/security/csrf.ts:13,19`). The route reaches no write path, and reads are not audited (`tenant.interceptor.ts:184`). |
| 6 | Ledger | pass | No ledger table is touched. Renditions are append-only (trigger `document_rendition_immutable`). |
| 7 | Dependencies | pass | No new runtime dependency. `pnpm audit --prod` is clean. |
| 8 | Logs | pass | Nothing new is logged. |

## Answers to the questions

**Cross-tenant or cross-company reads (IDOR, company_id tricks, narrow API tokens).** I found no way to do it.
- The lookup filters on `company_id`, `document_type` and `document_id` (`packages/modules/documents/src/invoice-rendition.ts:84-90`). RLS adds `tenant_id = app.tenant_id`, which is set from the principal.
- Supplying another tenant's company id returns nothing, because RLS filters that tenant's rows out. The company FK is composite `(tenant_id, company_id)`.
- LedgerForce has no per-user company ACL: roles apply tenant-wide, as on every other AR route. So within a tenant, `company_id` only selects a company and is not an authorisation boundary. That is consistent with the existing design and is not a regression.
- API tokens: the permission set is `effectivePermissions(roles, token.scopes)` (`apps/api/src/tenancy/tenant.interceptor.ts:223`). A token without `ar.read` in its scopes gets 403 even if its owner has the role.
- A sales user without `ar.read` gets 403 before any lookup (tested), so the 404 path is never reached without the permission.

**Do the 404s leak existence?** Not in any practical way.
- Draft, unknown id, other company and other tenant all go through one indexed single-row SELECT, then the same `NotFoundException` with the same body and the same global headers. The sandbox CSP and Content-Disposition are set only on 200.
- RLS hides other-tenant rows after the index probe, so timing could differ by microseconds. That is not measurable over the network against UUIDv7 ids with about 74 random bits.
- 400 is returned only for malformed input. 401 and 403 come before the lookup.

**Can the encoder be broken?** No.
- Control characters (C0, DEL, C1), `/` and `\` become `_` first.
- The fallback keeps only `[A-Za-z0-9 ._()-]`.
- `filename*` percent-encodes every byte outside RFC 8187 attr-char, including `%`, `'`, `"`, `;`, space and all non-ASCII.
- I probed CRLF + `Set-Cookie`, `"`, `;`, `%22`, U+202E, U+2028, lone surrogates and a 255-char non-ASCII name. The output was always printable ASCII with exactly one `filename` and at most one `filename*`.
- Node's `setHeader` would also refuse CR and LF as a second line of defence.
- Length is bounded: `file_name` is at most 255 characters (CHECK in 0103) and the prefix at most 20 characters with no control characters (number_series CHECK).

**Is the ABA header byte-identical?** Yes.
- The exporter builds names from `[A-Za-z0-9._-]` plus `-YYYYMMDD.aba` (`packages/modules/ap/src/aba-export.ts:139`). That set is a subset of FALLBACK_SAFE and contains no UNSAFE character, so `fallback === name` and the output is exactly `attachment; filename="<name>"`.
- The existing exact assertion still passes (`apps/api/src/ap/payment-batch-aba.db.test.ts:117-119`).

**Is the SameSite=Lax session safe for the Salesforce link?** Yes.
- A click on a Lightning Url field opens a top-level navigation (normally a new tab) with GET, so Lax sends `lf_session` and LedgerForce's own RBAC and RLS decide.
- CSRF on this GET has no effect: no state change, no audit write. The response is an attachment that a cross-site page cannot read: no CORS (ADR-0054) and CORP same-origin (`apps/api/src/security/security.ts:33`).
- Iframe or Lightning container: a cross-site iframe gets no Lax cookie. `frame-ancestors 'none'` and `X-Frame-Options: DENY` also block framing.
- `fetch()`, `<img>` and `<object>` from another site send no cookie and are blocked by CORP.
- Salesforce mobile in-app browsers will usually have no LedgerForce session and get 401. That is a usability issue only (tracked by T-0441).

**Can publicUrl be abused for open redirect or phishing?** No.
- `publicUrl` is operator configuration (LF_PUBLIC_URL), not tenant input. `publicHttpsOrigin` requires https, no userinfo, path `/`, no query and no fragment, and it returns the canonical `URL.origin` (`mapping.ts:273-289`).
- The ids are UUID-validated and lower-cased (`mapping.ts:296-306`).
- The route never redirects.
- Residual: see I-3 (explicit `pdfUrl` wins) and I-4 (the future T-0441 return-to).

**Is accepting ADR-0143 justified?** Yes. Option 4 avoids storing bearer credentials in a third-party CRM, adds no key-management mechanism, and keeps LedgerForce as the authority for every read. The rejection of signed URLs and Apex/LWC fetches is well reasoned in RQ-0250, which cites OWASP and MDN primary sources and an executed spike against Express's `content-disposition`. I recommend Accepted once the two doc nits in I-1 are fixed. They do not change the decision.

## Findings, ranked by severity

### L-1 (Low): Unicode bidi and format characters pass into `filename*`
`apps/api/src/security/content-disposition.ts:17` (`UNSAFE`) replaces only C0, DEL, C1, `/` and `\`. A tenant admin who controls the invoice prefix (20 characters at most) can place U+202E (RTL override), U+200B–U+200F, U+2028/2029 or U+FEFF in the name. `filename*` then carries them percent-encoded, and some user agents or OS shells display a spoofed name.
- Impact is limited. The real extension is always `.pdf` (`invoice-rendition.ts:140`), the Content-Type is application/pdf, and the attacker and victim are in the same tenant.
- Fix: also map Unicode category Cf and line/paragraph separators to `_` (for example `/[\p{Cc}\p{Cf}\u2028\u2029/\\]/gu`), and add a unit case.

### L-2 (Low): Cross-site download-detection XS-Leak (existence oracle)
`apps/api/src/ar/invoices.controller.ts:252-261`. Because the Lax cookie is sent on top-level navigation, an attacker page can `window.open` the link. A 200 attachment leaves the popup at about:blank, which is readable by the opener. A 404 navigates the popup cross-origin, and reading it throws. This tells the attacker whether a signed-in victim with `ar.read` can see invoice X in company Y.
- Impact is low: both UUIDs must already be known, and no content is disclosed.
- Optional hardening: require `Sec-Fetch-Site` to be `same-origin`, `none`, or `cross-site` only with `Sec-Fetch-User: ?1` (a user-activated navigation). Alternatively, accept the risk and record it in ADR-0143's consequences.

### I-1 (Info): ADR-0143 validation section is out of date
`Docs/adr/0143-stored-pdf-download-and-salesforce-pdf-link.md`, Validation:
- It cites `packages/connectors/salesforce/src/writeback/pdf-link.test.ts`. The file is `pdf-link.contract.test.ts`.
- It claims a 404 test for "an unrendered invoice". The test covers a draft and an unknown id, not a posted invoice with no rendition yet. That case takes the same `null` code path, so there is no behavioural gap, but the text should match or a case should be added.

### I-2 (Info): The cross-site click is not tested
`invoice-pdf.db.test.ts:52-56` always sends `sec-fetch-site: same-origin`. A case with `sec-fetch-site: cross-site` + `sec-fetch-mode: navigate` would pin the Salesforce-click path (it passes today because `csrf.ts:19` skips GET) and catch a future guard that breaks it.

### I-3 (Info): An explicit `pdfUrl` overrides the derived link
`mapping.ts:328` keeps any explicit `pdfUrl` from the payload. The `url` kind enforces https but not the LedgerForce origin. No producer sets `pdfUrl` today (grep: only FIELD_MAP references it), and payloads are server-built. If a producer ever copies user input into it, that becomes a phishing vector into Salesforce. Consider restricting `pdfUrl` to the `publicUrl` origin, or dropping the override.

### I-4 (Info): T-0441 sign-in round trip must validate the return target
ADR-0143 says T-0441 will add the sign-in round trip for a signed-out click. Its `return_to`/`next` parameter must be checked as a same-origin relative path. Otherwise the route becomes an open redirect from a link that Salesforce users trust. Add this to T-0441's acceptance criteria.

### I-5 (Info): Behaviour of the sandbox CSP in in-browser PDF viewers
Firefox opens PDF attachments inline in pdf.js by default. The `sandbox` CSP makes that document opaque-origin, which is the safe direction and matches RQ-0148. No action, but worth one E2E screenshot on Firefox if the evidence set grows.

## Hard-rule checks
- No test skips or weakened assertions in the diff. No deletions. No DROP or RENAME. No `.env` reads. No ledger writes. No floating-point money.
- No security-model change beyond ADR-0143, which is Proposed and is the subject of this review.
