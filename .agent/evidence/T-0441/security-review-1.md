# Independent security review: T-0441 (Salesforce PDF link end to end, ADR-0143 amendment 2)

- Reviewer: claude (security-reviewer role, independent of the builder)
- Branch: `feat/T-0441-salesforce-pdf-link-live`, head `16bc0172`, base `48e33702`
- Date: 2026-12-21
- Mode: read-only on the main checkout. Tests ran in a throwaway worktree at `16bc0172`, which has since been removed together with its `node_modules`. Nothing was committed.

## Verdict: PASS

No Critical, High or Medium findings. There are 2 Low and 7 Info findings below. None of them blocks a merge. L-1 and L-2 are worth a follow-up card.

## Answers to the questions

### Q1 — `apps/api/src/auth/sign-in-redirect.filter.ts` (303 for a signed-out navigation)
- **Open redirect? No.** The Location is a constant `/sign-in?return_to=` plus `encodeURIComponent('/sales/invoices/<id>?company_id=<company>')` (filter.ts:41-42). Both ids must match a strict UUID regex (filter.ts:21, :40). A repeated `company_id`, the `company_id[a]` form, CRLF, a missing value or a non-UUID id all keep the 401 (probe P1). An extra `&return_to=//evil` on the PDF URL is ignored (P1).
- **Built only from validated UUIDs? Yes.** `single()` refuses arrays and objects. Ids are lowercased before use. Nothing else from the request is copied into the path.
- **Invoice existence leak? No.** An unknown id, a draft and a real invoice all get the same status and shape. The Location echoes only the id the caller supplied. The 401 comes from `TenantInterceptor` before any tenant transaction or lookup (`tenancy/tenant.interceptor.ts:142`), and the method-scoped filter catches it there. Running before Fetch Metadata only matters to a signed-out caller, who learns nothing. A cross-site page cannot read the 303 either.
- **401 contract for API clients? Unchanged.** The filter applies only to GET with no `Authorization` header (an empty one counts as present), `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document`, and only to the reasons `unauthenticated` and `session_expired` (filter.ts:33-37). `step_up_required` still gets JSON. HEAD gets a 401 and POST gets a 404. I compared the 401 on this route (filtered) with `GET /ar/invoices/:id` (unfiltered): the body and every security header are identical (P1). The app has no global exception filter (`useGlobalFilters` and `APP_FILTER` are absent), so `BaseExceptionFilter` is the default path.
- **Login CSRF? No new vector.** The 303 only shows the sign-in form, and the user must type the slug and submit it. The callback still needs the browser's own `lf_oidc` state cookie, so an attacker cannot log the victim into the attacker's account. One thing already existed before T-0441: the GET login route plus an IdP SSO session lets a third party force a login into the victim's own account. T-0441 adds only the choice of a same-origin landing path (see L-1 and L-2).

### Q2 — `return_to` validation (`apps/api/src/auth/return-to.ts:8`)
I fuzzed the regex directly and then sent the cases end to end through the login route, a real OIDC provider and the callback:

| Input | Result |
|---|---|
| `//evil`, `///evil`, `/\evil`, `\\evil`, `javascript:…`, `evil.com` | rejected |
| tab, CR, LF, space, `#`, U+2215, U+FF0F, U+3002, over 512 characters | rejected |
| `/%2F%2Fevil`, `/%5Cevil`, `/%09/evil`, `/%0d%0a…` | accepted, but the browser resolves them to a **same-origin** path (`https://lf/%2F%2Fevil`). Location keeps the `%XX`, so no CRLF injection. |
| `/javascript:alert(1)`, `/@evil`, `/:@evil`, `/;//evil`, `/?//evil` | accepted, same-origin |
| **`/..//evil.example`, `/.//evil.example`** | **accepted.** The callback answers `303 Location: /..//evil.example`, which the browser resolves to `https://<lf-origin>//evil.example`. That is still same-origin, but see L-2. |
| cookie `%2F%2Fevil` or `%2F%5Cevil` (decoded at the callback) | rejected, falls back to `/` |
| cookie `/%252F%252Fevil` | decodes to `/%2F%2Fevil` and is accepted, same-origin |

