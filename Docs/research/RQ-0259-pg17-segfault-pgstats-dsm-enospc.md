---
id: RQ-0259
title: PostgreSQL 17.12 segmentation fault in the GitHub coverage pass — pgstats entry left without a body when /dev/shm is full
status: answered
opened: 2026-12-23
resolved: 2026-12-23
opened_by: claude
linked_tasks: [T-0495]
linked_adrs: []
superseded_by:
---

# RQ-0259 — PostgreSQL 17.12 segfault in the GitHub coverage pass

## Question

In every failed `definition of done` run checked (eight runs, 2026-12-21 to 2026-12-23), the
`postgres:17` service (17.12) logs "server process (PID …) was terminated by signal 11:
Segmentation fault". This happens 16 to 24 minutes after the server starts, in the second full
database pass (gate 2c, coverage), and usually while a migration is running. The first pass
(gate 2b) and the separate `db` job pass. Local runs on 16.15 do not crash. Card T-0495 asks:

- **Q1** What crashes: a backend running a migration, or parallel query, JIT, autovacuum or
  statistics code?
- **Q2** Does it need hundreds of databases on one server, or can one long-lived server meet it?
- **Q3** Is it reported upstream? Are 17.11 and 18 affected? Is there a fixed release?
- **Q4** Is the product at risk, and what is the remedy (pinned minor, setting, migration change,
  harness change)?

## Sources consulted

- **S1** The eight saved job logs, used as data: `v-1b965166`, `v-2652e294`, `v-42fab6db`,
  `v-68158a0d`, `v-b81847ff`, `v-bdf700fc`, `v-f845956a` and `j158751459668` (the coordinator's
  scratchpad, not committed).
- **S2** `.github/workflows/ci.yml` (lines 45–55, 86–96, 143–153). Each `postgres:17` service has
  only `--health-*` options, so it has no `--shm-size`.
- **S3** `packages/db/src/testing/test-db.ts` and `global-setup.ts` as they were before T-0495:
  each test file runs `CREATE DATABASE lf_test_<hex>` plus all 118 migrations, and `close()` only
  ends the pools. With `LF_TEST_DATABASE_URL` (external mode, which CI uses), one server serves the
  whole job.
- **S4** PostgreSQL release notes, www.postgresql.org/docs/release/:
  - 17.11 (2026-08-13): "Clean up broken local pgstats entry after failing to obtain space for the
    corresponding shared hashtable entry … Failure to do this led to a null-pointer dereference
    the next time the local entry was used."
  - 17.12 (2026-11-12): "Harden pgstats code against partially-completed local pgstats entries"
    and "Fix cleanup of reused pgstats entries".
  - 17.7: "Fix corruption of the shared statistics table after out-of-memory failures".
  - 17.10: "Fix underestimate of required size of DSA page maps for odd-size segments".
  - The same fixes appear in 16.11–16.15 and 18.x.
  - On 2026-12-23, `docs/release/17.13/` and `docs/release/18.8/` return 404: no newer minor
    release exists.
- **S5** pgsql-hackers thread "DSA_ALLOC_NO_OOM vs dsm_create ERROR leaving a half-initialized
  pgstats hash entry", started 2026-09-08 by Grigorev Jurij, with replies from Michael Paquier
  (message-ids `ddc3ecfb01ce4e9698b23cc59767f016@localhost.localdomain`,
  `aqtU-qs5H3LbUum1@paquier.xyz`). It describes the exact error path, reproduced with a
  constrained /dev/shm. The fix went to master as commit d9de60c5e4.
