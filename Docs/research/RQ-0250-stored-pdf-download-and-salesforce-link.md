---
id: RQ-0250
title: How is a stored invoice PDF served to authorised users, how is its file name encoded in Content-Disposition, and what may LF_Invoice__c.LF_PDF_Link__c hold without publishing tenant files?
status: answered
opened: 2026-12-15
resolved: 2026-12-15
opened_by: claude
linked_tasks: [T-0391, T-0119, T-0392, T-0440, T-0441, T-0462]
linked_adrs: [ADR-0143, ADR-0136, ADR-0054, ADR-0076, ADR-0079]
superseded_by:
---

# RQ-0250 — Stored PDF download, RFC 6266 file names and the Salesforce PDF link

## Question

- **Q1** Which route, permission, tenant source and response headers serve a stored rendition
  (`app.document_rendition`, T-0119) of an invoice?
- **Q2** How must the file name (it carries the tenant-configured invoice number, which may contain
  `"`, `;`, `/`, `\`, `%` and non-ASCII; T-0392 security review L-3) be put into
  `Content-Disposition`? Does the ABA download (`payment-batches.controller.ts:373`) have the
  same bug?
- **Q3** What may Salesforce's `LF_Invoice__c.LF_PDF_Link__c` hold: a short-lived signed URL, a
  long-lived bearer link, an authenticated LWC/Apex fetch, or a plain deep link into LedgerForce
  that needs a LedgerForce session? (RQ-0135 check 4: "do not publish tenant files".)
- **Q4** Do statements and adjustment notes get renditions (card goal)?

## Why it matters

Design §5.4 lists "PDF link" among the LedgerForce-owned LF_Invoice__c fields; §6 requires tenant
isolation and RBAC on every read. A wrong choice either publishes tax invoices (customer names,
ABNs, amounts, the remittance account of ADR-0079) to anyone holding a URL, or lets a tenant's
invoice prefix rewrite a response header (T-0392 L-3).

## Sources consulted

rfc-editor.org, cheatsheetseries.owasp.org and docs.stripe.com do not resolve from this session
(proxy); the OWASP and MDN sources were read from their GitHub source repositories, as RQ-0148 did.

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | https://raw.githubusercontent.com/OWASP/CheatSheetSeries/master/cheatsheets/REST_Security_Cheat_Sheet.md | 2026-12-15 | primary (OWASP) | "Passwords, security tokens, and API keys should not appear in the URL, as this can be captured in web server logs"; return 401 for missing credentials and 403 for credentials that lack access. |
| S2 | https://raw.githubusercontent.com/OWASP/CheatSheetSeries/master/cheatsheets/Session_Management_Cheat_Sheet.md | 2026-12-15 | primary (OWASP) | An ID "included in the URL, might disclose the session ID (in web links and logs, web browser history and bookmarks, the Referer header…)"; "Use `Cache-Control: no-store` on responses containing … sensitive session data". |
| S3 | https://raw.githubusercontent.com/mdn/content/main/files/en-us/web/http/reference/headers/content-disposition/index.md | 2026-12-15 | primary (MDN, RFC 6266 / RFC 5987 summary) | "`filename*` is preferred over `filename` when both are understood. It's recommended to include both for maximum compatibility, and you can convert `filename*` to `filename` by substituting non-ASCII characters with ASCII equivalents". |
| S4 | https://raw.githubusercontent.com/mdn/content/main/files/en-us/web/http/reference/headers/set-cookie/index.md | 2026-12-15 | primary (MDN) | `SameSite=Lax`: the cookie is sent cross-site only for a top-level navigation with a safe method — "requests made when the user clicks a link in the top-level browsing context from one site to another" — and not for `fetch()`, `<img>`/`<script>` subresources or navigations inside an `<iframe>`. |
| S5 | https://raw.githubusercontent.com/OWASP/CheatSheetSeries/master/cheatsheets/HTTP_Headers_Cheat_Sheet.md | 2026-12-15 | primary (OWASP) | `X-Content-Type-Options: nosniff`; `frame-ancestors` CSP. (Also S4 of RQ-0148.) |
| S6 | https://raw.githubusercontent.com/awsdocs/amazon-s3-userguide/main/doc_source/ShareObjectPreSignedURL.md | 2026-12-15 | primary (AWS docs) | "A presigned URL uses security credentials to grant time-limited permission to download objects. The URL can be entered in a browser…"; console maximum 12 hours, SDK/CLI maximum 7 days. Anyone holding the URL can download until it expires. |
| S7 | https://raw.githubusercontent.com/jshttp/content-disposition/master/README.md | 2026-12-15 | source (library used by Express `res.attachment`) | "Pass only the file name (e.g. using `path.basename`)"; ISO-8859-1 header charset; `fallback` option for the ASCII `filename`. |
| S8 | Spike: `node` with Express 5.2.1's own `content-disposition` 1.1.0 (`/tmp/…/rq250/spike.txt`, output below) | 2026-12-15 | experiment | `Q/"; filename*=UTF-8''evil.exe;x-000001.pdf` → `attachment; filename="\"; filename*=UTF-8''evil.exe;x-000001.pdf"` (everything before `/` dropped, quote escaped as a quoted-pair); `Rechnung ü€.pdf` → raw Latin-1 `ü` in `filename` plus `filename*`; `a\b.pdf` → `b.pdf`. |
| S9 | Repository: `apps/api/src/security/{security,csrf}.ts`, `auth/login.controller.ts:36`, `ap/inbox.controller.ts` (RQ-0148), `ap/payment-batches.controller.ts:373`, `packages/modules/ap/src/aba-export.ts:139`, `packages/connectors/salesforce/src/writeback/{mapping,writeback}.ts`, `infra/docker/nginx/default.conf.template`, migrations 0010, 0103 | 2026-12-15 | source code | Session cookie `lf_session` is `HttpOnly; SameSite=Lax`; CORS is never enabled (ADR-0054); every response already carries `Cache-Control: no-store`, `nosniff`, `default-src 'none'; frame-ancestors 'none'`, CORP same-origin; the API is served on the public origin (`/ar/…` proxied); the ABA file name is built from `batch_no` with every char outside `[A-Za-z0-9._-]` replaced by `_`; `number_series.prefix` excludes only control characters (≤ 20 chars); the write-back `url` kind accepts only `https://` URLs ≤ 255 chars. |
| S10 | Comparable systems (from the vendors' public documentation known to the author; not re-fetched this session): Stripe `invoice_pdf` / `hosted_invoice_url`, Xero "online invoice" links, QuickBooks "invoice link" | — | secondary | These are bearer links for the *customer*: anyone with the URL sees the invoice. They are designed for sending to the buyer, not for an internal CRM field that every CRM user, report, export and sandbox copy can read. |

Spike S8 output (verbatim):

```
express 5.2.1 content-disposition 1.1.0
"INV-0001.pdf" => attachment; filename="INV-0001.pdf"
"Q/\"; filename*=UTF-8''evil.exe;x-000001.pdf" => attachment; filename="\"; filename*=UTF-8''evil.exe;x-000001.pdf"
"Rechnung ü€.pdf" => attachment; filename="Rechnung ü?.pdf"; filename*=UTF-8''Rechnung%20%C3%BC%E2%82%AC.pdf
"a\\b.pdf" => attachment; filename="b.pdf"
```

## Findings

1. **Q1 route and permission.** Reading an invoice is `ar.read` (T-0131); the PDF holds nothing an
   `ar.read` user cannot already see (the invoice and the company's own remittance account, which
   the invoice prints for customers; ADR-0079 protects the *metadata* row, not the printed PDF).
   A safe GET under the existing invoice routes fits: `GET /ar/invoices/:id/pdf?company_id=`.
   The tenant comes from the authenticated principal (session or API token) through `TenantTx`
   (`SET LOCAL app.tenant_id`) and RLS on `app.document_rendition` (0103); `company_id` only
   selects among the tenant's companies, as on every other AR route. Another tenant's or
   company's invoice, and an invoice without a stored rendition, are the same 404 (S9; existing
   invoice routes). 403 without `ar.read`, 401 without credentials (S1).
2. **Q1 headers.** `Content-Type: application/pdf`, `X-Content-Type-Options: nosniff`,
   `Cache-Control: no-store` (S2: sensitive; the global header already says so, the route sets it
   explicitly so the guarantee does not depend on middleware order), `Content-Length`,
   `Content-Disposition: attachment` and the `sandbox` CSP used for inbox PDFs (RQ-0148; S5) —
   `attachment`, not `inline`, so no browser viewer runs inside the API origin under loosened
   framing headers (RQ-0148 finding).
3. **Q2 encoding.** Express's `res.attachment` (S7, S8) is safe against header injection (it
   quotes and escapes) but (a) drops everything before a `/` or `\` — an invoice prefix like
   `INV/2026/` would vanish from the name — and (b) relies on quoted-pair escaping of `"` in
   `filename`, which older user agents parse inconsistently, and (c) emits raw Latin-1 bytes.
   RFC 6266 with RFC 5987/8187 (S3) is met more robustly by: `filename="<ASCII fallback>"`
   using only `[A-Za-z0-9 ._()-]` (every other character → `_`, so no quote, backslash, `;` or
   `%` can appear), plus `filename*=UTF-8''<percent-encoded>` (RFC 8187 `attr-char` kept,
   everything else `%HH` of its UTF-8 bytes) whenever the fallback differs from the name. Path
   separators and control characters are replaced by `_` before either form. This needs ~30 lines
   of code and no dependency.