- **Cookie tossing:** see **L-1**. A sibling subdomain can plant `lf_return_to` with `Domain=<parent>` and either a more specific path (`/auth/callback`) or an earlier creation time. `readCookie` takes the first match (`session-tenant-resolver.ts:33-38`), so the planted value wins over the legitimate one (probe P3: the callback landed on the planted `/settings/users`). The callback re-validates the value, so the attacker can only choose a same-origin path.
- **Cleared after use? Yes, on success** (`login.controller.ts:96`, confirmed with `Expires=1970`). It is not cleared on a failed callback (I-1), and the clear only removes the host-only cookie, so a planted parent-domain cookie survives (L-1).

### Q3 — Worker write-back registration
- **Only with KMS: yes** (`salesforce-writeback.ts:61-67`). `main.ts:147-155` registers the handler once.
- **https only for links: yes.** I probed 22 `LF_PUBLIC_URL` values:
  - `http:` gives no link plus a warning.
  - A path, credentials, `?`, `#`, `ftp:`, `javascript:`, a bare host, a scheme-relative URL or the `evil\@host` trick all stop the worker.
  - Trailing slashes, dot segments, upper case and an embedded tab are normalised by WHATWG to the operator's intended origin.
  - The connector's `publicHttpsOrigin` and `invoicePdfLink` check the origin again.
- **Token leak or other-origin links: no.**
  - The link holds only the two UUIDs and the configured origin. It carries no credentials.
  - The warning and error strings do not echo the value.
  - Salesforce calls use the trusted-instance-origin check and `redirect: 'error'` (`connectors/salesforce/src/writeback/collections.ts:21-22`, `request-origin.ts`).
  - A link to another origin needs the operator to set `LF_PUBLIC_URL` to that origin, which also breaks OIDC.
  - One availability nit: I-4.

### Q4 — Web
- **Sign-in page `return_to` check:** the route's `validateSearch` and the component both call `sameOriginReturnPath` (`router.tsx:73-89`). The API checks again at login and at the callback. The value is never rendered (the notice text is fixed). The page sets `Referrer-Policy: same-origin` (nginx `default.conf.template:58,65`), so the invoice and company ids in the URL do not reach the IdP in a Referer.
- **`company_id` hint:** it only selects from `company.data`, which is the user's own companies (`InvoicePage.tsx:145-146`). A foreign or invalid value falls back to the first company (e2e test `SS-PLAT-429 … falls back to the first`). The server enforces membership, RBAC and RLS anyway. UI-confusion note: I-3.
- **TanStack keeps dropped keys: confirmed, and it is wider than this route.** In router-core 1.171.34 (`src/router.ts:1615-1621`), `search = { ...parentSearch(raw), ...validated }`, so any key a `validateSearch` leaves out stays raw in `useSearch()`. Every route in `router.tsx` that drops an invalid value (week, bank ids, journal status, credit-note ids, coded, mailbox) hands the raw string to its component. The `search.strict` option does not help, because it only affects `buildLocation`. The impact today is limited:
  - Every web API client builds path segments with `encodeURIComponent` (`seg`), so client-side path traversal is not possible.
  - There are no HTML sinks (no `dangerouslySetInnerHTML` or `innerHTML`).
  - The server re-validates everything.

  Details and the fix are in I-2. T-0441's re-checks in the components are correct.

### Q5 — Is the ADR amendment accurate?
Yes, in substance. Items 1-4 match the code and my probes. Wording nits are listed in I-5.

## Findings ranked by severity

