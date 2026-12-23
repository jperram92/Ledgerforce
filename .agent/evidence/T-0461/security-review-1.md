# Security review: T-0461, outbox prepare and rendition hardening

- Reviewer: claude, independent security-reviewer role; did not build T-0461
- Head `221575b4`, base `42fab6db`

## Verdict: PASS

No Critical, High or Medium findings. Four Low, three Info. The code does what the card asks for the
code that exists today. Three claims in the DL entries and the ADR note are stronger than the code.

## Findings

### L-1 (Low): the shorter pool wait can lose a dead letter, so no Sync issue is ever created
- Where: `apps/worker/src/pool-size.ts:18` (30 s) with `packages/outbox/src/install.ts:20`, where
  `outbox.deliver.dead` is created with only `retentionSeconds`. It therefore has pg-boss's defaults:
  2 retries, no delay.
- Scenario: all 4 connections stay busy for about 90 s (hung SMTP or Stripe calls inside
  transactions) while a delivery is dead-lettered. The Sync-issue consumer times out three times in a
  row and pg-boss marks the dead letter `failed`. When the pool recovers nothing picks it up. An
  operator never sees, for example, a failed approved Stripe refund send.
- Reproduced with a 200 ms timeout: state `failed`, retry_count 2 of 2, still `failed` after the pool
  was released, 0 rows in `app.sync_issue`.
- The weak retry policy is older than this card (a short database outage has the same effect). Before
  this card a busy pool made the consumer wait, up to pg-boss's 15 min default expiry per attempt.
- Why Low: it needs all four connections held for 90 s. The dead-letter job row remains until pg-boss
  retention, and `app.outbox_delivery_failure` rows remain if they were recorded.
- Fix: give the dead-letter queue a retry delay, backoff and a higher limit. Small; best done now or
  in a follow-up card.
- Same class, from reading only: `packages/modules/ap/src/inbox-mailbox.ts:445` (`rotateRefreshToken`)
  makes 3 attempts to keep a rotated mailbox token. With a full pool it now gives up after about 90 s,
  and the mailbox may need reconnecting.

### L-2 (Low): `renderInvoiceRendition` accepts a hand-built source, so the brand proves less than DL-1648 says
- Where: `packages/modules/documents/src/invoice-rendition.ts:265`, `renderInvoiceRendition`. `source` is
  a plain object, and the renderer is supplied by the caller.
- Scenario: a future caller passes its own `html`, another invoice's HTML, or
  `remittanceBankAccountId: null`. The result is registered as genuine. The insert checks only that
  the named invoice is posted, so the wrong content is stored permanently and emailed. The size cap
  and the remittance check are both skipped.
- Reproduced: a source never loaded from the database, 5 MB of HTML (over the 4 MiB cap) printing
  "PAY BSB 999-999", null remittance id. It was stored.
- DL-1648 says the brand makes the only path "the checked render of a loaded posted invoice". That is
  not enforced. The only product callers, the PDF handler and `storeInvoiceRendition`, pass a source
  that was really loaded.
- Fix: freeze the source returned by `loadInvoiceRenditionSource`, register it in a WeakSet, and
  refuse others in `renderInvoiceRendition`. Otherwise correct DL-1648 with a new entry.

### L-3 (Low): the emailed PDF can still print a replaced account, and the docs only describe part of the window
- Where: `recheckForStore` at `invoice-rendition.ts:287-308`; `storedInvoiceEmailHandler` at
  `packages/modules/email/src/invoice-email.ts:213` (body loaded live at `:142`); DL-1650 and the I-1 bullet of the ADR note.
- Scenario: account A is replaced by B because A is compromised. The PDF was stored just before the
  approval. The email is a later event with its own retries over hours, and it attaches the stored PDF
  without checking the account.
- Reproduced: approval committed while the store transaction was open; the store then committed. The
  email sent afterwards had account B in the HTML body and account A in the attached PDF.
- The described check-to-commit race is accurate. Neither text says that the email can leave after
  the approval. DL-1650's reason, that a replaced account "must not be pinned into a permanent,
  emailed PDF", overstates the result.
- Not a regression: stored PDFs were emailed unchecked before this card, and A was itself approved by
  maker-checker.
- Fix: state the store-to-email window in the ADR note. A follow-up could hold the email when the
  printed account is no longer in force; that needs the account id stored with the rendition.

### L-4 (Low): "cannot be switched back to read-write" is not true if the handler ends the transaction
- Where: `packages/outbox/src/deliver.ts:18-20`, DL-1647, ADR note L-2 bullet.
- Scenario: a `prepare` that calls the exported `commitAndContinue(trx, tenantId)` from
  `@ledgerforce/db`, or raw `COMMIT; BEGIN`, gets a new read-write transaction and can commit a write
  outside the exactly-once guard. Both reproduced.
- Every ordinary write is refused, so this needs deliberate code. No current `prepare` does it.
- Fix: open the transaction in read-only access mode and refuse `commitAndContinue` when
  `transaction_read_only` is on, or narrow the wording.

### I-1 (Info): some effects are allowed in a read-only transaction
`pg_notify`, transaction-level and session-level advisory locks were accepted. A session-level
advisory lock would stay on the pooled connection. No current handler uses these in `prepare`.