- **S6** pgsql-bugs thread "Segfaults in 18 and 19 when pgstats can't grow its DSA (back-patch of
  d9de60c5e4)", 2026-11-20 (message-id
  `CALdYYtTg2x4nNLsjX99acjbQj=oTo40CBXgDM1qzdzG7UbwzGQ@mail.gmail.com`).
  - The report: "once the cumulative statistics area needs a new DSM segment and /dev/shm is full,
    the server segfaults." The reporter ran Docker with `--shm-size=64m`.
  - The reporter's backtrace is `LWLockAttemptLock ← LWLockAcquire ← pgstat_lock_entry_shared ←
    pgstat_fetch_entry ← … do_autovacuum`, with an entry whose `body = 0`.
  - The cause given: "pgstat_get_entry_ref() inserts the hash entry, then pgstat_init_entry()
    allocates the body with DSA_ALLOC_NO_OOM … dsm_impl_posix_resize() raises ERROR when
    posix_fallocate() fails with ENOSPC. The entry stays live with body = InvalidDsaPointer.
    16706f1f4d and 19ab0bae3a, which were back-patched, don't cover this case."
  - "REL_15_STABLE through REL_17_STABLE have the same code."
  - Michael Paquier, 2026-11-24 (`awUFOWjNITY6mkjf@paquier.xyz`): "backpatched the result down to
    v15."
- **S7** www.postgresql.org/developer/roadmap/: the next scheduled minor release is
  **2027-02-11**.
- **S8** Local reproduction, this record's §Reproduction. The logs and backtraces are in
  `.agent/evidence/T-0495/`.
- Not reachable: docs.docker.com (proxy 403). The Docker default of 64 MB for `/dev/shm` is
  therefore **not cited from Docker's own documentation**. S6 uses `--shm-size=64m` as the
  baseline, and the reproduction matches CI at exactly 64 MB.

## Findings

### F1 — What the logs show (sourced: S1)

- Every log has the same server line: "PostgreSQL 17.12 (Debian 17.12-1.pgdg13+1) … gcc (Debian
  14.2.0-19)".
- **In all eight logs, the process that later segfaults first logs, 0.3 to 0.8 s earlier:**

  ```
  ERROR:  could not resize shared memory segment "/PostgreSQL.<n>" to 33554432 bytes: No space left on device
  ```

  Examples: PID 7809 at 05:19:21.194 crashes at 05:19:21.924 (`v-1b965166`); PID 8458 at
  16:43:43.419 crashes at 16:43:43.978 (`j158751459668`). The number of these errors per log is
  1, 1, 3, 1, 6, 6, 1 and 1. Some other backends get the same error, some as FATAL at connection
  start, without crashing.
- The crashing process is a client backend, not autovacuum, a parallel worker or the
  checkpointer. The postmaster reports it as "server process", and "Failed process was running"
  shows a migration (`-- 0074 …`, `-- 0018 …`).
- The checkpoints just before the crash sync about 42,000 files (`sync files=42249`, `41799`).
  The cluster holds a very large number of relations.

| Log | Server start | Crash | Minutes |
|---|---|---|---|
| v-1b965166 | 05:02:50 | 05:19:21 | 16.5 |
| v-2652e294 | 04:15:07 | 04:35:33 | 20.4 |
| v-42fab6db | 21:04:17 | 21:26:22 | 22.1 |
| v-68158a0d | 03:34:46 | 03:51:00 | 16.2 |
| v-b81847ff | 03:14:08 | 03:38:01 | 23.9 |
| v-bdf700fc | 08:44:21 | 09:03:58 | 19.6 |
| v-f845956a | 16:26:29 | 16:50:17 | 23.8 |
| j158751459668 | 16:25:59 | 16:43:43 | 17.7 |

### F2 — Why /dev/shm fills only in the second pass (sourced: S2, S3; the count is inferred)

- With the default `dynamic_shared_memory_type = posix`, dynamic shared memory segments are files
  in `/dev/shm`. A 32 MB resize means the area that asks is already about 60 MB in total (DSA
  segments double).
- The CI service has no `--shm-size` (S2), so `/dev/shm` is Docker's default size.
- The harness never drops a test database (S3). The verify job runs pass 2b and then pass 2c
  against the same service. About 279 test files create a migrated database, so roughly 280
  databases remain after 2b and about 560 by the end of 2c (inference from the file count). The
  cumulative statistics hold one entry per relation per database, so its shared area grows with
  that count until the next 32 MB segment no longer fits.
- The separate `db` job runs only one pass, so it never reaches the limit. Local runs use a 16 GB
  `/dev/shm` and a fresh server per run, so they never reach it either.

### F3 — Reproduction with real 17.12, 17.11 and 16.15 binaries (sourced: S8)

Setup:
- Binaries: Zonky embedded-postgres-binaries 17.12.0 and 17.11.0 from repo1.maven.org, SHA-1 and
  SHA-256 checked against Maven Central. The local Ubuntu package 16.15 was also used.
- Each server ran as an unprivileged system user on port 55495, in a private mount namespace
  (`unshare -m`) whose `/dev/shm` is a tmpfs of a chosen size. Nothing else on the machine was
  affected.
- The scripts are in `.agent/evidence/T-0495/scripts/`.

| # | Server | /dev/shm | Workload | ENOSPC errors | Result |
|---|---|---|---|---|---|
| R1 | 17.12 | 64 MB | harness workload: `CREATE DATABASE` + bootstrap + all 118 migrations, 4 in parallel, never dropped | 2 | **signal 11 at about 490 databases** (`/dev/shm` at 62.5 of 64 MB from about 370), in a backend running migration `-- 0061` |
| R2 | 17.12 | 8 MB | one database, `CREATE TABLE tN; INSERT INTO tN` in a loop (reduce.sh) | 24,666 | **signal 11 at table 16,328**, after 79 s; core and backtrace taken (a manual run before it crashed after about 20,000 tables, also with a core) |
| R3 | 17.11 | 8 MB | as R2 | 24,502 | **signal 11 at table 16,328**, the same backtrace |
| R4 | 16.15 | 8 MB | as R2 | 22,259 | **signal 11 at table 16,328**, backtrace through `pgstat_fetch_entry` |
| R5 | 17.12 | 1 GB | as R2 | 0 | 60,000 tables, no crash |
| R6 | 17.12 | 8 MB | as R2, with `min_dynamic_shared_memory=256MB` | 0 | 60,000 tables, no crash |
| R7 | 17.12 | 64 MB | as R1, but each database is dropped (`WITH (FORCE)`) after its migrations | 0 | 700 databases, no crash; `/dev/shm` stays at 1 MB throughout |

The R2 and R3 backtraces (the binaries are not stripped, but have no debug info):

```
Core was generated by `postgres: autovacuum worker r'.
#0 LWLockAttemptLock ()
#1 LWLockAcquire ()
#2 pgstat_lock_entry_shared ()
#3 pgstat_fetch_entry ()
#4 do_autovacuum ()
#5 AutoVacWorkerMain ()
```

