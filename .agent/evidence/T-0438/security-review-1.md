# Security and integrity review: T-0438, render outside the delivery transaction

- Reviewer: claude (independent security-reviewer role; did not build T-0438)
- Branch `feat/T-0438-render-outside-tx`, head `afdd8721`, base `48e33702`
- Scope: `packages/outbox/src/deliver.ts`, `apps/worker/src/invoice-pdf-job.ts`,
  `apps/worker/src/main.ts`, `apps/worker/src/pool-size.ts`,
  `packages/modules/documents/src/invoice-rendition.ts`, ADR-0136 amendment 5, RQ-0252,
  DL-1603..1605, compared against the T-0390 security reviews.

## Verdict: PASS

No Critical, High or Medium findings. Three Low findings and three Info findings below. None
blocks the merge. L-1 and L-2 are cheap hardening I recommend doing in this task or a follow-up card.

## Findings, by severity

### L-1 (Low): `insertInvoiceRendition` is a new public way to store a permanent PDF with no checks
- `packages/modules/documents/src/invoice-rendition.ts:200` is exported through
  `src/index.ts:4` (`export *`). It inserts whatever `content` and `sha256` it is given for any
  `invoiceId`. It does not check that the invoice exists, is posted or belongs to `companyId`, and it
  does not check the `%PDF-` magic. The database enforces only tenant (RLS WITH CHECK), the
  `(tenant_id, company_id)` FK, size ≤ 10 MB and `sha256 = digest(content)` (migration 0106).
- The only caller today, `invoice-pdf-job.ts:144`, passes the output of `renderCheckedPdf`
  (`:126`) for an invoice that `loadInvoiceRenditionSource` (`:116`) just verified. So the code is
  safe today. But a rendition is stored once and is immutable, so a future misuse (a draft invoice,
  another document id, unchecked bytes) would pin the wrong PDF for good, and that PDF gets emailed.
  This is the same class as T-0390 L-1 (an exported path that skips the cap).
- Fix: make the PDF argument a branded type that only `renderCheckedPdf` can produce, or re-check
  the magic bytes and size inside `insertInvoiceRendition`. Or stop exporting it from the package
  index and export the handler-level halves only.

### L-2 (Low): "`prepare` has no effect" is a convention, not enforced
- `deliver.ts:165`: `ctx.read` is `withTenant(db, tenantId, fn)`, a full read-write transaction
  that commits. The contract (deliver.ts header, `packages/outbox/AGENTS.md`) says `prepare` must
  have no effect, because it may run twice and runs outside the inbox row's exactly-once guard. Any
  write made through `ctx.read` would commit outside that guard.
- Today's only `prepare` (invoice PDF) is read-only. I checked `loadInvoiceDocument`,
  `remittanceDetailsOf` and `revealCompanyBankAccountNumber`: no INSERT, UPDATE or audit writes.
- Fix: inside `ctx.read`, run `SET LOCAL transaction_read_only = on` after `enterTenant`, so the
  convention becomes a guarantee. Add a test that a write in `prepare` fails.

### L-3 (Low): pool acquisition has no timeout, and other consumers hold connections across network I/O
- The worker pool is 4 (`pool-size.ts:6`), and `createDb`/`createPool` set no
  `connectionTimeoutMillis`, so an acquire waits indefinitely. Other consumers on the same pool run
  network calls inside a tenant transaction. For example, security notices call SMTP `sender.send`
  inside `dispatchOne(trx, …)` (`packages/modules/email/src/security-notice-email.ts:328`), and the
  invoice email handler on `outbox.deliver` does the same.
- With the split, a render needs a connection only briefly, twice: to load and to store. The design
  has no nested acquisition: the pre-check transaction ends before `prepare`, `ctx.read` is not
  nested, and `handle` uses only `trx`. So pool 4 cannot deadlock. The worst case is that the store
  waits behind a slow SMTP send, which the SMTP timeouts bound. This is the same pool size and
  exposure as before T-0390, and SS-PLAT-427 covers 4 simultaneous transactions while both render
  slots render. I accept it. Recommend a pool acquire timeout as a follow-up so a hung holder
  becomes a retryable failure instead of an indefinite wait.

### I-1 (Info): a stale render can be stored, but this is not a regression
- Between the load (`invoice-pdf-job.ts:116`) and the store (`:144`), company or party names,
  branding or the remittance account can change. If the designated remittance account is
  deactivated, or replaced by maker-checker, during the render, the stored and emailed PDF still
  prints the old account. Nothing re-checks the invoice or the remittance account in `handle`.
