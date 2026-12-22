# Independent security review: T-0462 (return-path hardening; closes T-0441 review L-1, L-2, I-1..I-5)

- Reviewer: claude (security-reviewer role). I reviewed T-0441 and did not build T-0462.
- Branch: `feat/T-0462-return-path-hardening`, head `e9c05b3f`, base `42fab6db`
- Date: 2026-12-22
- Mode: read-only on the main checkout. Tests ran in a throwaway worktree, which has since been removed with its `node_modules`. Nothing was committed.

## Verdict: PASS

Every T-0441 finding that T-0462 claims to close is closed, and the probes and fuzzing confirm it. I found no new Critical, High, Medium or Low issue. There are three Info items. One of them (N-1) asks for a wording fix in the ADR note, because the note overstates how completely L-1 is closed. The remaining risk is already carded as T-0468.

## Answers

### Q1 — L-1: the binding `base64url(SHA-256(state)) + path`
- **The planted-cookie probe now fails** (real PostgreSQL as `lf_app`, real `oidc-provider`):
  - A planted unbound `lf_return_to` placed ahead of the victim's own cookie is ignored. The victim lands on their own invoice page (probe a).
  - A planted value bound to the attacker's own login is ignored too (probe b2).
  - The builder's SS-PLAT-452 tests cover both orders, a login without a return path, and two different paths bound to the same login (which falls back to `/`).
- **Is the state exposed before the callback?**
  - To a sibling subdomain: no. The state lives in the HttpOnly `lf_oidc` cookie (Path=/auth) and in the authorize URL. The authorize URL is the 302 Location sent to the IdP, and a sibling origin cannot read it.
  - To the IdP and to the callback URL: yes, by the nature of OAuth. That was true before T-0462 and is not new.
  - The cookie holds SHA-256(state), and the state is 32 random bytes from `client.randomState()` (`oidc.service.ts:156`), so the hash cannot be reversed. `boundReturnPath` uses the state from the callback URL, and `complete()` has already required it to equal the `lf_oidc` state (`oidc.service.ts:206-208`).
