# Independent security review: T-0516 (first company in the app), ADR-0150 (Proposed)

- Reviewer: claude, in the security-reviewer role. I am not the builder.
- Branch: `origin/feat/T-0516-first-company`, head `8a5d22cf`. Merge base with `origin/claude/loving-lovelace-nozqpk`: `fffc55f1`.
- Date: 2026-12-27
- Mode: read-only on the main checkout. I ran probes in a throwaway worktree, which I removed afterwards together with its `node_modules`. No commits.

## Verdict: PASS

There are no Critical, High or Medium findings. There is 1 Low finding and 5 Info findings. ADR-0150 can be accepted once the two wording fixes in Q7 are made, and ideally once L-1 is fixed or written down as a residual.

## Answers

### 1. `POST /companies`
- **Owner only.** The route requires `settings.company.create` (`companies.controller.ts:95`). Only the Owner template holds it, because Owner has `ALL_PERMISSIONS` and no other template lists it (`catalogue.ts:32`, `:172-178`). There are no custom roles. The builder's test confirms 403 for a finance_admin and for an auditor.
- **Step-up within 300 s.** `@RequireStepUp(300)` is at `:96`, and the permission is in `STEP_UP_PERMISSIONS` (`catalogue.ts:361`). A session older than one hour gets 401 `step_up_required`.
- **Never a token scope.** `settings.company.create` is in `TOKEN_FORBIDDEN_SCOPES` (through the step-up list). In the database, `app.token_scope_allowed('settings.company.create')` is **false** and `app.permission_known(...)` is **true** (probe P1). The `user-lifecycle.db.test.ts` parity test, which compares every TS permission with the DB function, passes (14/14).
- **CSRF.** The global `csrfGuard` covers this route like every other write. Probe P1 got 403 `csrf_rejected` for `Sec-Fetch-Site: cross-site`, for `same-site`, for no Fetch Metadata and no Origin, and for a foreign Origin.
- **Input limits.**
  - Legal name and trading name: at most 200 characters after trimming.
  - ABN: ASCII `\d{11}` plus the ABR checksum. Full-width digits get 422.
  - Fiscal year start month: must be a JSON number. The string `"7"` gets 422.
  - Basis and frequency come from allow-lists.
  - The first BAS period must be one of the server's offered choices.
  - The idempotency key must be 1 to 200 characters. A 201-character key gets 400.
  - Control, bidi and HTML characters in the names are accepted (I-1).
- **Idempotency.**
  - The same key with the same answers gives 200 `replayed:true` and the same body.
  - The same key with other answers gives 422 `IDEMPOTENCY_KEY_REUSED`.
  - **A replay by another user:** a second Owner in the same tenant with the same key and answers gets 200 replayed. `created_by` is not compared (I-2).
  - **A key from another tenant:** keys are unique per `(tenant_id, idempotency_key)` and the table is under RLS. The same key in tenant B creates B's own company (201). There is no cross-tenant replay or leak.
  - The replay check runs before the limit check under the lock, so a replay after success stays 200.
- **Audit without secrets.** There is one audit row per creation (none on a replay). Its `after` field holds the view: ids, names, ABN, fiscal year, basis, frequency, first period and wizard steps. That contains no secrets; an ABN is a public identifier. Its action is `POST /companies` with entity_type `company`, while ADR item 6 says `company.created` (see Q7).

### 2. Limit of one company per tenant
- **Two requests at once.**
  - Over the route: one 201 and one 409, as in the builder's test, which I ran.
  - Directly as lf_app, with two READ COMMITTED transactions and no route lock: the second insert waits on the trigger's advisory lock. After the first commits, it fails with `23514 COMPANY_LIMIT` (probe P2).
- **The trigger without the lock: L-1.** The trigger counts with a fresh snapshot only under READ COMMITTED. As lf_app, I opened a REPEATABLE READ transaction and took its snapshot, then inserted and committed a company from another connection. The first transaction's insert then **committed, leaving 2 active companies**. SERIALIZABLE gave the same result, because SSI sees no dangerous structure here.
  - The app always uses the server default (READ COMMITTED). So this needs either direct SQL as lf_app or an operator setting `default_transaction_isolation`.
  - In that misconfiguration the route's own count after the lock (`first-company.ts:297`) is also stale. Two racing requests would then both succeed: the check fails open.