- Before T-0438 the window was the same: the load ran at the start of a READ COMMITTED
  transaction, the render took up to the render timeout, and the commit came after. Now the window
  is that plus one short transaction start. Invoice status cannot regress: `posted → void` is the
  only transition the trigger allows (migration 0035), no code voids a sales invoice today, and a
  void invoice rendered even before this change. RQ-0252 F6 and the amendment's "Residual" record
  this window.
- Optional hardening (payment-fraud angle, design §6.5): in `handle`, check again that
  `ar_settings.remittance_bank_account_id` still equals the account that was printed and is still
  `active`, and throw a retryable error if not. That needs `prepare` to return the bank account id,
  not the number.

### I-2 (Info): a concurrent delivery can render twice
- This is documented. The cost is bounded: at most one extra Chromium run and one extra KMS
  decrypt per concurrent duplicate, which needs another worker replica or a pg-boss expiry
  redelivery, because `localGroupConcurrency: 1` prevents it within one process. The discarded
  PDF is never stored or logged.

### I-3 (Info): plaintext remittance data in memory
- The decrypted account number now lives in the `prepared` value (HTML and PDF bytes) between two
  transactions, not inside one. It is still only process memory. It is never logged, stored in
  metadata or put in the error path, and error messages carry ids only. Same exposure as before.

## Answers to the questions

**1. `deliver.ts` `prepare`**
- *Exactly-once:* holds.
  - Redelivery after commit: the pre-check (`:161`) sees the committed inbox row and skips before
    any load or render.
  - Concurrent delivery: both may prepare. The inbox insert (`:170`) of the second blocks on the
    first's uncommitted row and then conflicts, so `handle` runs once.
  - Crash between prepare and handle: nothing committed (`prepare` writes nothing), so the retry
    prepares again and stores once.
  - The effect, the stored event and the inbox row still commit together in one transaction
    (`:168-174`). SS-PLAT-426 and mutation runs M1-M3 cover this, and I re-ran SS-PLAT-426 green.
- *Tenant of `ctx.read`:* it is `withTenant(db, tenantId, fn)` with the job's tenant, the same
  tenant that `loadEvent` used. `enterTenant` runs the leak guard, then
  `set_config('app.tenant_id', …, true)`, which is transaction-local. Probe P1 (below) confirmed:
  the GUC equals the event tenant, another tenant's invoice and renditions are invisible (0 rows),
  and no GUC is left on the pooled connection afterwards. Probe P4: a job pairing tenant A with
  tenant B's event fails in `loadEvent`, before any handler.
- *Cross-delivery reuse of `prepared`:* not possible. It is a local variable of one
  `deliverToHandler` call, handed only to that call's `handle`. There is no cache or module state.
  `handle` called directly gets `undefined` and falls back to the single-transaction path.
- *Errors:* the pre-check, `prepare` and `handle` all run inside `deliverToHandler`, whose rejection
  hits the `.catch` that calls `onHandlerError(handler.name)` and then rethrows. `processDelivery`
  then records the failure in `outbox_delivery_failure` under `withTenant(data.tenantId)` and
  dead-letters it when `retryable === false`.
  - Probe P3: TOO_LARGE in `prepare` reaches `onHandlerError` and rejects with
    `retryable: false`. The renderer is never called, and no inbox row or rendition is written.
  - Probe P2: a forged tenant-B event that names tenant A's company and invoice fails NOT_FOUND
    (permanent) under RLS. Nothing is rendered.

**2. Documents**
- *Size cap before Chromium:* yes. `checkRenderSize` runs at `invoice-rendition.ts:192`, inside
  `loadInvoiceRenditionSource`, before it returns HTML. `renderCheckedPdf` runs only afterwards
  (`invoice-pdf-job.ts:126`), and the PDF magic and 10 MB checks are unchanged.
- *ON CONFLICT:* the conflict target is `(tenant_id, company_id, document_type, document_id)`
  (`:224`, UNIQUE in migration 0103). The fallback `findDocumentRendition` filters on `company_id`
  and runs under RLS ENABLE + FORCE, so it can return only the same tenant's and company's row.
- *TOCTOU:* safe. The invoice cannot be deleted or reverted to draft after posting. Renditions are
  append-only (immutable trigger, lf_app has SELECT and INSERT only), so a `stored` id from
  `prepare` stays valid. A stale render can be stored only in the sense described in I-1, and that
  matches the behaviour before this change.