4. **Q2 ABA.** The ABA download interpolates the name raw (same pattern), but the name is built
   from `batch_no` with every character outside `[A-Za-z0-9._-]` already replaced (S9), so it is
   not exploitable today. Using the same encoder there removes the latent bug at no cost; its
   header is byte-for-byte unchanged for every name the exporter can produce.
5. **Q3 signed URLs.** A signed URL stored in a CRM field is a bearer credential at rest in a
   third-party system: every Salesforce user with read access to LF_Invoice__c, every report,
   data export, sandbox refresh and integration can download the PDF while it is valid (S6, S1,
   S2). A *short-lived* signed URL cannot live in a stored field (it would expire before most
   clicks; refreshing it means a write-back per expiry, API cost under design §5.6), and a long
   one is exactly the "publish tenant files" RQ-0135 check 4 forbids. Comparable products'
   invoice links (S10) are bearer links meant for the buyer, a different use. Signing also needs
   a key, its rotation and revocation (a new security mechanism).
6. **Q3 authenticated LWC/Apex fetch.** An LWC cannot call the LedgerForce API (no CORS by
   ADR-0054); an Apex callout through a Named Credential would authenticate as the *integration*
   user, so Salesforce sharing — not LedgerForce RBAC — would decide who reads the PDF, and the
   PDF bytes would pass through Salesforce. Both widen the trust boundary.