- **A direct write as lf_app.** lf_app is refused all of the following:
  - INSERT into `tenant_company_limit` (42501);
  - setting `session_replication_role` (42501);
  - `ALTER TABLE … DISABLE TRIGGER` (must be owner);
  - `CREATE OR REPLACE` of the trigger function (no CREATE on schema `app`);
  - UPDATE or DELETE on `company_creation`;
  - DELETE on `company`.

  lf_app can still archive a company and then add another one. That is by design: only active companies count, and re-activating one over the limit is refused (builder's test).
- **Who can raise the limit.** Only the migrator or admin, through `app.tenant_company_limit`. lf_app has SELECT only; RLS is ENABLE + FORCE.
- **Older tenants with several companies at the upgrade: I-3.** The migration adds no limit rows for them. Probe P3:
  - Existing companies keep working.
  - Name and legal-name updates still succeed.
  - A third company is refused (correct).
  - Any UPDATE that names `status`, even `SET status = status`, now fails with COMPANY_LIMIT. No current code writes `status = 'active'`, so nothing breaks today.

### 3. `createFirstCompany`
- **One transaction.** The function runs in the request's `TenantTx` transaction, with no commit point. None of the module functions it calls opens a transaction or calls `commitAndContinue`.
- **Fault injection (probe P4).** I added a BEFORE INSERT trigger that raises, one at a time, on each of these tables: `fiscal_year`, `account`, `tax_code`, `tax_settings`, `party_posting_profile`, `product_posting_profile`, `number_series`, `setup_wizard_step`, `company_creation` and `audit.audit_log`. Each time the route answered 500, and **no row was left** in `company` or in any of those tables for the tenant.
- **Runs as lf_app under RLS.** The API connects as `lf_app`, every step goes through module functions, and no ledger table is written.
- **The redefined functions.** I compared both lists in 0122 mechanically with the previous definitions (0119). Each adds exactly `settings.company.create` and loses nothing. The TS/DB parity test passes.

### 4. Self-hosted setup run again (`apps/worker/src/setup/setup.ts`)
- **Role.** It runs as lf_app: `assertRole(o.appUrl, 'lf_app')`, then `withTenant`. The migrator is used only for migrations and the queue.
- **Tenants.** It covers only the configured tenant (`o.tenant.slug`), not every tenant. That is correct for a self-hosted install. A hosted multi-tenant install would need another path (I-4).
- **Safe while the app runs.** Yes. The function inserts the missing series in one transaction per tenant with `ON CONFLICT (tenant_id, company_id, code) DO NOTHING` and never changes existing series. A company still being created is not yet visible to it, and it gets every series in its own transaction. Nothing takes locks that postings wait on. The builder's `setup.db.test.ts` passes.

### 5. Pages before a company exists
`GET /companies` returns `[]` to every member. `GET /companies/setup-options` (any member) reveals:
- today's date;
- whether a company exists;
- whether this user may create one;
- the AUD/template constants;
- the fiscal-year and BAS-period arithmetic.

None of that is sensitive. The gate (`CompanyGate`) is a client-side display choice: every API route still enforces its own permission, RBAC and RLS, so nothing new becomes reachable. A non-owner sees "Your owner has not set up the company yet" and nothing else. Another tenant sees `has_company:false` and never this tenant's company (builder's test).

### 6. Tests that raise the limit, and the faked `GET /companies`
- `allowCompanies` inserts a limit row as the admin role (`packages/db/src/testing/company-limit.ts`). The changed tests only move the tenant insert earlier and raise the limit. No assertion is removed or weakened, and their purpose (cross-company isolation, SoD fence, commit points, rebinding, Salesforce stores) is unaffected.
- The cross-tenant suite skips the generic seed for `tenant_company_limit` but inserts a row for tenants A and B itself. The table is therefore still seeded on both sides for the cross-tenant checks. `company_creation` gets a valid `request_hash` override.
- The e2e shell and security-notices specs fake `GET /companies` with one company. They test the shell and notices, not the gate. The gate is covered by `first-company.test.tsx`, `first-company-browser.db.test.ts` (real API) and the SS-PLAT-577 end-to-end run.

### 7. Can ADR-0150 be accepted?
Yes, as far as security goes. The decisions match the code and the probes. Before accepting, make these wording fixes:
- (a) Item 6 says `company.created`, but the audit action is `POST /companies` with entity_type `company`.
- (b) Item 5 says the database holds the limit. It should state the READ COMMITTED assumption, or L-1 should be fixed.

The accounting review the ADR also asks for is outside this review.

## Findings ranked by severity

### L-1 (Low) — The limit backstop and the route check fail open outside READ COMMITTED
- **Where.**
  - `packages/db/migrations/0122_platform_company_limit.sql`, `app.company_limit_check` (lock, then `SELECT count(*)`).
  - `packages/modules/setup/src/first-company.ts:280-305` (lock, then count).
- **Evidence.** Probe P2. Under REPEATABLE READ or SERIALIZABLE as lf_app, the snapshot is taken before the other transaction commits. The trigger then counts 1, and two active companies commit.
- **Impact.** Breaking the one-company business limit needs direct SQL as lf_app, or an operator-level `default_transaction_isolation` change, which would also break the route's own race protection. There is no cross-tenant effect.
- **Fix.** In the trigger, and before the count in `createFirstCompany`, refuse unless `current_setting('transaction_isolation') = 'read committed'`, so the check fails closed. Alternatively, count through a per-tenant counter row updated under a row lock, where RR/SSI raise a serialization failure. Add a test for each isolation level.