**3. Worker**
- *Fairness:* holds. `processDelivery` awaits the whole `deliver`, pre-check, prepare and handle
  included, so the pg-boss job stays active and counted by `OUTBOX_RENDER_WORK`
  (`localConcurrency: 2, localGroupConcurrency: 1`, `queue.ts:50`) for the full render.
- *Pool 4:* safe. There is no nested acquisition, a render holds a connection only to load and to
  store, and SS-PLAT-427 passes. See L-3 for the acquire-timeout recommendation.

**4. "No security control changed" (DL-1605, amendment 5)**
- Accurate in substance. The size cap, PDF check, RLS, tenant transaction per read, append-only
  rendition, fairness and dead-letter rules are all unchanged, and the amendment describes the
  guarantees correctly.
- Two qualifications that the wording should acknowledge:
  - The outbox handler contract was widened with `prepare`, which may run twice outside the
    exactly-once guard, and its read-only nature is not enforced (L-2).
  - A new public function, `insertInvoiceRendition`, stores a PDF without the load or PDF checks
    (L-1).
- Neither changes behaviour today. I suggest adding both to amendment 5's "Residual" line.

## Checklist (security-reviewer role)

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Tenant isolation | pass | No new tables. `ctx.read` uses `withTenant`. Probes P1, P2, P4. |
| 2 | Roles | pass | The pool connects as lf_app. `set_config(...,true)` runs at the start of every transaction (`tenant.ts:34-41`). |
| 3 | Money-movement controls | pass (I-1 residual) | Remittance account read only through `remittanceDetailsOf`, under maker-checker. Not stored or logged. |
| 4 | Secrets | pass | None in the diff. The account number never appears in rendition metadata or errors. |
| 5 | Input/transport | n/a | No endpoints changed. The job payload is still ids only (`parseDeliveryJob`). |
| 6 | Ledger | pass | No ledger writes. The rendition is append-only. |
| 7 | Dependencies | pass | No package.json or lockfile changes, so `pnpm audit --prod` was not needed and not run. |
| 8 | Logs | pass | No new logging. |

## What I ran

```
cd /home/user/Ledgerforce
git fetch origin feat/T-0438-render-outside-tx
git log --oneline 48e33702..afdd8721
git diff --stat 48e33702 afdd8721
git diff 48e33702 afdd8721 -- packages/outbox apps/worker/src/... packages/modules/documents/... Docs/adr Docs/decisions Docs/research
git show afdd8721:<files>  (deliver.ts, invoice-rendition.ts, invoice-document.ts, remittance.ts,
  bank-accounts.ts, outbox-worker.ts, main.ts, queue.ts, tenant.ts, migrations 0035, 0103)
git worktree add /tmp/claude-0/s/154804194945/scratchpad/rr438 afdd8721
cd /tmp/claude-0/s/154804194945/scratchpad/rr438
pnpm install --offline --frozen-lockfile                                  # ok
npx vitest run --project db apps/worker/src/invoice-render-outside-tx.db.test.ts \
  apps/worker/src/invoice-render-queue.db.test.ts \
  packages/modules/documents/src/invoice-rendition.db.test.ts packages/outbox   # 5 files, 29 tests passed
npx vitest run --project db apps/worker packages/outbox packages/modules/documents   # 25 files, 129 tests passed
npx vitest run packages/outbox apps/worker                                # unit: 32 files, 158 tests passed
# reviewer probe, temporary file apps/worker/src/zz-secprobe-t0438.db.test.ts (deleted after the run):
#   P1 ctx.read tenant GUC = event tenant, other tenant's invoice/renditions invisible, no GUC leak
#   P2 forged event (tenant B event naming tenant A company/invoice): permanent error, 0 renders
#   P3 TOO_LARGE in prepare: onHandlerError called, retryable false, 0 renders, no inbox row/rendition
#   P4 tenant A job + tenant B event: fails in loadEvent before any handler
npx vitest run --project db apps/worker/src/zz-secprobe-t0438.db.test.ts      # 4 passed
(cd packages/outbox && npx tsc -p tsconfig.json --noEmit)                 # exit 0
(cd apps/worker && npx tsc -p tsconfig.json --noEmit)                     # exit 0
npx eslint <4 changed source files>                                       # exit 0
git worktree remove --force /tmp/claude-0/s/154804194945/scratchpad/rr438
```

The local initdb harness supplied PostgreSQL; dockerd was not started. The main checkout was not
edited and nothing was committed.