### I-2 (Info): a failure is not logged when the pool is still full
`processDelivery` (`apps/worker/src/outbox-worker.ts:58,83`) says it never throws for a delivery error, but
recording the failure needs a connection. If that times out it throws. pg-boss then retries, even for
a permanent error, and no `outbox_delivery_failure` row is written for that attempt. The next attempt
classifies it correctly. This fails in the safe direction.

### I-3 (Info): two loaded copies of the documents module fail closed
A render made by a second copy is refused as UNCHECKED_PDF, which is permanent and becomes a Sync
issue. It is an availability risk only.

## Answers

**1. Read-only `prepare`.** Results of each attempt through the real `deliver`:

| Attempt | Result |
|---|---|
| SET TRANSACTION READ WRITE; set_config off; savepoint then SET off | refused, 25001 |
| RESET transaction_read_only | refused, 0A000 |
| RESET ALL, or SET SESSION CHARACTERISTICS, then INSERT | refused, 25006 |
| SECURITY DEFINER function that inserts | refused, 25006 |
| nextval; SELECT FOR UPDATE; outbox `enqueue` with pg-boss send | refused, 25006 |
| Using the transaction object after `ctx.read` returned | refused by Kysely |
| NOTIFY, advisory locks | allowed (I-1) |
| COMMIT then BEGIN; `commitAndContinue` | escapes (L-4) |

A second connection is not offered by `ctx`, but a handler that captured its own pool could write; the
guard does not cover that (from reading). The tenant is set before the read-only switch and is
transaction-local. Sampled afterwards, the pool showed no tenant and normal read-write defaults.

**2. Storing unchecked bytes.** Refused: spread copy, structuredClone, `Object.create`, Proxy, second
module copy, other tenant, other company, draft invoice. Changing the buffer after rendering is
refused: the builder's test covers a broken `%PDF-` header, and the hash comparison (`:335`) covers any
other byte, which I confirmed by reading only; no test reaches it. Changing the buffer during the
insert does not affect the stored bytes (probe). The hand-built source is the one gap (L-2). The render carries no tenant id; the tenant is
checked indirectly, because the invoice lookup runs under RLS and invoice and company ids are
globally unique primary keys. That is sufficient.

**3. Remittance check.** The account that can end up on a PDF is the one designated and active when
the invoice was loaded, never an unapproved one. It can be stale if the change commits after the check
(small window) or before the email leaves (L-3). Comparing ids is enough: lf_app has no UPDATE right on
BSB, number or account name. `RenditionStaleError` cannot loop for ever: 10 retries with backoff, then
a Sync issue. The load and the check use the same join, so an unchanged account cannot fail
repeatedly. A waiting retry holds no worker slot, so it does not block the tenant's queue.

**4. Acquire timeout.** The error is a plain error and is classed as retryable; I found no worker path
that marks it permanent. After 13 timed-out checkouts all 4 connections were usable, so no client
leaked. Only `createWorkerDb` sets it: pg-boss, setup, restore drill, API and migrations are
unchanged. Two side effects: L-1 and I-2.

**5. Exactly-once and fairness.** No regression found. The inbox insert, effect and stored event still
commit together, and the existing exactly-once and queue tests pass. A slot can be held longer when
the pool is full, but each wait is bounded at 30 s.

**6. Errors and logs.** The new messages hold only ids, byte counts and fixed text. No PDF bytes, bank
details or connection strings. The stored failure row for a stale render was checked.

## Role checklist

| Check | Result |
|---|---|
| Tenant isolation | pass; no new tables |
| Roles | pass; unchanged, lf_app |
| Money-movement controls | pass, with L-3 |
| Secrets | pass; pattern search of the diff found none |
| Input and transport | not applicable; no endpoints changed |
| Ledger | pass; no ledger writes |
| Dependencies | pass; no package.json or lockfile change, so `pnpm audit` not run |
| Logs | pass |

## What I ran

In a detached worktree at `221575b4`, with the local initdb Postgres harness:
- `pnpm install --offline --frozen-lockfile`: ok
- `npx vitest run --project db` on the 3 new test files, invoice-render-outside-tx, invoice-render-queue,
  invoice-rendition and outbox: 7 files, 38 tests passed
- `npx vitest run --project db apps/worker/src/invoice-pdf-job.db.test.ts`: 3 passed
- `npx vitest run --project unit apps/worker/src/pool-size.test.ts packages/outbox`: 5 files, 21 passed
- `tsc --noEmit` for packages/outbox, packages/modules/documents, apps/worker: exit 0
- `eslint` on the 7 changed source files: exit 0
- My probe file, which prints outcomes rather than asserting them. Kept at
  `/tmp/claude-0/s/154804194945/scratchpad/secprobe-t0461.db.test.ts`; to rerun, copy it to
  `apps/worker/src/zz-secprobe-t0461.db.test.ts`.

The worktree was removed. The main checkout was not edited and nothing was committed.

## Not checked

- Full verify.sh, end-to-end tests, and the builder's recorded RED and mutation outputs
- Real Chromium, SMTP or Stripe; the renderer and sender were fakes
- The real 30 s value (probes used 200 ms) and the new-connection timeout path (read only)
- Several worker processes at once
- The mailbox token case in L-1 was read, not run