This is the frame sequence S6 reports for 18.7 and 19.0. The process that reads the broken entry
first crashes: a client backend in R1 and in CI, an autovacuum worker in R2–R4.

Evidence files, in `.agent/evidence/T-0495/`:

- `r1-1712-64mb-harness.txt`: R1.
- `reduce-1712.txt`, `reduce-1711.txt`, `reduce-1615.txt`, `reduce-1712-shm1g.txt` and
  `reduce-1712-mindsm.txt`: R2 to R6.
- `reduce-1712-core-a.txt`: a second 17.12 core with the same backtrace.
- `stress-1712-drop.txt`: R7.

These are excerpts: the first five resize errors, every crash line, and a count of all resize
errors. The scripts are in `scripts/`:

- `t495-stress.ts`, the driver for R1 and R7;
- `stress.sh` and `reduce.sh`;
- `start-pg.sh`.

The binaries came from the scratchpad and are not committed. R7 is the drop the harness now
does, except that the harness drops without FORCE (§Conclusion 4a).

The 16.15 core in R4 has no symbols for its static functions, so its frames show `??`. The frames
that are named are `LWLockAcquire ← pgstat_fetch_entry ← … StartAutoVacWorker`.

### F4 — The cause (sourced: S5, S6, F3; matching it to CI is inference, but a strong one)

- When the cumulative statistics shared area needs a new DSM segment and `posix_fallocate()` fails
  with ENOSPC, `dsm_create()` raises ERROR in the middle of creating a statistics entry. That
  leaves a live hash entry with no body. The next process that reads or locks the entry
  dereferences an invalid pointer and dies with SIGSEGV. The postmaster then restarts every
  backend, and the test run fails.
- This is the bug in S5 and S6, not a new 17.12 regression:
  - R3 and R4 show that 17.11 and 16.15 crash the same way;
  - the 17.11 and 17.12 release-note fixes (S4) cover neighbouring paths, and S6 states that they
    do not cover this one.
- It began failing on CI when the number of test databases per job grew past what Docker's
  default `/dev/shm` holds: about 500 migrated databases on 64 MB in R1, against about 560 by the
  end of pass 2c. Nothing in 17.12 itself changed (inference from R1 and F2).
- The fix (commit d9de60c5e4: allocate the body before inserting the entry) was back-patched to
  15–19 on 2026-11-24 (S6). It ships in the next minor release, scheduled for 2027-02-11 (S7),
  expected as 17.13. **No released minor fixes it today**, so pinning an older minor does not
  help.

