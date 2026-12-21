/**
 * A Stripe payout the nightly sweep keeps failing to post raises one Sync issue (T-0448, the T-0402
 * security review L3, I2, L4; SS-PLAT-442). Real PostgreSQL; pg-boss through the outbox harness
 * (no sleeps); Stripe is the local stub replaying the documented T-0448 fixture (GET only).
 *
 * - Only the job's final attempt reports: earlier attempts fail the job (pg-boss retries) and
 *   report nothing. The report is one outbox event per payout, however many nights it fails; the
 *   outbox dead-letters it at once (permanent) and it lands in the Sync issues inbox naming the
 *   payout, with the error's class and code and no raw error text.
 * - A worker without the Stripe key or payout owner still consumes the nightly job as a logged
 *   no-op, so unconsumed jobs never pile up (review I2).
 */
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  setStripeSettings,
  StripeApiError,
  STRIPE_PAYOUT_NOT_POSTED,
  stripePayoutNotPostedHandler,
  StripeClient,
} from '@ledgerforce/connector-stripe';
import {
  loadCassette,
  PAYOUT_HARDENING_FIXTURE,
  startRecordedStripe,
  type RecordedStripe,
} from '@ledgerforce/connector-stripe/testing';
import { withTenant } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import {
  enqueue,
  HandlerRegistry,
  OUTBOX_DEAD_LETTER_QUEUE,
  type SyncIssue,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { sql } from 'kysely';
import type { JobResult, PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startOutboxWorker } from './outbox-worker.ts';
import {
  installStripePayoutSweepSchedule,
  isFinalSweepAttempt,
  runStripePayoutSweep,
  startStripePayoutSweepNoopWorker,
  startStripePayoutSweepWorker,
  STRIPE_PAYOUT_SWEEP_QUEUE,
  type StripePayoutSweepDeps,
} from './stripe-payout-sweep.ts';
import { startSyncIssueWorker } from './sync-issue-worker.ts';

const STUCK = 'po_1T0448StuckFee0001';
const NIGHT = new Date('2026-12-21T16:05:00Z');

let f: LedgerFixture;
let h: OutboxHarness;
let stub: RecordedStripe;
const running: PgBoss[] = [];

async function runtime(): Promise<PgBoss> {
  const b = await h.startRuntime();
  running.push(b);
  return b;
}
async function stop(b: PgBoss): Promise<void> {
  await b.stop({ graceful: true, timeout: 5_000 });
  running.splice(running.indexOf(b), 1);
}

const reports = () =>
  withTenant(
    h.app,
    f.tenantId,
    async (trx) =>
      (
        await sql<{ id: string; payload: Record<string, unknown> }>`
        SELECT id::text, payload FROM app.outbox_event WHERE topic = ${STRIPE_PAYOUT_NOT_POSTED}
         ORDER BY created_at`.execute(trx)
      ).rows,
  );

function deps(boss: PgBoss, lines: Record<string, unknown>[]): StripePayoutSweepDeps {
  return {
    client: new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url }),
    mode: 'test',
    owner: { tenantId: f.tenantId, companyId: f.companyId },
    posting: {},
    log: (l) => lines.push(l),
    outbox: {
      publish: async (trx, e) => {
        await enqueue(trx, boss, e);
      },
    },
  };
}