7. **Q3 deep link.** A non-secret deep link to the API route on the public origin
   (`https://<LF_PUBLIC_URL>/ar/invoices/<id>/pdf?company_id=<company>`) grants nothing by itself:
   the click is a top-level, safe-method navigation, so the browser sends the `SameSite=Lax`
   session cookie (S4) and LedgerForce's own RBAC and RLS decide; a person without a
   LedgerForce session gets 401, one without `ar.read` 403, another tenant's user 404. Embedding
   it in a frame, image or `fetch()` from another site sends no cookie (S4) and is refused by
   `frame-ancestors 'none'`/CORP anyway. The URL carries two UUIDs, no secret, so logs,
   bookmarks and Referer leaks (S2) disclose nothing usable. Inference: this is the
   "authenticated LedgerForce page" option of the card, without a new mechanism.
8. **Q3 who builds the link.** Outbox payloads are stored long-term and replayed; baking the
   public origin into them would make an origin change rewrite stale links on replay. The
   write-back handler (worker side) knows the deployment's public URL and the event's company,
   so it derives `LF_PDF_Link__c` for invoice rows whose status is not Draft. The `url` field
   kind accepts only https (S9), so the handler takes the link base only when it is an https
   origin. The handler is not yet registered in `apps/worker/src/main.ts` (S9) — wiring it with
   `LF_PUBLIC_URL` is follow-up work (T-0441).
9. **Q4.** Adjustment notes are issued tax documents (ADR-0140) that are emailed and must be
   reproducible exactly as issued, like invoices: they should get renditions (`document_type`
   `adjustment_note`; the 0103 format CHECK already allows it) — follow-up card T-0440.
   Statements are point-in-time summaries regenerated on request and carry no tax-document
   status; no rendition is stored for them.

## Conclusion / decision

- Add `GET /ar/invoices/:id/pdf?company_id=` with `@RequirePermission('ar.read')`, tenant from the
  principal (TenantTx + RLS), 404 for anything not visible or not rendered, and the headers of
  finding 2 (DL-1578).
- Add `contentDispositionAttachment(name)` in `apps/api/src/security/content-disposition.ts`
  (finding 3) and use it for the PDF and the ABA download (DL-1577).
- `LF_PDF_Link__c` holds a non-secret deep link to that route; no signed URLs, no Apex fetch
  (DL-1576, ADR-0143 — security, Proposed until the independent security review).
