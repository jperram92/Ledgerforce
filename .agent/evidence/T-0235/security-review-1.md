# Security review — round 22 (T-0305, T-0235, T-0298)

Provider: claude (independent security-reviewer, read-only). Repo /home/user/Ledgerforce, branch
claude/loving-lovelace-nozqpk @ aae6dc6. Diff base: c4b10a2.

## Commands run

- `npx vitest run --project unit packages/db/src/ops/backup-format.test.ts` -> 15/15 pass
- `npx vitest run --project api-unit apps/api/src/config.test.ts` -> 31/31 pass
- `npx vitest run --project db packages/ledger/src/ops/restore-drill.db.test.ts packages/modules/tax/src/credit-note-bas-settings.db.test.ts` -> 2 files, 15/15 pass (local test PostgreSQL, no dockerd)
- `npx vitest run --project api-db apps/api/src/settings/credit-note-bas-settings.db.test.ts apps/api/src/security/inbound-limits-env.db.test.ts apps/api/src/settings/settings.db.test.ts` -> 3 files, 18/18 pass
- `pnpm audit --prod` -> No known vulnerabilities found

## Verdicts

| Card | Verdict |
|---|---|
| T-0305 | PASS (one Low finding) |
| T-0235 | PASS (one Low finding) |
| T-0298 | PASS (one Low/Info finding) |

## T-0305 — backup leak check

Is it a weakening disguised as a fix? No. Old check: `PGDMP` (5 bytes) anywhere, plus six text
needles. New check: 32-byte windows of the decrypted dump (offset 0, then every 4 KiB in db / 64 B in
unit) anywhere, plus the same text needles minus `PGDMP`.

| Leak scenario | Old | New |
|---|---|---|
| Whole dump / any chunk in the clear | caught (only if the chunk is chunk 0 or a text needle hits) | caught (any run >= 4,127 B in db, >= 95 B in unit) |
| Archive header leaked, >= 32 B | caught | caught (window at offset 0) |
| Archive header leaked, 5–31 B only (e.g. a "format sniff" field copying the first 16 B into the header) | caught | **missed** (F1) |
| Short (< 4,127 B) non-aligned run of compressed table data, no text | missed | missed (no regression) |
| Short run of TOC/DDL text | caught by text needles | caught by text needles (unchanged) |
| Re-encoded leak (base64/gzip of the dump) | missed (PGDMP gone after encoding) | missed (no regression) |
| Writer and reader both "identity cipher" (symmetric bug) | caught | caught: openBackup returns the same bytes, windows match |
| File not an lf-backup at all | caught | caught: openBackup throws, test fails |

RQ-0224 evidence holds up: 6,626 x 64^-5 = 6.17e-6 (header), 1,183,268 x 256^-5 = 1.08e-6 (payload),
total 7.25e-6 ~ 1/138,000; shorter-probe counts (PG 32,299 vs 32,354; PGD 549 vs 506; 1M-header loop
PG 1,614,583 vs 1,617,676) match the uniform model; all 6 hits are inside base64 `manifest.ciphertext`;
CI log shows the same file restored and authenticated (SS-PLAT-174 passed), so a payload plaintext
chunk would have failed GCM. Conclusion "chance, not leak" is sound.

### F1 (Low) — prefix leak shorter than 32 bytes no longer detected
`packages/db/src/testing/backup-leak.ts:16` (window 32) / `packages/ledger/src/ops/restore-drill.db.test.ts:306-311`.
Scenario: a future change writes the first 8–16 bytes of the dump (PGDMP + version bytes) into the
header for "format detection". Old needle caught it; new check does not. Impact small (no tenant data
in those bytes), but it is the exact regression class the old needle guarded.
Fix (cheap, no false positives): add `plain.subarray(0, 11)` as a whole-file needle. Bytes 5..10
(0x01 0x0f 0x00 0x04 0x08 0x01) are not base64 characters, so it cannot match the header, and the
ciphertext chance is 256^-11 per position (~4e-21 per backup) — exactly the argument of RQ-0224 F6.

