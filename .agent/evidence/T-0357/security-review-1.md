# Security review, round 23 (claude, independent, read-only) — 2026-12-07

Branch `claude/loving-lovelace-nozqpk` @ 8023b8d. Scope: T-0357 (DL-1400), T-0331 (DL-1390..1393),
T-0354 (DL-1396), T-0355 (DL-1397), DL-1409 (T-0320 sentinel).

## Verdicts

| Card | Verdict |
|---|---|
| T-0357 tax-settings advisory lock | PASS |
| T-0331 pg-boss pin check / pin loop | PASS (1 LOW, 2 INFO) |
| T-0354 11-byte signature needle | PASS (1 LOW: comment overclaims coverage) |
| T-0355 inbound limits warning | PASS |
| DL-1409 PEM sentinel | PASS (gate untouched) |

Overall: PASS. No finding blocks merge.

## Ranked findings

1. LOW, T-0354: `packages/ledger/src/ops/restore-drill.db.test.ts:312` says the 11-byte needle
   "catches a 5-31 byte prefix leak". It catches only leaks of 11-31 bytes. A leak of 5-10 bytes,
   including the bare `PGDMP` marker, is not detected (`backup-format.test.ts` "ten" case shows this
   on purpose). DL-1396 and `backup-leak.ts` describe the trade-off correctly. Those bytes are archive
   format metadata, not tenant data, so the impact is low. Fix: change the comment to "11-31".
2. LOW, T-0331: `apps/worker/src/pgboss-pins.ts:65` opens a `pg.Client` with no
   `connectionTimeoutMillis`, no `statement_timeout`/`lock_timeout` and no keepAlive. If the DB host
   drops packets at start, the worker or scheduler waits for the kernel connect timeout (about 2 min).
   If the socket goes half-open during the query, it waits until retransmission gives up (about 15 min,
   see pool.ts:11). The process never blocks forever and never exits, but "cannot block start" only holds
   with a bound. Suggestion: `connectionTimeoutMillis: 5000`, `options: '-c statement_timeout=5000'`.
3. INFO, T-0331: `queue-admin.ts:99`: if `boss.stop()` in the inner `finally` throws, its error
   replaces the install error (JavaScript `finally` behaviour, same as before T-0331). The new
   best-effort pin (`:101-107`) never masks: a pin failure is only logged and the error caught on
   line 101 is rethrown. On the success path (`:109`) pin errors still propagate.
4. INFO, T-0331: no test covers names that need quoting (mixed case, spaces or quotes in a
   function or argument name). Safety rests on `%I` and on `pg_get_function_identity_arguments`,
   which applies `quote_identifier` to argument names and `format_type_be` to types. Only the
   pgboss owner or a superuser can create such functions, so this cannot be used for injection.
   A single routine not owned by lf_migrator makes the whole transaction fail, so nothing is pinned
   and the failure is loud (fail-closed; the start-up check reports it).
5. INFO, T-0357: the API has no `lock_timeout`/`statement_timeout`. A second PUT for the same company
   waits behind the first, but the holding transaction is short (a few reads and one insert, no
   external I/O), and only the same tenant (with settings.tax.manage) can hold the lock. Same as the
   repo's other per-company advisory locks.
6. INFO, T-0355: making `LF_INBOUND_MAX_IN_FLIGHT` lower than the default reserves less memory, but a
   few slow senders can then fill all slots more easily. It is correctly not called "weaker"; it is
   noted here as a trade-off between memory and availability.

## Check details

### T-0357
- Lock before the refusal read on every path: in the controller, `tax-settings.controller.ts:137`
  (companyOf, which is RLS-scoped) comes before `:138` (lock), which comes before `taxSettingsOf`
  `:142` and `creditNoteBasRefusal` `:158`. In `credit-note-bas.ts` the order is assertShape, then
  lock, then read. In `tax-settings.ts:127-136` the order is company select, then lock, then
  taxSettingsOf and insert. The lock is re-entrant inside one transaction. `setTaxSettings` has one
  caller (the controller).
- Key space: the key is `hashtextextended('lf.tax_settings:'||lower(uuid), 0)`. It is 64-bit and the
  UUID is lowercased in both `uuid()` (settings-common.ts:15) and `lockTaxSettings`, so changing the
  case of a UUID cannot avoid the lock. Another tenant can only share the lock through a 64-bit hash
  collision, which also needs the victim's company UUID (not visible across tenants). companyOf
  refuses a foreign company before the lock, so a tenant cannot take another company's key through
  the API.