### I-1 (Info) — Control, bidi and HTML characters accepted in the legal and trading names
`first-company.ts` `normalise()` checks only length. Probe P1 created a legal name with U+202E, BEL and a newline, and a trading name `<img src=x onerror=alert(1)>`; both were stored and audited as given. React escapes them, so there is no XSS in the web app. They do reach PDFs, Salesforce and BAS text, though, which allows bidi spoofing of the company name. The same rule probably already exists for the company-settings PUT. Suggest refusing C0/C1 and bidi or format characters in names, at both entry points.

### I-2 (Info) — A replay is not bound to the user who made the request
`first-company.ts:288-295` compares only the key and the answer hash. Another Owner of the same tenant who presents the same key and answers gets 200 `replayed` (probe P1). That Owner could create or see the company anyway, so nothing leaks. If the replay record is meant to pin "who", compare `created_by` as well.

### I-3 (Info) — Upgrade: tenants that already hold more than one active company
There is no backfill of `tenant_company_limit`, so any later UPDATE that names `status` on such a tenant fails (probe P3). Suggest an additive backfill in the migration: `INSERT … SELECT tenant_id, count(*) … WHERE status='active' GROUP BY tenant_id HAVING count(*) > 1`, as the migrator. Also note in the ADR that the trigger fires on `UPDATE OF status` even when the value does not change.

### I-4 (Info) — The setup series backfill covers only the configured tenant
`setup.ts` `ensureSeriesOfEveryCompany` runs for `o.tenant.slug` only. That is correct for self-hosted installs. A future hosted deployment needs an equivalent upgrade step that runs over every tenant (as lf_app, one `withTenant` per tenant). Separately, a derived entry prefix that equals an existing custom prefix of an older company would only show up as a posting-time unique violation, which is an availability issue.

### I-5 (Info) — ADR wording
See Q7 (a) and (b).

## Standard checks
| Check | Verdict | Evidence |
|---|---|---|
| 1 Tenant isolation | pass | `tenant_company_limit` and `company_creation` have `tenant_id`, RLS ENABLE + FORCE and a `tenant_isolation` policy, and are in the cross-tenant suite. Another tenant sees nothing (builder's test and probe P1). |
| 2 Roles | pass | The API and setup run as lf_app. lf_app is refused all owner and admin operations (probe P2). |
| 3 Money movement | pass (n/a) | No payment path. Creating a company is gated by Owner plus step-up. |
| 4 Secrets | pass | No secrets in the diff, audit or fixtures. |
| 5 Input and transport | pass | CSRF 403 in four variants, Idempotency-Key required, limits enforced. I-1 noted. |
| 6 Ledger | pass | No ledger table written. Series inserts only, through ledger functions. |
| 7 Dependencies | pass | Only a workspace dependency is added (`@ledgerforce/ap` in setup). No third-party change. `pnpm audit` was not run (no external dependency changed). |
| 8 Logs | pass | The setup log line has counts only. |

## What I ran
1. `git fetch` of both branches; `git merge-base` gave `fffc55f1`; I read `git diff fffc55f1 8a5d22cf` (code, migration, ADR, tests).
2. `git worktree add …/rr516 8a5d22cf`, then `pnpm install --offline --frozen-lockfile` (ok).
3. `npx vitest run --project api-db --project db` on `apps/api/src/companies`, `company-limit.db.test.ts`, `first-company.db.test.ts`, `first-company.e2e.db.test.ts`, `entry-series.db.test.ts` and `setup.db.test.ts`, using the local initdb harness with no docker: **8 files, 35/35 passed**.
4. `user-lifecycle.db.test.ts` (TS/DB permission parity): 14/14. `rbac.matrix.test.ts`: 80/80.
5. A scratch probe, `zz-probe516.db.test.ts`, which I deleted afterwards (output in `/tmp/claude-0/s/154804194945/scratchpad/probe516.json`), 4/4:
   - P1: names with control, bidi and HTML characters; a replay by a second Owner; the same key in another tenant; four CSRF variants; the token-scope DB functions; input edge cases.
   - P2: concurrent READ COMMITTED inserts directly as lf_app; REPEATABLE READ and SERIALIZABLE bypass; the lf_app privilege probes; the company CHECK constraints.
   - P3: an older tenant with two active companies and no limit row.
   - P4: fault injection on 10 tables.
6. A mechanical diff of the `permission_known` and `token_scope_allowed` lists between 0119 and 0122.
7. `git worktree remove --force …/rr516` and `git worktree prune`. The main checkout's `git status` is clean.

Not run: the Playwright web e2e specs and `verify.sh`.
