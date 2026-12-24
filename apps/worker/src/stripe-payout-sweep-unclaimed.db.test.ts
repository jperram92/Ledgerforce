/**
 * T-0493 (T-0486 security review L4, DL-1732): since T-0486 an unconfigured worker no longer takes
 * the nightly payout sweep job, so a deployment whose workers have no Stripe key or payout owner
 * logged a skipped night only at worker start. A nightly owner check (`stripe.payouts.sweep.check`,
 * before the payout schedule fires) now logs one warn line, a count and the day only, when the
 * previous 24 hours' payout sweep job was never claimed (still waiting, or already removed by the
 * queue's retention); nothing when it ran. Real PostgreSQL; pg-boss through the outbox harness
 * (TestClock: time moves only through `clock.tick`, nothing sleeps).
 *
 * SS-PLAT-522.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  checkStripePayoutSweepClaimed,
  installStripePayoutSweepSchedule,
  startStripePayoutSweepCheckWorker,
  startStripePayoutSweepConsumer,
  STRIPE_PAYOUT_SWEEP_CHECK_CRON,
  STRIPE_PAYOUT_SWEEP_CHECK_QUEUE,
  STRIPE_PAYOUT_SWEEP_CRON,
  STRIPE_PAYOUT_SWEEP_QUEUE,
  STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS,
} from './stripe-payout-sweep.ts';

const HOUR = 3600 * 1000;
let f: LedgerFixture;
let h: OutboxHarness;
const running: PgBoss[] = [];

const now = () => new Date(h.clock.now());
const day = (d: Date) => d.toISOString().slice(0, 10);
const unclaimed = (lines: Record<string, unknown>[]) =>
  lines.filter((l) => l['event'] === 'stripe.payout_sweep_unclaimed');

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000049301');
  h = await createOutboxHarness(f.tdb);
  await installStripePayoutSweepSchedule(h.owner);
}, 240_000);

afterEach(async () => {
  for (const b of running.splice(0)) await b.stop({ graceful: false });
  for (const j of await h.owner.findJobs(STRIPE_PAYOUT_SWEEP_QUEUE, { queued: true }))
    await h.owner.cancel(STRIPE_PAYOUT_SWEEP_QUEUE, j.id);
});

afterAll(async () => {
  await (h as OutboxHarness | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe("SS-PLAT-522 the nightly check logs when the previous night's payout sweep job was never claimed [T-0493]", () => {
  it('SS-PLAT-522 install stores the check schedule before the payout schedule, on its own queue', async () => {
    expect(STRIPE_PAYOUT_SWEEP_CHECK_CRON).toBe('0 16 * * *');
    expect(STRIPE_PAYOUT_SWEEP_CRON).toBe('5 16 * * *');
    expect(await h.owner.getQueue(STRIPE_PAYOUT_SWEEP_CHECK_QUEUE)).not.toBeNull();
    const schedules = await h.owner.getSchedules();
    expect(
      schedules
        .filter((s) => s.name.startsWith('stripe.payouts.'))
        .map((s) => [s.name, s.cron, s.timezone])
        .sort(),
    ).toEqual([
      [STRIPE_PAYOUT_SWEEP_QUEUE, STRIPE_PAYOUT_SWEEP_CRON, 'UTC'],
      [STRIPE_PAYOUT_SWEEP_CHECK_QUEUE, STRIPE_PAYOUT_SWEEP_CHECK_CRON, 'UTC'],
    ]);
  });

  it('SS-PLAT-522 a job no worker claimed: one warn line with the day and a count; again once retention removed it', async () => {
    const sent = now();
    await h.owner.send(STRIPE_PAYOUT_SWEEP_QUEUE, {});
    await h.clock.tick(24 * HOUR - 5 * 60 * 1000);
    const lines: Record<string, unknown>[] = [];
    expect(await checkStripePayoutSweepClaimed(h.owner, now(), (l) => lines.push(l))).toBe(1);
    expect(lines).toEqual([
      { level: 'warn', event: 'stripe.payout_sweep_unclaimed', day: day(sent), jobs: 1 },
    ]);
    // Retention (20 h) and the next maintenance remove the unclaimed job: a removed job counts too.
    await h.owner.supervise(STRIPE_PAYOUT_SWEEP_QUEUE);
    await h.clock.tick(STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS * 1000);
    await h.owner.supervise(STRIPE_PAYOUT_SWEEP_QUEUE);
    expect(await h.owner.findJobs(STRIPE_PAYOUT_SWEEP_QUEUE)).toEqual([]);
    const later: Record<string, unknown>[] = [];
    expect(await checkStripePayoutSweepClaimed(h.owner, now(), (l) => later.push(l))).toBe(1);
    expect(unclaimed(later)).toHaveLength(1);
    expect(Object.keys(later[0] ?? {}).sort()).toEqual(['day', 'event', 'jobs', 'level']);
  }, 240_000);

  it('SS-PLAT-522 a job a configured worker ran: no line', async () => {
    // The previous test's job was sent more than 40 h ago (test clock), outside this window.
    const id = (await h.owner.send(STRIPE_PAYOUT_SWEEP_QUEUE, {})) ?? '';
    const b = await h.startRuntime();
    running.push(b);
    await startStripePayoutSweepConsumer({
      boss: b,
      db: h.app,
      deps: {
        client: {
          listPayouts: () => Promise.resolve([]),
          listPayoutBalanceTransactions: () => Promise.reject(new Error('not called')),
          retrieveBalanceTransaction: () => Promise.reject(new Error('not called')),
        },
        mode: 'test',
        owner: { tenantId: f.tenantId, companyId: f.companyId },
        posting: {},
        log: () => {},
      },
      log: () => {},
    });
    for (
      let i = 0;
      i < 300 && (await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_QUEUE, id))?.state !== 'completed';
      i++
    ) {
      await h.clock.tick(2_000);
    }
    expect((await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_QUEUE, id))?.state).toBe('completed');
    // Checked as at 23 hours later (the check takes its time as an argument; ticking the clock that
    // far would run the worker's 2 s polling thousands of times).
    const lines: Record<string, unknown>[] = [];
    const later = new Date(h.clock.now() + 23 * HOUR);
    expect(await checkStripePayoutSweepClaimed(h.owner, later, (l) => lines.push(l))).toBe(0);
    expect(lines).toEqual([]);
  }, 240_000);

  it('SS-PLAT-522 the check queue is consumed by the owner and runs the check', async () => {
    // The worker's clock reads 48 hours ahead, past every job sent so far.
    const ahead = () => new Date(h.clock.now() + 48 * HOUR);
    const lines: Record<string, unknown>[] = [];
    await startStripePayoutSweepCheckWorker(h.owner, { log: (l) => lines.push(l), now: ahead });
    const id = (await h.owner.send(STRIPE_PAYOUT_SWEEP_CHECK_QUEUE, {})) ?? '';
    for (
      let i = 0;
      i < 300 &&
      (await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_CHECK_QUEUE, id))?.state !== 'completed';
      i++
    ) {
      await h.clock.tick(2_000);
    }
    expect((await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_CHECK_QUEUE, id))?.state).toBe(
      'completed',
    );
    // Nothing was sent in the 24 hours before the worker's clock: the night counts as never claimed.
    expect(lines).toEqual([
      {
        level: 'warn',
        event: 'stripe.payout_sweep_unclaimed',
        day: day(new Date(h.clock.now() + 24 * HOUR)),
        jobs: 1,
      },
    ]);
  }, 240_000);
});