### F5 — Can a long-lived production server meet it? (inference from F3/F4)

- Yes, in principle. Any PostgreSQL 15–19 server earlier than the February 2027 minors can crash
  once its statistics area must grow while `/dev/shm` is full.
- `infra/compose/compose.yaml` runs `postgres:17.11-bookworm` with no `shm_size`, so it gets the
  same Docker default `/dev/shm` as CI.
- One LedgerForce database has a few hundred relations, far below the roughly 500 databases × 118
  migrations it took to fill 64 MB in R1. Statistics alone will not fill `/dev/shm` in production.
- Other users of `/dev/shm` can fill it, though, and then the next statistics growth crashes the
  server:
  - parallel query (parallel hash join, parallel index build);
  - many tenants' worth of temporary relations;
  - extensions.
- The result is a crash-restart of the whole cluster: every connection drops and a crash recovery
  runs. No data is lost, but this is an outage, and it repeats while the cause persists.

## Conclusion

1. **Cause (Q1):** a client backend (CI and R1) or an autovacuum worker (R2–R4) dereferences a
   cumulative statistics entry with no body. A failed DSM resize left it that way, after
   `/dev/shm` filled up. This is a known upstream bug (S5, S6) in 15–19, fixed in git on
   2026-11-24 but in no release yet.
2. **Q2:** it needs `/dev/shm` to be full when the statistics area grows. On CI the trigger is
   Docker's 64 MB default plus about 500 undropped test databases on one server. A long-lived
   server meets it only if something else fills `/dev/shm`.
3. **Q3:** reported and fixed upstream. 17.11, 16.15 and 17.12 all reproduce it (R2–R4). 18.7 and
   19.0 crash per S6. The first fixed releases are due 2027-02-11.
4. **Q4: remedies, smallest first.**
   - **a. Harness change, in scope, made in T-0495 (DL-1727; results in §Harness change).**
     - `createTestDatabase().close()` drops its database (without FORCE, so a pool the test still
       holds is never cut off).
     - The `db` global setup gives each run a database prefix and, at teardown, drops every
       database left with that prefix.
     - CI then holds about one test database per worker instead of about 560, so the statistics
       area stays small (R7). This removes the trigger without weakening any test.
   - **b. Workflow change, needs the owner's OK, not applied:** give the CI service a bigger
     `/dev/shm` so that a full `/dev/shm` cannot be the trigger even if some test leaks
     databases. The diff is in §Proposed changes.
   - **c. Compose change, needs the owner's OK, not applied:** give the production `postgres`
     service a bigger `/dev/shm`, and move to 17.13 once it is published (after 2027-02-11),
     as its own card. Pinning back to 17.11 or 16.x is no remedy (R3, R4).
   - **d. No migration change.** The migrations only expose the bug: which migration runs when the
     area fills is chance (F1: 0004, 0018, 0060, 0061, 0074, 0082, 0083).

## Harness change (T-0495, DL-1727) — what ran

- **Code.**
  - `packages/db/src/testing/test-db-cleanup.ts`:
    - `newRunDatabasePrefix`;
    - `dropTestDatabase`: no FORCE, never throws;
    - `dropRunDatabases`: FORCE, uses `starts_with` rather than `LIKE`, accepts only prefixes of
      the form `lf_test_<8 hex>_`, and only names `<prefix><12 hex>`.
  - `test-db.ts`: databases are named `<prefix><12 hex>`, and `close()` drops its own database in
    a `finally`. A failed drop warns and is left for the sweep.
  - `global-setup.ts`: provides `databasePrefix` and sweeps at teardown, before `server.stop()`.
- **Test first.** `packages/db/src/testing/test-db.db.test.ts` (SS-PLAT-520) has eight tests.
  - RED 1: the cleanup module did not exist.
  - RED 2: the module existed but the harness was unchanged. Five tests failed: the database
    survived `close()`, and no run prefix was provided. The other three passed.
  - GREEN: 8 of 8.
  - Mutation proof, each mutant killed:
    - `LIKE` instead of `starts_with` without the name check: the sweep test fails, because
      look-alike databases are dropped;
    - no `DROP` in `dropTestDatabase`: the three `close()` tests fail;
    - sweep without FORCE: the sweep test fails, because the held database survives.