- The write-back handler takes an optional `publicUrl` (https origin) and derives the link for
  non-draft invoice rows (DL-1579).
- Statements: no rendition. Adjustment notes: rendition, carded as T-0440 (DL-1580).

## Confidence

`high` for Q1, Q2 (executed spike, primary MDN/OWASP), Q3 cookie behaviour (MDN) and the
repository facts. `medium` for the comparable-systems remark S10 (not re-fetched this session;
it does not change the decision).

## Addendum A1 (2026-12-20, T-0442) — Fetch Metadata against the cross-site popup oracle

Added after resolution; the record above is unchanged. No new RQ number was reserved for T-0442,
so the question (T-0391 security review L-2) is answered here, where the route was decided.

**Question.** Should `GET /ar/invoices/:id/pdf` use Fetch Metadata (`Sec-Fetch-Site`,
`Sec-Fetch-User`, `Sec-Fetch-Mode`, `Sec-Fetch-Dest`) to refuse a scripted cross-site popup that
tells a download (popup stays same-origin with the opener) from a 404 (popup navigates away),
without breaking the Salesforce `LF_PDF_Link__c` click? Or should the residual be recorded?

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| A1-S1 | https://raw.githubusercontent.com/w3c/webappsec-fetch-metadata/main/index.bs | 2026-12-20 | primary (W3C spec) | "`Sec-Fetch-User` … exposes whether or not a navigation request was triggered by user activation"; it is set only if the request "is a navigation request" and its user-activation flag is true; headers are appended only for potentially trustworthy (https) URLs. |
| A1-S2 | https://raw.githubusercontent.com/mdn/content/main/files/en-us/web/http/reference/headers/sec-fetch-user/index.md (and `sec-fetch-site`, `sec-fetch-dest`) | 2026-12-20 | primary (MDN) | "When a request is triggered by something other than a user activation, the spec requires browsers to omit the header completely"; a user's link click sends `Dest: document`, `Mode: navigate`, `Site`, `User: ?1`. `Sec-` headers are forbidden request headers (page script cannot set them). |
| A1-S3 | https://raw.githubusercontent.com/xsleaks/wiki/master/content/docs/attacks/navigations.md | 2026-12-20 | secondary (XS-Leaks wiki) | "Download Navigation (without iframes)": `win = open(url)`; if the response is an attachment the window stays same-origin and `win.origin` is readable, otherwise it throws — exactly review L-2. Works "regardless of any Framing Protections". |
| A1-S4 | https://raw.githubusercontent.com/xsleaks/wiki/master/content/docs/defenses/isolation-policies/resource-isolation.md | 2026-12-20 | secondary (XS-Leaks wiki; Google's web.dev policy) | Resource Isolation Policy: allow no `Sec-Fetch-Site` (old browsers), `same-origin`/`same-site`/`none`, and *every* `navigate` GET — so it does **not** stop a popup oracle. |
| A1-S5 | https://raw.githubusercontent.com/xsleaks/wiki/master/content/docs/defenses/isolation-policies/navigation-isolation.md | 2026-12-20 | secondary (XS-Leaks wiki) | Navigation Isolation Policy blocks all cross-site `navigate`/`nested-navigate` requests; "has the potential to break an application since it blocks all cross-site navigations, including navigations through hyperlinks"; suggests user confirmation instead of hard refusal. |
| A1-S6 | https://raw.githubusercontent.com/OWASP/CheatSheetSeries/master/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.md | 2026-12-20 | primary (OWASP) | `Sec-Fetch-Site` is the primary signal; use `Sec-Fetch-Mode`/`Dest`/`User` "to further refine or tailor policies … (for example, allowing top-level navigation requests …)"; supported in all major browsers since March 2023 (Safari 16.4+), legacy fallback required. |
| A1-S7 | https://raw.githubusercontent.com/golang/go/master/src/net/http/csrf.go | 2026-12-20 | source (Go 1.25 `CrossOriginProtection`) | A standard-library Fetch Metadata guard: safe methods always allowed; requests "without Sec-Fetch-Site or Origin headers are currently assumed to be" same-origin/non-browser and allowed. Shows the industry default of failing open for header-less clients. |
| A1-S8 | Repository: `apps/api/src/security/csrf.ts` (ADR-0076) | 2026-12-20 | source code | LedgerForce already uses `Sec-Fetch-Site` (same-origin/none) for unsafe cookie requests and skips safe methods, so GET downloads had no Fetch Metadata check. |
| A1-S9 | Experiment: Node 22 `fetch()` with `sec-fetch-mode: navigate` against a local echo server | 2026-12-20 | experiment | Node's fetch overwrites it with `sec-fetch-mode: cors` (keeps the other `sec-fetch-*`). The db test therefore sends requests through `node:http` to stand in for a browser navigation. |