beforeAll(async () => {
  stub = await startRecordedStripe(loadCassette(PAYOUT_HARDENING_FIXTURE));
  f = await createLedgerFixture('01900000-0000-7000-8000-000000044803');
  h = await createOutboxHarness(f.tdb);
  await seedBillingCompany(f);
  await f.inTenant(async (trx) => {
    const p = await trx
      .insertInto('app.party')
      .values({
        company_id: f.companyId,
        legal_name: 'Stripe Payments Australia Pty Ltd',
        status: 'active',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('app.party_role')
      .values({ company_id: f.companyId, party_id: p.id, role: 'supplier' })
      .execute();
    await setStripeSettings(trx, f.companyId, {
      clearingAccountId: f.acct['1210'] ?? '',
      feeAccountId: f.acct['6120'] ?? '',
      payoutAccountId: f.acct['1010'] ?? '',
      stripePartyId: p.id,
    });
  });
}, 240_000);

afterEach(async () => {
  for (const b of running.splice(0)) await b.stop({ graceful: false });
});

afterAll(async () => {
  await (h as OutboxHarness | undefined)?.close();
  await (stub as RecordedStripe | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-442 a payout the sweep keeps failing to post raises one Sync issue [T-0448]', () => {
  it('SS-PLAT-442 only the final attempt counts as final', () => {
    expect(isFinalSweepAttempt({ retryCount: 0, retryLimit: 3 })).toBe(false);
    expect(isFinalSweepAttempt({ retryCount: 2, retryLimit: 3 })).toBe(false);
    expect(isFinalSweepAttempt({ retryCount: 3, retryLimit: 3 })).toBe(true);
    expect(isFinalSweepAttempt({ retryCount: 0, retryLimit: 0 })).toBe(true);
  });

  it('SS-PLAT-442 earlier attempts fail the job and report nothing; the final attempt reports the payout once', async () => {
    const boss = await runtime();
    const lines: Record<string, unknown>[] = [];
    await expect(runStripePayoutSweep(h.app, deps(boss, lines), NIGHT)).rejects.toThrow(
      new RegExp(`stripe payout sweep: 1 payout\\(s\\) could not be posted \\(${STUCK}\\)`),
    );
    expect(await reports()).toEqual([]);
    for (const night of [NIGHT, new Date('2026-12-21T17:05:00Z')]) {
      await expect(
        runStripePayoutSweep(h.app, deps(boss, lines), night, { finalAttempt: true }),
      ).rejects.toThrow(/could not be posted/);
    }
    const rows = await reports();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toEqual({
      version: 1,
      stripePayoutId: STUCK,
      status: 'failed',
      errorClass: 'StripePayoutError',
      errorCode: 'INVALID_PAYOUT',
    });
    // The log names the payout, the class and the code; never the guard or Stripe text.
    const failedLines = lines.filter((l) => l['event'] === 'stripe.payout_sweep_failed');
    expect(failedLines.length).toBeGreaterThanOrEqual(3);
    for (const l of failedLines) {
      expect(l).toEqual({
        level: 'error',
        event: 'stripe.payout_sweep_failed',
        stripePayoutId: STUCK,
        errorClass: 'StripePayoutError',
        errorCode: 'INVALID_PAYOUT',
      });
    }
    await stop(boss);

    // The report dead-letters at once and becomes one open Sync issue naming the payout.
    const eventId = rows[0]?.id ?? '';
    const w = await runtime();
    let settle: (r: JobResult) => void = () => {};
    const settled = new Promise<JobResult>((r) => {
      settle = r;
    });
    await startOutboxWorker({
      boss: w,
      db: h.app,
      registry: new HandlerRegistry().register(stripePayoutNotPostedHandler()),
      onResult: (j, r) => {
        if (j.id === eventId) settle(r);
      },
    });
    expect((await settled).status).toBe('deadletter');
    await stop(w);
    const d = await runtime();
    let record: (i: SyncIssue) => void = () => {};
    const recorded = new Promise<SyncIssue>((r) => {
      record = r;
    });
    await startSyncIssueWorker({
      boss: d,
      db: h.app,
      onRecorded: (i) => {
        if (i.eventId === eventId) record(i);
      },
    });
    const issue = await recorded;
    await stop(d);
    expect(issue).toMatchObject({
      status: 'open',
      companyId: f.companyId,
      handler: 'stripe.payout.not_posted',
      connector: 'stripe',
      retryable: false,
      errorName: 'StripePayoutNotPosted',
      errorCode: 'PAYOUT_NOT_POSTED',
      topic: STRIPE_PAYOUT_NOT_POSTED,
    });
    expect(issue.errorMessage).toContain(STUCK);
    expect(issue.errorMessage).toContain('INVALID_PAYOUT');
    expect(h.errors).toEqual([]);
    for (const j of await h.owner.findJobs(OUTBOX_DEAD_LETTER_QUEUE, { queued: true })) {
      await h.owner.cancel(OUTBOX_DEAD_LETTER_QUEUE, j.id);
    }
  });

  it('a listing error fails the job with the error class and code, not its text', async () => {
    const boss = await runtime();
    // A window the fixture does not know: the stub answers 400 with its own text.
    const failure = await runStripePayoutSweep(
      h.app,
      deps(boss, []),
      new Date('2026-12-25T16:05:00Z'),
    ).catch((e: unknown) => e as Error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(
      /^stripe payout sweep: listing the payouts failed \(StripeApiError[^()]*\); the job is retried$/,
    );
  });

  it('SS-PLAT-442 a real sweep job whose listing fails stores no raw error text in pgboss.job.output [review F2]', async () => {
    const RAW = 'RAW-STRIPE-TEXT company 0190aaaa-0000-7000-8000-00000000beef amount 123.45';
    await installStripePayoutSweepSchedule(h.owner);
    const jobId = (await h.owner.send(STRIPE_PAYOUT_SWEEP_QUEUE, {}, { retryLimit: 0 })) ?? '';
    expect(jobId).not.toBe('');
    const w = await runtime();
    let listed: () => void = () => {};
    const called = new Promise<void>((r) => {
      listed = r;
    });
    const base = deps(w, []);
    await startStripePayoutSweepWorker({
      boss: w,
      db: h.app,
      deps: {
        ...base,
        client: {
          ...base.client,
          listPayouts: () => {
            listed();
            return Promise.reject(new StripeApiError(400, 'parameter_invalid', RAW));
          },
          listPayoutBalanceTransactions: (id) => base.client.listPayoutBalanceTransactions(id),
          retrieveBalanceTransaction: (id) => base.client.retrieveBalanceTransaction(id),
        },
      },
    });
    await called;
    // A graceful stop waits for the running job, so its failure is recorded when it returns.
    await stop(w);
    const job = await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_QUEUE, jobId);
    expect(job?.state).toBe('failed');
    const stored = JSON.stringify(job?.output);
    expect(stored).toContain(
      'stripe payout sweep: listing the payouts failed (StripeApiError parameter_invalid); the job is retried',
    );
    expect(stored).not.toContain('RAW-STRIPE-TEXT');
    expect(stored).not.toContain('beef');
    expect(stored).not.toContain('123.45');
    expect(stored).not.toContain('"cause"');
  });
});

describe('SS-PLAT-442 an unconfigured worker consumes the nightly sweep job as a logged no-op [T-0448]', () => {
  it('SS-PLAT-442 the job completes and the gap is logged; nothing is swept', async () => {
    await installStripePayoutSweepSchedule(h.owner);
    const jobId = await h.owner.send(STRIPE_PAYOUT_SWEEP_QUEUE, {});
    expect(jobId).toBeTruthy();
    const w = await runtime();
    const lines: Record<string, unknown>[] = [];
    let seen: () => void = () => {};
    const logged = new Promise<void>((r) => {
      seen = r;
    });
    await startStripePayoutSweepNoopWorker({
      boss: w,
      log: (l) => {
        lines.push(l);
        seen();
      },
    });
    await logged;
    await stop(w);
    expect(lines).toEqual([
      { level: 'warn', event: 'stripe.payout_sweep_not_configured', jobs: 1 },
    ]);
    expect((await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_QUEUE, jobId ?? ''))?.state).toBe(
      'completed',
    );
  });
});