- **Files that share or reopen a database.**
  - A full db run with a temporary trace (create and close per database, not committed) found
    325 databases created, 319 closed and 317 dropped at `close()`.
  - The 2 not dropped are this test's own sessions, on purpose (55006).
  - The 6 never closed all came from `packages/db/src/migrate.db.test.ts`. It creates a database
    and client in `beforeEach` but closed only the last in `afterAll`. Its cleanup now runs in
    `afterEach`, and the sweep had dropped those 6. In the final full run the sweep found nothing left and no `close()` warned.
  - Every file that passes `tdb` to `createLedgerFixture` (the restore drill) closes the fixture
    before the database. No file reads a database after `close()`: the full run passes.
- **Run time of the db projects** (`pnpm test:db`: db and api-db, local 16.15 servers). The
  machine was shared with other builders' test servers the whole time, so the numbers carry their
  load.

| Run | Files / tests | Wall | Vitest duration |
|---|---|---|---|
| before (d25b1ce3 harness) | 295 / 3,158 passed | 501 s | 377 s |
| after | 296 / 3,166 passed | 464 s | 458 s |
| after, with the trace and heavier load | 296 / 3,166 passed | 756 s | 752 s |
| final, with the migrate.db.test.ts fix (93132cff) | 296 / 3,166 passed, the sweep found nothing left | 458 s | 456 s |

  - The difference is within the load noise; the trace run shows how far that noise goes.
  - Per database, dropping an unmigrated database took under 50 ms (test 1: create plus close in
    51 ms).
  - In R7, the full create, migrate and drop cycle averaged 0.95 s per database against 0.82 s
    without the drop (4 in parallel, 17.12). On CI's single-worker coverage pass that is at most
    about 280 × 0.13 s ≈ 40 s (inference).

## Proposed changes needing the owner's OK (not applied)

> **Applied 2026-12-24.** The product owner approved both diffs below; they are in commit dbf56a3d
> (DL-1743). "Not applied" in this record describes the state when it was written.

**CI** (`.github/workflows/ci.yml`): add `--shm-size=1g` to each of the three `postgres:17`
services (`db`, `invariants`, `verify`). R5 shows 60,000 relations with no ENOSPC at 1 GB. The
runner has 16 GB of RAM, and tmpfs uses only what is written.

```diff
@@ jobs.db.services.postgres
         options: >-
           --health-cmd "pg_isready -U postgres"
           --health-interval 5s --health-timeout 5s --health-retries 20
+          --shm-size=1g
@@ jobs.invariants.services.postgres
         options: >-
           --health-cmd "pg_isready -U postgres"
           --health-interval 5s --health-timeout 5s --health-retries 20
+          --shm-size=1g
@@ jobs.verify.services.postgres
         options: >-
           --health-cmd "pg_isready -U postgres"
           --health-interval 5s --health-timeout 5s --health-retries 20
+          --shm-size=1g
```

**Compose** (`infra/compose/compose.yaml`, service `postgres`):

```diff
   postgres:
     <<: *hardening
     image: postgres:17.11-bookworm@sha256:858bb5e9…
+    # /dev/shm holds PostgreSQL's dynamic shared memory (statistics, parallel query). Docker's
+    # default is too small: when it fills, 15–19 before the 2027-02 minors can segfault (RQ-0259).
+    shm_size: 1gb
```

The alternative to `shm_size` is `-c min_dynamic_shared_memory=256MB` on the server command. In R6
it kept 60,000 relations off `/dev/shm` entirely. It reserves that memory in the main shared
segment at start, but it does not apply to the GitHub service container, which cannot take a
server command. `shm_size` is the more direct fix.

## Smallest diagnostic on GitHub (if the harness change were not enough)

Add one step to the verify job, before `verify.sh` and again after it with `if: always()`:

```yaml
- run: docker exec "${{ job.services.postgres.id }}" df -k /dev/shm
```

It shows the size and how full `/dev/shm` is in the service container, which would confirm or
rule out F2 on GitHub itself.

## Residual risks and follow-ups

- Production stays exposed to the upstream bug until 17.13. Remedy c needs the owner's approval
  and a card for the minor upgrade once it is published.
- A test that holds its own connection to its database at `close()` keeps that database until the
  end-of-run sweep. That is bounded by the number of such files, not by the whole suite: none in
  the current suite, apart from SS-PLAT-520's own deliberate case.
- The harness change has not yet run on GitHub. AC-3 (gate 2c green on GitHub) stays open until a
  CI run of this branch shows it.