- Deadlock: no other code path takes `lf.tax_settings:`. The PUT takes no other advisory lock after
  it, and app.tax_settings has no triggers that lock (0067/0095), so lock order cannot form a cycle.
  The keys in 0018 (`lf.fiscal_calendar:`), remittance, bill_inbox_address and ap-payment-batch are
  separate namespaces. The pre-existing ap-payment-batch and ar-refund keys use 32-bit `hashtext`
  (outside scope, collision risk negligible).
- Tests: tax-settings-lock.db.test.ts covers both orders, two companies, and the lf_app privilege.

### T-0331
- The `format('%I.%I(%s)')` names are injection-safe (finding 4). The check runs SELECT on
  pg_catalog only, on its own connection, and never throws (it catches, logs and returns null). It is
  awaited before boss.start (main.ts) and before startMaintenance (scheduler.ts). The log line contains
  the function name and stored search_path only, never the URL or password.
- The pin loop uses BEGIN, then ALTERs, then COMMIT, with ROLLBACK on error (queue-admin.ts:63-77).
  assertOwnerRole is outside the try, so a non-owner never reaches the best-effort pin.

### T-0354
- No false positive: needle bytes 5-10 are archive version, sizes and format (control bytes below
  0x20). The header JSON cannot contain raw control bytes because JSON.stringify escapes them. The
  u32 length starts `00 00` and the MAGIC is `LFBACKUP`. The 32-byte HMAC and the AES-GCM ciphertext
  are random, so a chance match has probability 256^-11 per position. The restore drill asserts the
  bytes are not base64 against a real dump (restore-drill.db.test.ts:313-316).
- Review F1 case: a 16-byte prefix spliced into the header is found by the default call and by
  `stride: 64` (backup-format.test.ts SS-PLAT-312), and missed with `prefix: 0` (the RED control).
  Gap: 5-10 bytes (finding 1).

### T-0355
- Direction is correct for all 7 variables when compared with DEFAULT_INBOUND_BODY_LIMITS
  (inbound-body.ts:58): six are weaker when higher; `minBytesPerSecond` is weaker when lower and shows
  as `off` when 0. Equal values produce no warning (`<=`/`>=`).
- No secrets: the line contains only variable names and numbers (config.ts:326-341, main.ts:21-22).
  Mailgun and SendGrid share one limits object (config.ts:113-115).

### DL-1409
- `scripts/security/scan.mjs` was last changed in 68ec573 (T-0096). This round did not change
  `.gitleaks*`; the last change was d6b8072 on 2026-12-06. The sentinel's value at runtime is the same
  string as before (three parts joined). Only the test file changed.

## Commands run (all exit 0)
- `npx vitest run --project unit packages/db/src/ops/backup-format.test.ts`: 16/16
- `npx vitest run --project api-unit apps/api/src/config.test.ts`: 34/34
- `VITEST_MAX_WORKERS=1 npx vitest run --project db packages/modules/tax/src/tax-settings-lock.db.test.ts apps/worker/src/pgboss-pins.db.test.ts apps/worker/src/pgboss-search-path.db.test.ts apps/worker/src/queue-admin.db.test.ts`: 4 files, 19/19 (local initdb cluster)
- `VITEST_MAX_WORKERS=1 npx vitest run --project api-db apps/api/src/settings/`: 4 files, 30/30
- Not run: restore-drill.db.test.ts (only about 4.3 GB of disk free; it hit ENOSPC in an earlier round). `pnpm audit --prod` not run: no dependency changed.

## Draft decision-log entries (report only)
- DL-1410: T-0357 security review PASS; there are no tenant-controllable collisions or lock cycles.
- DL-1411: T-0331 PASS; follow-up to add a connect/statement timeout to checkPgBossPins (LOW-2), plus a test for names that need quoting (INFO).
- DL-1412: T-0354 PASS; correct the restore-drill comment to "11-31 bytes" (LOW-1); accept the 5-10 byte gap (metadata only).
- DL-1413: T-0355 and DL-1409 PASS; the secrets gate is unchanged.
