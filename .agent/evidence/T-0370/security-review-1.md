# Security review (short): T-0370 and T-0415 test hygiene

- Reviewer: claude, acting as security-reviewer. I am an independent sub-agent and did not build this work.
- Range: `3aabbf67..72955c5f` on `feat/T-0415-T-0370-test-hygiene`
- Date: 2026-12-15
- **Verdict: PASS.**
  - The security gate's assertions, scanner calls and exit-status logic are unchanged.
  - The cleanup removes only the folders the test files created, and it does not follow symlinks.
  - Production always uses the system clock for the Mailgun window.
  - There is one Info item: the best-effort cleanup should never be able to fail the gate.

## Commands run

The tests ran in a scratch worktree at `/tmp/claude-0/s/154804194945/scratchpad/rr370` (`72955c5f`), set up with `pnpm install --offline`. I removed it afterwards. I did not use docker.

| Command | Result |
|---|---|
| `git diff --stat 3aabbf67 72955c5f -- .github scripts '**/scan.mjs' '**/package.json' pnpm-lock.yaml` | Empty. No workflow, scan runner or dependency edits. |
| `npx vitest run packages/testing/src/temp-guard/temp-leak-count.test.ts` | 4/4 passed. This includes the two new cases with `DOCKER_HOST` pointing at a missing socket. |
| `npx vitest run --project api-db apps/api/src/ap/bills-inbound-webhook.db.test.ts` (local initdb) | 22/22 passed |
| A Node `rmSync` probe on a temp folder holding a directory symlink and a file symlink, both pointing outside it | The links were removed; the target outside was untouched. |
| `git grep -i clock` in `apps/api/src/config.ts` and `apps/api/src/main.ts` | No clock is set from env or config |

## Answers

**Q1. Is the gate's behaviour unchanged? Yes.**
- In `tests/security/{scanners,dast}.contract.test.mjs`, the only change is that the folder factories (`fixture()`/`out()`) also push the new folder onto `made`, plus one top-level `after()` hook that runs `rmSync` on each.
- No assertion, scanner invocation, argument or expected exit code changed.
- `.github/workflows/security.yml` and `scripts/security/scan.mjs` are untouched.
- The hook runs after every test in the file has finished, so no test can lose its output folder before reading it.
- The `DOCKER_HOST` override exists only in the vitest temp-guard test (`packages/testing/src/temp-guard/temp-leak-count.test.ts`). It sits in that test's `spawnSync` env and does not reach CI's `node --test` steps. That case accepts any exit code and checks only for leftover folders. It does not weaken or replace the real gate.

**Q2. Can the cleanup remove anything outside its own folders? No.**
- Every path comes from `mkdtempSync(join(tmpdir(), 'lf-…-'))` in the same file. Nothing user-supplied or relative goes into `made`.
- Node's recursive `rmSync` uses `lstat` and unlinks symlinks rather than following them (confirmed by probe). A link planted inside the folder by a scanner, a fixture or another local user is removed as a link only.
- The DAST folder is `chmod 0777`, an existing change in `scan.mjs`. Another local user could add entries inside it, but on a shared host they could not swap the folder itself for a link: `/tmp` is sticky and the folder belongs to the runner.

**Q3. Can production get a non-system clock for the Mailgun window? No.**
- `createApi` uses `opts.sessions?.clock ?? opts.clock ?? systemClock` (`apps/api/src/app.ts:386`).
- The only production caller is `apps/api/src/main.ts:35`. It passes `apiOptionsFromEnv(process.env)` spread with fixed runtime objects, and `config.ts` never sets `clock` or `sessions.clock`.
- An environment variable cannot carry a function, so no deployment setting can widen the ±300 s window.
- The controller (`apps/api/src/ap/mailgun-inbound.controller.ts:75-76`) passes `nowSeconds` from that clock. In production this is the same `Date.now()` as before, so behaviour is unchanged.
- Note: `sessions.clock` takes precedence over `opts.clock`. A test that injects one clock therefore moves the Mailgun window as well. That only affects tests.

## Findings

No Critical, High, Medium or Low findings.

### Info

- **I-1: cleanup errors could turn a passing gate red.** If `rmSync` throws inside `after()` (for example, EACCES on a subfolder created by the ZAP container's own user), `node --test` reports a hook failure and exits non-zero. That would change the step's exit status even though every gate assertion passed.
  - This fails closed: it can never turn a failing gate green.
  - In practice ZAP writes only top-level files into the 0777 work folder, and those files can be deleted. I could not demonstrate the failure because this session runs as root.
  - Suggestion: wrap each `rmSync` in try/catch and log a warning, so best-effort cleanup can never affect the gate.

## Checklist (security-reviewer role)

| # | Check | Verdict | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | No data-path change |
| 2 | Roles | pass | Unchanged |
| 3 | Money movement | n/a | |
| 4 | Secrets | pass | None in the diff |
| 5 | Input/transport | pass | The Mailgun window uses the system clock in production (Q3) |
| 6 | Ledger | pass | No ledger writes |
| 7 | Dependencies | pass | None added |
| 8 | Logs | pass | No new log lines |
| — | CI security gates | pass | Workflow and `scan.mjs` untouched; assertions unchanged (Q1) |