- **Can an attacker start a login, learn its state, and make the victim's browser use it?** Only by also planting `lf_oidc`. Probe b shows this:
  1. The attacker starts their own login and plants their `lf_oidc` and their bound `lf_return_to` ahead of the victim's cookies.
  2. The attacker sends the victim to the attacker's own callback URL.
  3. Result: 303 to the attacker's chosen path, **and the victim is now signed in to the attacker's IdP account.**

  This is login CSRF through cookie tossing on `lf_oidc`. It needs the same sibling-subdomain capability, and it already existed before T-0441 and T-0462. Choosing the landing page adds little on top of it. The binding therefore removes the standalone L-1 attack (steering the victim's *own* login). The rest is only as strong as `lf_oidc`'s integrity, which T-0468 (`__Host-` names) addresses. See N-1.

### Q2 — L-2: `RETURN_TO`, API and web copies
- Both copies have the same regex source (`apps/api/src/auth/return-to.ts:14-15`, `apps/web/src/return-to.ts:8-9`). Step-up picks it up through the re-export in `auth.controller.ts`.
- **Differential fuzz:** 41 named cases plus 300,000 random strings over `/ . %2e %2E %2f %2F %5c \ ? a % 2 e : @ # space tab`.
  - API and web gave **0 different decisions**.
  - Every accepted value was resolved with WHATWG `new URL(v, 'https://lf.example.com/')`. **None** left the origin, and none produced a pathname containing `//`.
- **Now rejected:** `/..//evil`, `/.//evil`, `/a/..//evil`, `/%2e%2e//evil`, `/%2E%2E/%2F/evil`, `/.%2e/x`, `/%2e./x`, `/..`, `/.`, `/a/..`, `/a/..?x`, `/a/./b`, and `//` in the query (`/a?b=//c`).
- **Still accepted, and harmless:**
  - `/%2F%2Fevil`, `/..%2F%2Fevil` and `/%2e%2e%2f%2fevil`. Browsers do not decode `%2F` in a path, so each stays a single segment.
  - `/.../x`, `/..a/x` and `/%2e%2E%2e`. These are not dot segments.
- Rejecting `//` anywhere also refuses legitimate query strings that contain a URL. That is a functional trade-off, not a security issue.

### Q3 — I-1: clearing before `complete()` (`login.controller.ts:94-95`)
- **Confirmed:** a failed callback now sends `lf_oidc=` and `lf_return_to=` with Path=/auth and Expires=1970. This covers a wrong state, no parameters (SS-PLAT-452), and an IdP `error=access_denied` with the matching state (probe d).
- **Drive-by disruption is real.** In probe c, a cross-site navigation to `/auth/callback` cleared both cookies. The victim's real IdP return then got `400 invalid_request`.
- **It is acceptable.** The same disruption already exists without T-0462: in probe c2, a cross-site navigation to `/t/<slug>/auth/login` overwrites `lf_oidc` and breaks the login in progress the same way. The effect is a retry, with no confidentiality or integrity impact. `lf_return_to` is now bound to its login anyway, so a leftover cookie would be harmless.
- **Clearing only on a state match is possible but optional.** The callback would clear only when `parseOidcCookie(readCookie(lf_oidc))?.state === callbackUrl.searchParams.get('state')`. That stops the drive-by clear, still clears on the matched IdP-error case, and still closes I-1 for the real failure modes. It does not remove the login-route overwrite vector, so the gain is marginal. See N-2.

### Q4 — I-2: `everyKey`
- `apps/web/src/search.ts` returns every declared key and uses `Object.hasOwn`, so a missing key comes back as `undefined` and overrides the raw value in TanStack's `{...raw, ...validated}` merge.
- All 22 routes in `router.tsx` that have a validator use it. The four bank routes use the `bankSearch` constant, which is an `everyKey` wrapper (`router.tsx:286`).
- `router-search.test.ts` collects every route with a `validateSearch` from `router.routesById`. For each one it asserts:
  - the validator was built with `everyKey` (through the `searchKeysOf` WeakMap);
  - its keys exactly match the test table;
  - through the real router, each invalid value reaches the leaf match as an own key set to `undefined`.

  A new route that bypasses `everyKey` would therefore fail the test. **No route bypasses it.**
- `/accounting/close` `period` now refuses only an empty string. It still accepts any other string, which was intended before and is used only through `encodeURIComponent`.
- **The `__proto__` crash is fixed.** `own()` with `Object.hasOwn` is used in `callbackNotice`, `testResultText` and `statusText` (`settings/mailbox-logic.ts`). `__proto__`, `constructor`, `toString` and `hasOwnProperty` now return the generic string, and this is tested.

### Q5 — I-3 and I-4
- **I-3:** the company note (`apps/web/src/sales/InvoicePage.tsx:149, 200-203`) renders `named.name` and `company.company?.name` as JSX text, so React escapes them. The `role` and `aria-label` values are constants. It appears only when the hint is one of the user's own companies and is not the selected one. The SS-PLAT-455 e2e test and screenshots cover it.
- **I-4:** without KMS, a malformed `LF_PUBLIC_URL` now produces the fixed warning "LF_PUBLIC_URL is not an http(s) origin without a path: ignored, because nothing is written back" (`apps/worker/src/salesforce-writeback.ts:73-77`). The value is **not** echoed. With KMS, `originOf` still throws `NOT_AN_ORIGIN`, a fixed string, and the worker exits.

### Q6 — the changed SS-PLAT-429 assertion
- **Before:** `decodeURIComponent(back) === returnTo`.
- **After:** `=== boundTo(oidc, returnTo)` (`invoice-pdf-sign-in.db.test.ts:301`). The helper `boundTo` independently computes SHA-256 over the state parsed from the issued `lf_oidc` cookie. It does not call production code.
- **It is stricter, as claimed.** It is still an exact equality, but now it also pins the 43-character binding to *this* login's state, so a wrong or missing binding fails. The callback assertion `location === returnTo` is unchanged, and the cookie-attribute assertion is unchanged.

## Findings

### N-1 (Info) — The ADR note overstates how far L-1 is closed
The note to amendment 2, item 2 (`Docs/adr/0143-…md`), says the binding "closes the review's L-1 residual". It closes it for the victim's own login. An attacker who can plant cookies on a sibling subdomain can still plant `lf_oidc` as well, perform login CSRF into the attacker's account, and choose the landing page with a matching bound `lf_return_to` (probe b). This is pre-existing, and T-0468 cards the fix. Suggested wording: "…closes L-1 for the user's own login. A sibling domain that can also plant `lf_oidc` can still force a login into its own account (pre-existing, T-0468)." Make the matching change in RQ-0250 A3 and DL-1643 if they say the same thing.

### N-2 (Info) — Optional: clear the pre-auth cookies only when the callback state matches `lf_oidc`
`login.controller.ts:94-95`. This would stop a cross-site navigation to `/auth/callback` from cancelling a login in progress. It is not required, because `/t/<slug>/auth/login` gives the same disruption already (Q3).

### N-3 (Info) — `RETURN_TO` refuses `//` in the query too
`/a?b=//c` is refused. That is safe, but a return path whose query contains an absolute URL now falls back to `/`. No current caller builds one (the invoice page uses UUIDs only).

## Standard checks
| Check | Verdict | Evidence |
|---|---|---|
| 1 Tenant isolation | pass (n/a) | No schema change. |
| 2 Roles | pass | DB tests run as `lf_app`. No migrations. |
| 3 Money-movement controls | pass (n/a) | The invoice page Approve is unchanged. The company note (I-3) reduces the risk of approving in the wrong company. |
| 4 Secrets | pass | No secrets in the diff. The OIDC test secret is generated at runtime. The state is never logged. Only its hash is stored in a cookie. |
| 5 Input and transport | pass | L-1, L-2 and I-1 are closed as described. N-1 is the residual. |
| 6 Ledger | pass (n/a) | No ledger code touched. |
| 7 Dependencies | pass | No dependency changes (no package.json or lockfile in the diff). |
| 8 Logs | pass | The worker warning is a fixed string. |

## What I ran
1. `git fetch origin feat/T-0462-return-path-hardening` (head `e9c05b3f` confirmed) and `git diff 42fab6db e9c05b3f`. I read the code, the tests, the ADR note, and cards T-0468 and T-0469.
2. `git worktree add /tmp/claude-0/s/154804194945/scratchpad/rr462 e9c05b3f`, then `pnpm install --offline --frozen-lockfile` (ok).
3. `npx vitest run --project api-db apps/api/src/ar/invoice-pdf-sign-in.db.test.ts` on the local initdb harness, with no docker: **10/10 passed**.
4. `npx vitest run apps/api/src/auth/return-to.test.ts apps/web/src/router-search.test.ts apps/worker/src/salesforce-writeback.test.ts apps/web/src/return-to.test.tsx`: **70/70 passed**.
5. Scratch differential fuzz, run as a temporary test in the worktree and then deleted (source copy at `/tmp/claude-0/s/154804194945/scratchpad/fuzz/rt462.test.ts`; output at `/tmp/claude-0/s/154804194945/scratchpad/fuzz462.txt`): 0 differences between the copies and 0 accepted values that resolve off-origin or to a `//` path.
6. Scratch DB probe, run as a temporary test and then deleted (output at `/tmp/claude-0/s/154804194945/scratchpad/probe462.json`):
   - (a) planted unbound cookie first: ignored;
   - (b) planted `lf_oidc` plus a bound return: login CSRF with the chosen landing page (pre-existing; N-1);
   - (b2) a value bound to the attacker's login: ignored;
   - (c) drive-by `/auth/callback`: clears the cookies and breaks the login;
   - (c2) the same break through the login-route overwrite;
   - (d) IdP error with the matching state: clears the cookies.
7. `git worktree remove --force …/rr462` and `git worktree prune`. The main checkout's `git status` is clean.

Not run: Playwright e2e (SS-PLAT-455; I relied on the builder's evidence), `verify.sh`, and `pnpm audit` (no dependency change).
