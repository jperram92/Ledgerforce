# Security review T-0499: migration tax_basis_change_guard

- Reviewer: claude (security-reviewer, independent of the builder)
- Reviewed: origin/feat/T-0499-basis-change-refusal at f729df91: 0121_tax_basis_change_guard.sql,
  tax-basis-census-upgrade.db.test.ts, DL-1837
- **Verdict: PASS** (3 Low, 3 Info; nothing Medium or higher)

## Findings

### L1 (Low): the policy `tenant_census` stays for ever, but only this one check needs it
Where: 0121, `CREATE POLICY tenant_census ON app.tenant ... USING (true)`.
0014, 0064 and 0079 left policies because functions that still run need them. This one is read once. It
leaves lf_migrator (also the scheduler's login) with every tenant row, including suspended and closed ones, and
any future SECURITY DEFINER function that reads app.tenant without its own filter would see all tenants.
Impact today: none found. lf_migrator owns the table and could add such a policy itself.
Fix, tested (probe C): after the check, in the same migration, add
`ALTER POLICY tenant_census ON app.tenant USING (false);`. It is not a DROP, so the runner accepts it. The census still
found the suspended tenant, the migration applied, and afterwards lf_migrator saw only what it saw before.

### L2 (Low): the census can miss a change that is in flight, and the upgrade then succeeds with two bases
Where: 0121, the `DO` block runs before anything locks app.tax_settings.
Reproduced (probe B): an open lf_app transaction had updated one of a company's two rows from accrual to cash. The
census did not see it, `CREATE CONSTRAINT TRIGGER` waited for that commit, and the migration applied with one company
on two bases. An in-flight INSERT is caught, but only because `CREATE POLICY` locks app.tenant and the insert's
foreign-key check holds that table; an UPDATE has no such check.
Low: it needs the old API still serving during the upgrade and a save in that moment. Preparing and
recording a BAS then refuse. I used direct SQL, not the old version's HTTP route.
Fix, tested: `LOCK TABLE app.tax_settings IN SHARE ROW EXCLUSIVE MODE;` as the first statement. The same probe was then refused.

### L3 (Low): the deferred settings check is skipped if app.tenant_id changes before commit
Where: 0121, `app.tax_settings_basis_guard`, first IF (`RETURN NULL`).
It runs at commit and compares the row's tenant with the setting at that moment. Reproduced (probe D) as lf_app:
write a cash row for tenant A, `SET LOCAL app.tenant_id` to B, commit: two bases stored. Without the switch it is refused.
Direct SQL only: `withTenant` sets the tenant once. This is not the accepted limit of DL-1823, which is about two writers
at the same moment. RLS already checked the tenant at the write, so a mismatch at commit is never normal for lf_app.
Suggested fix (not tried): raise instead of returning when a tenant was set and differs, or record it as a limit in the header.

### Info
- I1: a BAS for a period before the first settings row stores `gst_basis` NULL (probe E, direct SQL). The column comment says
  NULL means "recorded before this migration". Refuse it, or correct the comment.
- I2: `app.tax_basis_changed_on` keeps EXECUTE for PUBLIC. It runs as the caller under RLS, so nothing leaks; other callable
  functions here revoke PUBLIC and grant lf_app.
- I3: the refusal lists every company id with no upper limit. A very long list goes into the setup log.

## Answers
1. **Policy.** More than needed after the migration (L1); a check without a lasting policy does work. lf_app cannot use it:
   no tenant set gives 0 rows, tenant A gives only A, and `SET ROLE lf_migrator` is 42501. The worker connects as
   lf_app; the scheduler as lf_migrator. Of 18 SECURITY DEFINER functions in schema app, three name app.tenant:
   `tenant_id_for_slug` and `bill_inbox_route` (lf_app may call them) and `active_tenant_ids` (it may not). Each filters
   on status = 'active' itself, so none returns more. None uses dynamic SQL, and no view in schema app reads the table. The form
   matches 0014 and 0064, but the reason for keeping it does not. The cross-tenant suite passes.
2. **app.tenant_id.** Restored after success and after a failure: a session value set beforehand was the same afterwards in both
   cases. The setting is local to the migration's own transaction, and the block puts it back before the rest of the file runs.
3. **Refusal.** Nothing left: no policy, column, function or version row. The message has a count and company ids, no
   names and no figures. The ids can belong to several tenants; it goes to the operator who runs setup.
4. **Triggers and column.** search_path is pinned on all three functions; none is SECURITY DEFINER; lf_app gets no new
   grant. A caller's `gst_basis = 'cash'` was stored as the company's `accrual`; an UPDATE by lf_app is 42501. Fence: saving tax
   settings and recording a BAS both take the company's recording fence EXCLUSIVE, so they run one after the other. A direct
   write takes no fence, as the header says; see also L3.

## What I ran (detached worktree, local PostgreSQL)
- `vitest --project db`: tax-basis-census-upgrade, rls, search-path, tax-settings-basis-change: 1186 passed.
- Probes A to E. Copies: /tmp/claude-0/s/154804194945/scratchpad/secrev-t0499/probe1.test.ts.txt and probe2.test.ts.txt; output: probe.txt, probe2.txt.
  My first probe B used an INSERT and showed no gap; the second used an UPDATE and did.

## Not checked
The accounting rules, the TypeScript module beyond its fence calls, the API and web changes, the old version's HTTP route during an
upgrade, a large number of tenants, `pnpm audit`, full verify.sh.