**Findings.**
1. Neither published policy fits: Resource Isolation (A1-S4) lets the popup oracle through, and
   Navigation Isolation (A1-S5) breaks the Salesforce link, which is a cross-site navigation.
2. `Sec-Fetch-User: ?1` separates the two cases the review named: a user's click on the
   Salesforce link carries it (A1-S2); `window.open` or `popup.location = …` driven by script
   without a fresh user activation does not (A1-S1). Popup blockers already stop most
   activation-less `window.open`, but once a page holds one popup it can re-navigate it in a loop
   without activation; requiring `?1` turns "one click → unlimited probes" into "one probe per
   click".
3. Requiring `Mode: navigate` and `Dest: document` too keeps the allowance to top-level document
   navigations (no `iframe`, `embed`, `object`); cross-site subresources get no Lax cookie anyway.
4. `same-site` is treated like `cross-site`: the API and the web app share one origin (S9), so no
   legitimate caller is same-site but not same-origin, and a sibling subdomain may be someone
   else's.
5. Requests without `Sec-Fetch-Site` must pass (A1-S6, A1-S7): browsers before 2023 and API
   clients with a bearer token. Those keep the T-0391 behaviour (residual).
6. The refusal must be indistinguishable from not-found (same status, body, headers), or it
   would itself be the oracle; it runs after 401/403 and before the lookup.

**Conclusion.** Enforce (DL-1587, ADR-0143 amendment 1): same-origin, none and header-less
requests pass; any other `Sec-Fetch-Site` passes only with `Mode: navigate`, `Dest: document` and
`User: ?1`; otherwise the not-found 404. Residual: one existence bit per lured user click, and
browsers without Fetch Metadata. Confidence: high (spec, MDN, OWASP, executed tests).

**Correction to addendum A1 (2026-12-20, DL-1596).** Finding 2's "one probe per click" and the
conclusion's "one existence bit per lured user click" are wrong. The T-0442 independent security
review ran Chromium 158 against an exact copy of the policy: after one trusted click, a popup
re-navigated from script kept `Sec-Fetch-User: ?1` for about five seconds (9 probes in 4.4 s), the
lifetime of transient user activation in the HTML specification. The residual is a burst of
existence checks per lured click (`.agent/evidence/T-0442/security-review-1.md`, F-1); T-0449
evaluates the interstitial remedy.

## Addendum A2 (2026-12-21, T-0441) — the sign-in round trip for a signed-out PDF link

Added after resolution; the record above and addendum A1 are unchanged. No new RQ number was
reserved for T-0441, so its questions are answered here, where the route was decided.