## T-0235 — LF_INBOUND_* limits

Parsing is strict (`^[0-9]{1,10}$`, safe integer, inclusive bounds), fail-closed (start-up
ConfigError naming the variable), `off` is exact-case and the only way to disable the rate floor
(`0` and `OFF` refused), set-without-provider refused, cross-field rules (per-client <= in-flight,
grace < timeout, first-byte < timeout) enforced, both providers get one identical limits object (and
`sharedInboundLimits` still refuses divergence). Compose passes the variables to `api` only, empty =
unset. Bounds are sensible: buffered >= 2 x 26 MiB, timeout <= Node requestTimeout 300 s, max 64
in flight.

### F2 (Low) — weakest settings are accepted silently at runtime
`apps/api/src/config.ts:264-267` (`off`), `:211-214` (buffered up to 1024 MiB), `:208` (per-client
up to 64); `apps/api/src/main.ts:47` logs only the listen URL.
Scenario: operator sets `LF_INBOUND_MIN_BYTES_PER_SECOND=off`, `LF_INBOUND_TIMEOUT_MS=300000`,
`LF_INBOUND_MAX_PER_CLIENT=4` to fix a slow relay; one address can then hold all 4 slots for 300 s
per connection (slow-loris) and nothing in the logs says protection was relaxed. Same for 1 GiB of
buffer on a container without a memory limit (compose sets none). The only warning is prose in
`Docs/ops/install.md`. Not a vulnerability by default (defaults unchanged, explicit opt-in), but
recommend one structured `warn` line at start-up listing every inbound limit that is weaker than the
default (rate floor off/lowered, per-client > 1, timeout raised, buffer raised).

## T-0298 — credit_note_bas on /setup/tax

- Permissions: GET `settings.read`, PUT `settings.tax.manage` via `@RequirePermission`
  (tax-settings.controller.ts:119,149); tests cover Accountant 403, AR Clerk read 403, other tenant 404. pass
- Idempotency: `requireKey` (no key 400, tested); identical body answers `changed:false` without write
  or audit (tested, named and omitted). pass
- Audit: `before` when correcting the same row, `after` always; refusals write nothing and add no
  audit row (tested). pass
- Input: `credit_note_bas` must be the exact strings `net`/`ato_adjustment`; `null`, `1`, `NET`,
  `strict` -> 400 (tested); `gst_basis`/`bas_frequency` casts are validated by
  `assertTaxSettingsShape` before any read in `creditNoteBasRefusal`. pass
- Rules: NEEDS_ACCRUALS (named or carried) and NOT_PERIOD_START (this row vs the day before, and
  the next later row) -> 422; only caller of `setTaxSettings` is this controller, so the API cannot
  be bypassed in product code. pass

### F3 (Low/Info) — check-then-write race in the period rule
`packages/modules/tax/src/credit-note-bas.ts:145-177` then `tax-settings.ts:111-140`; READ COMMITTED,
no row/advisory lock. Two concurrent PUTs on different `effective_from` for the same company (each
sees the other's row absent) can jointly store a mid-period change. Impact: a BAS period mixing both
presentations — the same state `setTaxSettings` accepts by design and `adjustmentCoding` handles; no
authorisation or tenant impact. Optional fix: `SELECT ... FOR UPDATE` on `app.company` row (or
`pg_advisory_xact_lock(hashtext(company_id))`) at the start of the PUT.

## Draft decision-log entries (report only, not written)

- DL-1383: T-0305 security review PASS; follow-up — add the 11-byte binary archive signature
  (`plain.subarray(0,11)`) as a whole-file needle in SS-PLAT-176 / backup-format test (F1).
- DL-1384: T-0235 security review PASS; follow-up — start-up warn line when any LF_INBOUND_* is
  weaker than its default (F2).
- DL-1385: T-0298 security review PASS; optional follow-up — serialize tax-settings PUTs per company
  (F3).
- DL-1386: pnpm audit --prod clean at aae6dc6.