### L-1 (Low) — `lf_return_to` is not bound to the login transaction and can be planted from a sibling subdomain
- **Evidence:** `apps/api/src/auth/login.controller.ts:69-70` sets and clears a plain cookie with no prefix. `:95` reads the first `lf_return_to` (`session-tenant-resolver.ts:33-38`). `:96` clears only the host-only cookie. Probe P3: with a planted cookie ahead of the real one, the callback redirected to the planted `/settings/users`.
- **Impact:** an attacker who controls a sibling subdomain can choose the same-origin page where the victim lands after **every** later sign-in, for as long as the planted cookie lives. This includes logins started without `return_to`, because those also clear only the host-only cookie. Combined with the GET login route and an SSO session, the attacker can force "sign in and open page X". The impact is bounded by re-validation (same-origin only) and by GET routes being safe. The same attacker could already plant `lf_session` or `lf_oidc`, which also lack `__Host-`, so this does not change the threat class. DL-1608 rejected signing the cookie because "the value grants nothing". That is true, but it ignores this integrity point.
- **Fix (follow-up):** bind the return path to the auth request. Options:
  - carry it inside the sealed or HMAC'd `lf_oidc` value;
  - or store a hash of it with the login `auth_request` in a future additive migration;
  - or at least refuse to honour `lf_return_to` (fall back to `/`) when the Cookie header contains more than one `lf_return_to`.

### L-2 (Low) — `RETURN_TO` accepts dot-segment paths that resolve to a `//host` pathname
- **Evidence:** `apps/api/src/auth/return-to.ts:8` (and the copy in `apps/web/src/return-to.ts:7`) accepts `/..//evil.example` and `/.//evil.example`. Probe P2: the callback answered `303 Location: /..//evil.example`, and the browser lands on `https://<lf-origin>//evil.example`.
- **Impact:** none today. The URL is same-origin and nginx merges the slashes. The web app's step-up `here` path is re-checked by the same regex, which refuses `//…`. `pushState('//evil')` would throw rather than navigate. The risk is brittleness: any future code that copies `location.pathname` into a Location header or `window.location` would become an open redirect. Django's helper has the same gap, so A2-S2 parity holds. The OWASP cheat sheet (A2-S1) prefers server-side mapping.
- **Fix (follow-up):** also refuse `//` anywhere in the path part and the segments `.` and `..` (`(^|/)\.{1,2}(/|\?|$)`), in both the API and the web copy, with tests.

### I-1 (Info) — A failed callback leaves `lf_return_to` (and `lf_oidc`) set
`login.controller.ts:91` throws through `refuse` before the clears at `:92`/`:96` (probe P3: the 400 has no `Set-Cookie`). The cookie expires within 10 minutes, and the next login sets or clears it again. This is a stale landing path at worst.

### I-2 (Info, wider than T-0441) — TanStack Router passes raw values for keys a `validateSearch` drops
- **Evidence:** `@tanstack/router-core` 1.171.34 `src/router.ts:1615-1621`. Affected routes in `apps/web/src/router.tsx`: `week` (126), the bank ids (286-292), `status` (350), credit-note ids (432-434), `coded` (478), `mailbox` and `mailbox_error` (222-225). `period` (264) and `change` (536) accept any string anyway.
- **Impact today:** low (see Q4).
- **Fix:** make every validator return each known key explicitly, as `undefined` when invalid, so the validated output overrides the raw value. A small helper and one router test that covers all routes would do it. This needs a new card.
- **Separate, pre-existing issue:** `?mailbox_error=__proto__` passes the validator regex, and `CALLBACK_ERRORS[...]` (`settings/mailbox-logic.ts:92`) then returns `Object.prototype`. React throws when it renders that, so a crafted link crashes the Bills mailbox page. Use `Object.hasOwn` or a `Map`.

### I-3 (Info) — The invoice page can act in a company other than the shell's selected company
`InvoicePage.tsx:145-146`: the page's `companyId` follows the hint, and Approve (line 271) and the PDF link use it, while the shell still shows the selected company. A crafted link could make a multi-company user view or approve an invoice in company B while the header says A. The server applies permission, SoD and RLS, so this is not a privilege issue. Suggest naming the company on the page, or switching the selection, when the hint differs from the selected company.

### I-4 (Info) — A malformed `LF_PUBLIC_URL` stops the whole worker even without KMS
`salesforce-writeback.ts:60` runs `originOf` before the KMS check at `:61`. A path-prefixed URL, which the API's `webUrl` accepts (`apps/api/src/config.ts:51-66`), therefore stops outbox, render, email and Stripe work on deployments that cannot run write-back. Failing closed is safe. Neither ADR item 4 nor the RQ says it applies without KMS. Optional: validate only when KMS is present, or document it.