**Questions.** (1) How does a signed-out click on `LF_PDF_Link__c` reach sign-in and come back
without opening a redirect (T-0391 review I-4)? (2) Where does the return path live during the
IdP round trip? (3) An IdP that returns by a script-submitted form drops `Sec-Fetch-User`, so the
Fetch Metadata policy of DL-1587 would answer the PDF route with the not-found 404 (T-0442 review
F-4): where must the round trip land? (4) Does the worker register the write-back handler
anywhere today (overlap with T-0067)?

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| A2-S1 | https://raw.githubusercontent.com/OWASP/CheatSheetSeries/master/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.md | 2026-12-21 | primary (OWASP) | "Where possible, have the user provide short name, ID or token which is mapped server-side to a full target URL"; "For local return URLs, use a framework helper that rejects non-local destinations, such as ASP.NET Core LocalRedirect or IsLocalUrl"; do not use raw prefix matching. |
| A2-S2 | https://raw.githubusercontent.com/django/django/main/django/utils/http.py (`url_has_allowed_host_and_scheme`) | 2026-12-21 | source (Django) | Comparable framework check for `next=`: "Chrome treats \ completely as / in paths"; "Chrome considers any URL with more than two slashes to be absolute"; refuses URLs starting with `//` or `///`, with a scheme, or starting with control characters "Some browsers (like Chrome) ignore". |
| A2-S3 | https://raw.githubusercontent.com/w3c/webappsec-fetch-metadata/main/index.bs §Redirects | 2026-12-21 | primary (W3C spec) | `Sec-Fetch-Site` "walks the request's entire url list, and will send `cross-site` if any URL in the list is cross-site"; a chain that passes through another site and "redirects all the way back" is still `cross-site`. `Sec-Fetch-User` is sent only when the navigation's user-activation flag is true. |
| A2-S4 | https://raw.githubusercontent.com/mdn/content/main/files/en-us/web/http/reference/headers/set-cookie/index.md | 2026-12-21 | primary (MDN) | `SameSite=Lax` cookies are sent on a cross-site top-level navigation with a safe method, including "an assignment to document.location, or a form submission" (GET), not on cross-site POST. |
| A2-S5 | Repository: `packages/db/migrations/0019_auth_mfa_step_up.sql` | 2026-12-21 | source | `auth_request_step_up_shape` allows `return_to` only on step-up rows (`session_id IS NULL … AND return_to IS NULL` for logins); `auth_request_return_to_path` requires `^/`, no `//`, no `\`, ≤ 512. |
| A2-S6 | Repository: `apps/api/src/auth/auth.controller.ts` (`RETURN_TO`, ADR-0025 step-up) | 2026-12-21 | source | The step-up route already accepts only `^\/(?![/\\])[A-Za-z0-9\-._~!$&'()*+,;=:@%/?]{0,511}$`: one leading slash, no second `/` or `\`, no scheme, no control or space characters, no `#`. |
| A2-S7 | Repository: `apps/worker/src/main.ts`; `.agent/backlog/T-0067.md` notes | 2026-12-21 | source | The worker registers no `salesforceWriteBackHandler`; T-0067's notes say "Wire it in when the worker gets its runtime config (kms, http clients)". `fetchHttpPost` / `fetchHttpRequest` are the production clients exported by the connector. |
| A2-S8 | Repository: `infra/docker/nginx/default.conf.template` | 2026-12-21 | source | `/ar/…` goes to the API; `/sign-in` and `/sales/…` are web routes (`try_files … /index.html`) on the same origin. |

**Findings.**
1. *Server-derived target (Q1).* The API builds the return path itself from the two UUIDs it has
   already validated: `/sales/invoices/<invoice id>?company_id=<company id>` (the web invoice
   page), never from the raw request URL (A2-S1 "mapped server-side"). Only a signed-out
   top-level document navigation (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) whose
   401 is "no session" or "session expired" gets `303 See Other` to
   `/sign-in?return_to=<that path>`; API clients, bearer tokens, `fetch()` and requests without
   Fetch Metadata keep the 401 JSON. The redirect happens before the Fetch Metadata check and
   before any lookup, and is identical for every id, so it tells a signed-out caller nothing.
2. *Validation at every hop (Q1).* The web sign-in page, `GET /t/:slug/auth/login?return_to=` and
   `/auth/callback` each accept the return path only if it matches the step-up `RETURN_TO` rule
   (A2-S6), which already covers Django's cases (A2-S2: `//`, `///`, `\`, schemes, leading
   control characters, whitespace) and the database CHECK (A2-S5). The login route refuses an
   invalid value with 400 `invalid_request` before contacting the IdP; the callback ignores an
   invalid stored value and goes to `/`.
3. *Transport (Q2).* The database cannot hold it: login rows must have `return_to IS NULL`
   (A2-S5), and T-0441 has no migration. The value travels in its own cookie `lf_return_to`
   (HttpOnly, SameSite=Lax, Path=/auth, the 10-minute pre-auth lifetime, Secure as the session
   cookie), set by the login route and cleared by the callback. A Lax cookie reaches the GET
   callback after an IdP redirect or a script-submitted GET form (A2-S4), like `lf_oidc` already
   does. A forged or injected cookie can only name another same-origin path, because the callback
   re-validates it (finding 2). Step-up keeps its database `return_to` and ignores the cookie.
4. *Landing page (Q3).* After an IdP on another site the whole chain is `cross-site` (A2-S3), and
   a script-submitted return carries no `Sec-Fetch-User`; the PDF route would refuse it under
   DL-1587. The round trip therefore lands on the same-origin web invoice page, which offers a
   "Download PDF" link; the user's click there is a new navigation from a LedgerForce document
   (`Sec-Fetch-Site: same-origin`), which DL-1587 allows. This is also the interstitial shape
   T-0449 evaluates for the signed-in case; T-0441 does not change the Fetch Metadata policy.
