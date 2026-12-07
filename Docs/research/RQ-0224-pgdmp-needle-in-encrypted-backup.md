---
id: RQ-0224
title: Why did one CI run find "PGDMP" in an encrypted lf-backup/v1 file — a leak or chance?
status: resolved
opened: 2026-12-07
resolved: 2026-12-07
opened_by: claude
linked_tasks: [T-0305]
linked_adrs: [ADR-0101]
superseded_by:
---

# RQ-0224 — Why did one CI run find "PGDMP" in an encrypted lf-backup/v1 file — a leak or chance?

## Question

Q1. On 2026-12-01, CI job 142516377038 (run 46611093832, commit 9170742) failed
`restore-drill.db.test.ts` SS-PLAT-176: the backup file contained the bytes `PGDMP`. Does any code path
write pg_dump plaintext into the backup file, or is this a chance match?
Q2. If it is chance, how often does it happen, and in which part of the file?
Q3. What should the SS-PLAT-176 assertion check so that it detects leaks and not ciphertext randomness?

## Why it matters

The backup is the only copy of the ledger that leaves the database (design §6.9, ADR-0101). A
plaintext leak would be a security defect; a false alarm that fails CI at random erodes trust in a
security test and invites someone to delete it.

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | `gh api repos/jperram92/Ledgerforce/actions/jobs/142516377038/logs` | 2026-12-07 | primary (CI log) | Only failure: `restore-drill.db.test.ts:306` `AssertionError: PGDMP: expected true to be false`. In the same file and run, SS-PLAT-174 (restore of that same `nightly.lfbackup` into a fresh cluster, every chain ok), SS-PLAT-175 and the other two SS-PLAT-176 tests passed. 1 failed / 2,583 passed. |
| S2 | `packages/db/src/ops/backup-format.ts`, `backup.ts`, `restore.ts`, `restore-drill.ts` at fd46516 | 2026-12-07 | source code | File = `LFBACKUP` ‖ u32 length ‖ header JSON ‖ HMAC ‖ AES-256-GCM STREAM chunks. Header JSON holds base64 `wrappedKey`, manifest `iv`, `tag`, `ciphertext`. pg_dump stdout goes only into `EncryptStream`; restore pipes decrypted bytes into `pg_restore` stdin; nothing writes plaintext to disk. |
| S3 | RFC 4648 §4 (base64 alphabet `A–Z a–z 0–9 + /`) | 2026-12-07 (from the standard's text; not re-fetched, no web access here) | primary (standard) | Every letter of `PGDMP` is a base64 character, so `PGDMP` can occur inside any base64 string. `_`, `-` and space are not base64 characters. |
| S4 | NIST SP 800-38D (GCM) §6–7 | 2026-12-07 (from the standard's text; not re-fetched) | primary (standard) | GCM ciphertext is the plaintext XORed with an AES-CTR keystream; under a fresh key it is indistinguishable from uniform random bytes. |
| S5 | PostgreSQL `src/bin/pg_dump/pg_backup_archiver.c` `WriteHead()` | 2026-12-07 (from the source; not re-fetched) and E1 | source code | A custom-format archive starts with `PGDMP` then version major/minor/rev, intSize, offSize, format bytes. Observed in E1: `50 47 44 4d 50 01 0f 00 04 08 01 …`. |
| E1 | Scratch db test (not committed): fixture of the real test, 300 × `createBackup` as `lf_backup` into one shared directory, each file scanned for all seven needles | 2026-12-07 | experiment | 300 files, all 1,190,153 bytes, header JSON 6,841 bytes, plaintext dump 1,182,964 bytes; 0 needle hits; 0 `.partial` files left. Four writers at once fail with `too many connections for role "lf_backup"` (role limit, T-0227), and the failed backups' files are removed. |
| E2 | Scratch loop: 20,000 × `writeEncryptedBackup` over the E1 dump bytes and manifest, uneven 8–72 KiB source reads; every file scanned for the needles and for 32-byte plaintext windows at every 64 KiB chunk start | 2026-12-07 | experiment | 1 hit: backup #8,180, `PGDMP` at file offset 2,238, **header JSON, field `manifest.ciphertext` (base64)**: `…n/j9S9hs/56Sm4bJemAzcfhYPGDMPJ7cOEWNfr9w3f4FAjfL…`. 0 plaintext windows in 20,000 files. Occurrence counts in Findings 3. |
| E3 | Scratch loop: 1,000,000 × `writeEncryptedBackup` with an empty payload and the real manifest (header only) | 2026-12-07 | experiment | 5 hits (backups #572,988, #679,822, #739,087, #838,989, #865,285), **all in header JSON field `manifest.ciphertext`** at offsets 4,177 / 1,105 / 3,822 / 2,466 / 1,376. 944 s. Counts in Findings 4; all hits in `.agent/evidence/T-0305/reproduction.json`. |

## Findings

1. **The CI file was a fully authenticated backup (S1, S2).** In the same CI run, SS-PLAT-174 restored
   that same `nightly.lfbackup` and verified every chain, so the header HMAC checked and every payload
   chunk passed AES-GCM authentication. No test before SS-PLAT-176 writes to that file (SS-PLAT-175
   copies it before altering bytes). A plaintext chunk in the payload would have failed
   authentication; a changed header would have failed the HMAC. So every byte of that file was the
   fixed prefix, HMAC-checked header JSON or authenticated ciphertext.
2. **No code path writes plaintext (S2, E1).** pg_dump stdout is piped only into the encryptor;
   stderr is kept in memory for the error message; a failed pipeline or a failed pg_dump removes the
   `.partial` or final file; the rename is within one directory; `wx` refuses an existing partial;
   each test uses its own `mkdtemp` directory; `restore` pipes plaintext to `pg_restore` stdin only.
   E1 found no leftover partial file and no hit in 300 real backups, including backups that failed
   on the role's connection limit.
3. **The model matches the measurements (E2, S3, S4).** Per backup: 6,626 base64 characters in the
   header and 1,183,268 ciphertext bytes. Over 20,000 backups:

   | probe | payload observed | payload expected (n·256^-k) | header observed | header expected (n·64^-k) |
   |---|---|---|---|---|
   | `PG` | 360,965 | 361,105 | 32,299 | 32,354 |
   | `PGD` | 1,337 | 1,411 | 549 | 506 |
   | `PGDM` | 4 | 5.5 | 4 | 7.9 |
   | `PGDMP` | 0 | 0.022 | 1 | 0.12 |

   Ciphertext behaves as uniform bytes; base64 as uniform over 64 characters.
4. **Rate (E2, E3).** Expected `PGDMP` per backup: header 6,626 × 64^-5 = 6.2 × 10^-6, payload
   1,183,268 × 256^-5 = 1.1 × 10^-6, total 7.2 × 10^-6 — about **1 in 138,000 backups**. The header,
   which the original estimate (1 in 10^6, payload only) left out, carries 85 % of it, because all five
   letters are base64 characters and a base64 character is 4× likelier per position than a given byte.
   Measured over 1,020,000 headers (E2 + E3, 6.76 × 10^9 base64 characters): **6 `PGDMP` hits, all in
   `manifest.ciphertext`** (expected 6.3) → 5.9 × 10^-6 per backup (Poisson 95 % interval
   2.2–12.8 × 10^-6). E3 probe counts against expectation: `PG` 1,614,583 / 1,617,676, `PGD`
   25,269 / 25,276, `PGDM` 390 / 395, `PGDMP` 5 / 6.2. Payload: 0 hits in 20,000 backups
   (2.4 × 10^10 bytes, expected 0.02), so the payload part rests on the model, which the shorter
   probes confirm.
   The other needles cannot match base64 (they contain `_`, `-` or a space) except `Harbour`
   (6,626 × 64^-7 ≈ 1.5 × 10^-9) and need ≥ 7 random bytes in ciphertext (≤ 2 × 10^-11).
5. **How surprising was the CI failure?** The ci workflow ran 98 times from 2026-11-22 (when the test
   was added) to 2026-12-07 (S1 via the workflow runs API; 65 were cancelled, not all reached the db
   job). At 7.2 × 10^-6 per run, one hit in ≤ 98 runs has probability ≈ 7 × 10^-4 (local runs add
   exposure but are not counted). Unlikely in advance, but Findings 1–2 rule out a leak, and E2
   reproduced the exact failure mode in the header.
6. **The `PGDMP` needle tests randomness, not leakage (inference from 3–4).** A real dump leak
   would carry `PGDMP` followed by its binary version bytes (S5), which are not base64 characters
   and whose chance in ciphertext is ≤ 256^-11. A bare 5-byte base64-alphabet needle has a false
   positive rate of 7 × 10^-6 per backup and adds no detection power that the real archive bytes
   do not have.

## Conclusion / decision

- There is no leak; do not change the format or the writer.
- In SS-PLAT-176, replace the bare `PGDMP` needle with a deterministic plaintext check: decrypt the
  backup with the configured key and assert that no 32-byte window of the plaintext (offset 0 — the
  archive signature and version bytes — then every 4 KiB) occurs anywhere in the file. Any leaked run
  of ≥ 4,127 plaintext bytes, and any leaked archive header, is then always found; a chance match is
  about 64^-32 / 256^-32 per position. Keep every other needle (`journal_entry`, `CREATE TABLE`,
  `Harbour`, memo, company id, tenant id) on the whole file.
- Apply the same change to the unit format test (`backup-format.test.ts`), whose `PGDMP` needle has
  the same flaw at a smaller rate, and add SS-PLAT-306 proving the check finds a leaked chunk, a leaked
  signature and a short leaked run. Decision DL-1370; scenario DL-1371.

## Confidence

`high` — the CI log itself shows the file authenticated end to end, the source has no plaintext path,
and 1,020,000+ scratch backups reproduce the hit in the header with counts matching the model.

## Follow-ups

- None required. If the header grows (more tables in the manifest), the old needle's rate would have
  grown with it; the new check does not depend on header size.

**Affects:** packages/db/src/ops/backup-format.test.ts, packages/ledger/src/ops/restore-drill.db.test.ts,
packages/db/src/testing/backup-leak.ts; ADR-0101 (unchanged); SS-PLAT-176, SS-PLAT-306.