### I-5 (Info) — ADR-0143 amendment 2 and RQ wording
- Item 1, "identical for every id": the status and shape are identical, but the Location embeds the caller's own id. Suggested wording: "the same answer whether or not the invoice exists".
- Item 2 omits `Secure` (RQ finding 3 has it). It should also note that the cookie is not cleared on a failed callback, and add the L-1 residual.
- Item 4 should say that a non-origin value stops the worker regardless of KMS.
- RQ A2-S5 says the 0019 CHECK has "no `//`", but the CHECK is `return_to !~ '^//'` (leading only).

### I-6 (Info) — `<a download>` sends `Sec-Fetch-Dest: empty`
The e2e test comments on this at `tests/e2e/web/invoice-pdf.spec.ts:221-225`. If the session expires on the landing page, clicking "Download PDF" saves the 401 JSON as the file instead of redirecting. This is a UX issue, not a security one.

### I-7 (Info) — Cosmetic churn
`apps/worker/package.json` description: `§` became `\u00a7`. Moving `@ledgerforce/connector-salesforce` to `dependencies` is a workspace package, not a new third-party dependency, so it needs no ADR (DL-1609 records it).

## Standard checks
| Check | Verdict | Evidence |
|---|---|---|
| 1 Tenant isolation | pass (n/a) | No new tables. The redirect happens before the tenant transaction. Normal requests still go through the interceptor, RLS and RBAC. |
| 2 Roles | pass | Tests run as `lf_app` (`fx.f.tdb.url('lf_app')`). No migrations. |
| 3 Money-movement controls | pass (n/a) | Approve on the invoice page is unchanged and server-enforced (I-3). |
| 4 Secrets | pass | The diff, fixtures and logs have no secrets. The OIDC test secret is generated at runtime. Link and log strings carry no tokens. |
| 5 Input and transport | pass with notes | Open redirect: L-1 and L-2. Cache-Control is `no-store` on the 303. CSP, CORP and XFO are unchanged on the 401. |
| 6 Ledger | pass (n/a) | No ledger writes. |
| 7 Dependencies | pass | `pnpm audit --prod`: "No known vulnerabilities found". No new third-party runtime dependency. |
| 8 Logs | pass | Worker warnings are fixed strings and echo no config value. |

## What I ran
1. `git fetch origin feat/T-0441-salesforce-pdf-link-live` (head `16bc0172` confirmed), then `git diff 48e33702 16bc0172` (code, ADR, RQ, DL-1607..1610, tests).
2. `git worktree add /tmp/claude-0/s/154804194945/scratchpad/rr441 16bc0172`, then `pnpm install --offline --frozen-lockfile` (ok).
3. `npx vitest run --project api-db apps/api/src/ar/invoice-pdf-sign-in.db.test.ts`, using the local initdb PostgreSQL harness with no docker: **6/6 passed**.
4. `npx vitest run apps/worker/src/salesforce-writeback.test.ts apps/web/src/return-to.test.tsx`: **9/9 passed**.
5. Scratch probe `zz-secprobe.db.test.ts` (deleted afterwards; real PostgreSQL and a real `oidc-provider`): **3/3 ran**.
   - P1: filter edge cases (case, arrays, CRLF, extra `return_to`, iframe dest, empty `Authorization`, HEAD, POST) and a header and body comparison of the filtered and unfiltered 401.
   - P2: dot-segment, encoded and self-referential `return_to` through the full IdP round trip.
   - P3: planted-cookie ordering, and a failed callback.
6. Scratch probe `zz-probe.test.ts` (deleted afterwards): 22 `LF_PUBLIC_URL` values through `salesforceWriteBackFromEnv`, with and without KMS.
7. Node fuzz of the `RETURN_TO` regex plus WHATWG URL resolution: `/tmp/claude-0/s/154804194945/scratchpad/fuzz/rt.mjs`.
8. Source review of `@tanstack/router-core` 1.171.34 `src/router.ts` (search merge and the `search.strict` scope).
9. `pnpm audit --prod`: no known vulnerabilities.
10. `git worktree remove --force …/rr441` and `git worktree prune`. The main checkout's `git status` is clean.

Not run: Playwright e2e (I relied on the builder's `green-4-playwright.txt`, 7/7) and the full `verify.sh`.