5. *Web invoice page.* The page today uses the first company; with `company_id` in the return
   path it must use that company when it is one of the user's companies (otherwise the first, as
   before), so the link from Salesforce opens the right invoice in a multi-company tenant.
6. *Worker (Q4).* No overlap with T-0067 (A2-S7): T-0441 adds the registration. The handler needs
   the KMS (sealed Salesforce tokens), so without `LF_KMS_PROVIDER` it is not registered and the
   gap is logged, as for mailbox polling. `LF_PUBLIC_URL` must be an https origin to become the
   link base (the handler refuses anything else, DL-1579); local installs use
   `http://ledgerforce.localhost:8080` (accepted by the API for localhost), so an `http:` value
   registers the handler without links and logs why, and a value that is not an origin at all
   stops the worker at start, like other malformed configuration.

**Conclusion.** Build findings 1–6 (DL-1607..DL-1610). Residual: a browser without Fetch Metadata
gets the 401 JSON on a signed-out click (as before T-0441). Confidence: high (OWASP, W3C, MDN,
Django source, repository facts, executed tests).

## Addendum A3 (2026-12-21, T-0462) — binding the return path to the login, dot segments, and the A2 wording

Added after resolution; the record above and addenda A1 and A2 are unchanged. It answers the
questions of T-0462, the follow-up card of the T-0441 security review
(`.agent/evidence/T-0441/security-review-1.md`, findings L-1, L-2, I-1, I-4, I-5).

**Questions.** (1) How do comparable systems keep a sign-in return path so that another site or a
sibling subdomain cannot choose it, and can LedgerForce do the same without a migration? (2) Should
`lf_return_to` (and the other auth cookies) use the `__Host-` prefix? (3) Which path forms must
the return-path rule also refuse so that no accepted value resolves to a `//host` pathname?
(4) Does a malformed `LF_PUBLIC_URL` need to stop a worker that cannot write back at all?

| # | Source | Accessed | Kind | What it says |
|---|---|---|---|---|
| A3-S1 | https://raw.githubusercontent.com/mdn/content/main/files/en-us/web/http/reference/headers/set-cookie/index.md (cookie prefixes) | 2026-12-21 | primary (MDN) | `__Host-` cookies "must be set with the `Secure` attribute by a secure page (HTTPS)", "must not have a `Domain` attribute specified, and the `Path` attribute must be set to `/`"; this guarantees they are "only sent to the host that set them" and "cannot be overridden on any path on that host". Browsers without prefix support accept prefixed cookies without these assurances. |
| A3-S2 | https://raw.githubusercontent.com/OWASP/CheatSheetSeries/master/cheatsheets/Session_Management_Cheat_Sheet.md (Cookies) | 2026-12-21 | primary (OWASP) | `__Host-` "prevents subdomain forgery and HTTPS downgrade attacks" and is "recommended for session IDs"; a permissive `Domain` lets another application on the same domain set the cookie (session fixation); keep `Domain` unset and `Path` narrow. |
| A3-S3 | https://raw.githubusercontent.com/django/django/main/django/contrib/auth/views.py (`RedirectURLMixin.get_redirect_url`) | 2026-12-21 | source (Django) | `next` comes from the login form's POST field (or GET) and is checked with `url_has_allowed_host_and_scheme`; it is carried through the form, not in a separate cookie. A login that goes to an external IdP (django-allauth) keeps it in the server-side session. |
| A3-S4 | https://raw.githubusercontent.com/omniauth/omniauth/master/lib/omniauth/strategy.rb (`store_origin`, `callback_call`) | 2026-12-21 | source (Rails/OmniAuth) | The request phase stores `session['omniauth.origin']` only if `safe_origin?`; the callback reads it back from the same Rack session (Rails' default store is a signed and encrypted host-only cookie), i.e. bound to the sign-in transaction, not a free-standing cookie. |
| A3-S5 | https://raw.githubusercontent.com/keycloak/keycloak/main/services/src/main/java/org/keycloak/protocol/oidc/endpoints/AuthorizationEndpoint.java (`updateAuthenticationSession`) | 2026-12-21 | source (Keycloak) | `authenticationSession.setRedirectUri(redirectUri)` and the `state` as a client note: the return target and the state live together in the server-side authentication session of that one login. |
| A3-S6 | https://raw.githubusercontent.com/whatwg/url/main/url.bs (path state) | 2026-12-21 | primary (WHATWG URL) | A single-dot segment is "." or "%2e" (ASCII case-insensitive); a double-dot segment is ".." or ".%2e", "%2e." or "%2e%2e". The parser removes them, so `/..//evil.example` becomes the pathname `//evil.example`. |
| A3-S7 | Repository: `apps/api/src/auth/oidc.service.ts` (`authorize`, `complete`), `login.controller.ts` | 2026-12-21 | source | `lf_oidc` is `<tenant id>.<state>`; `complete` refuses the callback unless the `state` query parameter equals the cookie's state and consumes that one `app.auth_request` row once. The state is 32+ random bytes per login (`client.randomState()`), unknown to anyone but that browser before the login starts. `secureCookies` is true only when the public URL is https; local installs run on `http://ledgerforce.localhost:8080`. |
| A3-S8 | Probe P3 of the T-0441 security review; `session-tenant-resolver.ts` `readCookie` | 2026-12-21 | spike (reviewer) | With a planted `lf_return_to` (`Domain=<parent>`, more specific path or older) before the real one, the callback landed on the planted page; `readCookie` takes the first match, and the callback clears only the host-only cookie. |

**Findings.**
1. *Bind to the login (Q1).* Django, OmniAuth and Keycloak all keep the return target inside the
   state of the one sign-in transaction (A3-S3..S5); none trusts a free-standing cookie. LedgerForce
   cannot add the path to the login row without a migration (A2-S5), but it can bind the cookie to
   the row: `lf_return_to` becomes `<binding><path>`, where `<binding>` is the base64url SHA-256 of
   that login's OIDC `state` (43 characters, then the path starting with `/`). The callback has
   already proved the state (A3-S7), so it honours a `lf_return_to` value only when its binding is
   the SHA-256 of the callback's own state, and only when exactly one distinct bound path is
   present; anything else (unbound, bound to another login, two different values) lands on `/`.
   A sibling subdomain cannot know a future login's state, so a planted cookie, whatever its
   `Domain`, `Path` or order, never matches. A digest rather than the state itself keeps a second
   copy of the state out of the cookie jar. A server secret (HMAC) would add nothing: the value is
   not secret from the browser that holds it, and integrity comes from the unguessable state.
2. *`__Host-` (Q2).* Recommended for session cookies (A3-S2), but it needs `Secure` and `Path=/`
   (A3-S1). `lf_return_to` and `lf_oidc` are deliberately `Path=/auth`, and local installs are
   plain http (A3-S7), where a `__Host-` cookie is refused. With finding 1 the integrity of the
   return path no longer depends on the cookie name; the residual the reviewer noted — a sibling
   subdomain can also plant `lf_session` or `lf_oidc` (login CSRF into the attacker's account) —
   is a separate, pre-existing class that a `__Host-` rename of all three cookies (https
   deployments only, Path changes to `/`, every user signs in again once) would close. That is
   carded as T-0468 rather than folded in here.
3. *Cleanup (I-1).* A failed callback clears `lf_oidc` and `lf_return_to` before answering, like a
   successful one; with finding 1 a stale cookie could not be reused anyway (the state is consumed),
   but nothing should outlive the transaction that it belongs to.
4. *Dot segments and `//` (Q3).* WHATWG removes dot segments, including the `%2e` spellings
   (A3-S6), so `/..//x`, `/.//x`, `/%2e%2e//x` resolve to the pathname `//x`. The rule additionally
   refuses `//` anywhere and any path segment (before `?`) that is a single- or double-dot segment
   in any of the WHATWG spellings. The query part keeps its own characters (a `..` in a query
   value is not a path segment), but `//` is refused there too because no LedgerForce page needs
   it and a single rule is easier to keep identical in the API and web copies. The database CHECK
   of 0019 refuses only a *leading* `//` (`return_to !~ '^//'`); the step-up route uses the same
   stricter API rule, so the CHECK stays a backstop (correcting A2-S5, which said "no `//`").
5. *Worker without KMS (Q4).* `LF_PUBLIC_URL` matters to the worker only for write-back links,
   which need the KMS. Without the KMS a malformed value now logs that it is ignored and the worker
   continues (outbox, render, email and Stripe work keep running); with the KMS it still stops the
   worker at start. The API's `webUrl` is a different contract (it accepts a path prefix for the
   OIDC redirect URI), so aligning the two forms was rejected.

**Conclusion.** Build findings 1, 3, 4 and 5 (DL-1643..DL-1646); card finding 2 as T-0468.
Confidence: high (MDN, OWASP, WHATWG, Django, OmniAuth and Keycloak source, the reviewer's probe,
repository facts).
