/**
 * T-0493 (T-0486 security review L4, DL-1732): since T-0486 an unconfigured worker no longer takes
 * the nightly payout sweep job, so a deployment whose workers have no Stripe key or payout owner
 * logged a skipped night only at worker start. A nightly owner check (`stripe.payouts.sweep.check`,
 * before the payout schedule fires) now logs one warn line, a count and the day only, when the
 * previous 24 hours' payout sweep job was never claimed (still waiting, or already removed by the
 * queue's retention); nothing when it ran. Real PostgreSQL; pg-boss through the outbox harness
 * (TestClock: time moves only through the harness's `tick` and `jump`, nothing sleeps). The jobs are sent at the
 * times the schedules would send them (16:05 and 16:00 UTC).
 *
 * T-0486 re-review 1 R1 (DL-1748): the window is the 24 hours before the check's scheduled 16:00
 * (the last 16:00 UTC at or before the check job's creation), not before the moment it runs, so a
 * check that runs late (16:07) or is retried the next morning gives the same answer as on time.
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
const MIN = 60 * 1000;
/** Moves the test clock forward to the next hh:mm UTC (at least one minute ahead). */
async function tickTo(hh: number, mm: number): Promise<void> {
  const t = h.clock.now();
  const d = new Date(t);
  let target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm);
  while (target <= t) target += 24 * HOUR;
  await h.jump(target - t);
}
/** Sends tonight's payout sweep job, as the schedule does at 16:05. */
const sendSweep = async () => (await h.owner.send(STRIPE_PAYOUT_SWEEP_QUEUE, {})) ?? '';
/**
 * At 16:00 the next day, maintenance removes the unclaimed job (20 h retention), as on a deployment
 * whose workers could not take it; a worker started later then cannot run it after all.
 */
async function removeUnclaimed(): Promise<void> {
  await tickTo(16, 0);
  await h.owner.supervise(STRIPE_PAYOUT_SWEEP_QUEUE);
  expect(await h.owner.findJobs(STRIPE_PAYOUT_SWEEP_QUEUE, { queued: true })).toEqual([]);
}
/** Runs the payout sweep jobs waiting now with a configured worker (empty Stripe listing). */
async function runWaitingSweeps(ids: string[]): Promise<void> {
  const b = await h.startRuntime();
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
  const states = async () =>
    Promise.all(
      ids.map(async (id) => (await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_QUEUE, id))?.state),
    );
  for (let i = 0; i < 300 && (await states()).some((st) => st !== 'completed'); i++) {
    await h.tick(2_000);
  }
  expect(await states()).toEqual(ids.map(() => 'completed'));
  await b.stop({ graceful: false });
}
const day = (d: Date) => d.toISOString().slice(0, 10);

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000049301');
  h = await createOutboxHarness(f.tdb);
  await installStripePayoutSweepSchedule(h.owner);
}, 240_000);

afterEach(async () => {
  // T-0502 (DL-1758): a test that timed out mid-move finishes it before anything else runs.
  await h.idle();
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
    await tickTo(16, 5);
    const sent = now();
    await sendSweep();
    await tickTo(16, 0);
    const lines: Record<string, unknown>[] = [];
    expect(await checkStripePayoutSweepClaimed(h.owner, now(), (l) => lines.push(l))).toBe(1);
    expect(lines).toEqual([
      { level: 'warn', event: 'stripe.payout_sweep_unclaimed', day: day(sent), jobs: 1 },
    ]);
    // Retention (20 h) and the next maintenance remove the unclaimed job: a removed job counts too.
    await h.owner.supervise(STRIPE_PAYOUT_SWEEP_QUEUE);
    await h.jump(STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS * 1000 + 6 * MIN);
    await h.owner.supervise(STRIPE_PAYOUT_SWEEP_QUEUE);
    expect(await h.owner.findJobs(STRIPE_PAYOUT_SWEEP_QUEUE)).toEqual([]);
    // Checked as if retried later that night (its scheduled time stays the same 16:00).
    const checkedAt = new Date(Date.parse(`${day(now())}T16:00:00Z`) - 24 * HOUR);
    const later: Record<string, unknown>[] = [];
    expect(await checkStripePayoutSweepClaimed(h.owner, checkedAt, (l) => later.push(l))).toBe(1);
    expect(later).toEqual([
      { level: 'warn', event: 'stripe.payout_sweep_unclaimed', day: day(sent), jobs: 1 },
    ]);
  }, 240_000);

  it('SS-PLAT-522 a job a configured worker ran: no line', async () => {
    await tickTo(16, 5);
    await runWaitingSweeps([await sendSweep()]);
    await tickTo(16, 0);
    const lines: Record<string, unknown>[] = [];
    expect(await checkStripePayoutSweepClaimed(h.owner, now(), (l) => lines.push(l))).toBe(0);
    expect(lines).toEqual([]);
  }, 240_000);
});

describe('SS-PLAT-522 a late or retried check gives the on-time answer [T-0493, re-review 1 R1]', () => {
  it('SS-PLAT-522 run at 16:07, last night unclaimed and tonight’s job already run: one line for last night', async () => {
    await tickTo(16, 5);
    const lastNight = now();
    await sendSweep();
    await removeUnclaimed();
    await tickTo(16, 5);
    await runWaitingSweeps([await sendSweep()]);
    await tickTo(16, 7);
    const lines: Record<string, unknown>[] = [];
    expect(await checkStripePayoutSweepClaimed(h.owner, now(), (l) => lines.push(l))).toBe(1);
    expect(lines).toEqual([
      { level: 'warn', event: 'stripe.payout_sweep_unclaimed', day: day(lastNight), jobs: 1 },
    ]);
  }, 240_000);

  it('SS-PLAT-522 run at 16:07, last night run and tonight’s job still waiting: no line', async () => {
    await tickTo(16, 5);
    await runWaitingSweeps([await sendSweep()]);
    await tickTo(16, 5);
    await sendSweep();
    await tickTo(16, 7);
    const lines: Record<string, unknown>[] = [];
    expect(await checkStripePayoutSweepClaimed(h.owner, now(), (l) => lines.push(l))).toBe(0);
    expect(lines).toEqual([]);
  }, 240_000);

  it('SS-PLAT-522 the check job retried the next morning: the window is the one before its 16:00', async () => {
    await tickTo(16, 5);
    const lastNight = now();
    await sendSweep();
    // The schedule queues the check at 16:00; it is not run until the next morning.
    await removeUnclaimed();
    const check = (await h.owner.send(STRIPE_PAYOUT_SWEEP_CHECK_QUEUE, {})) ?? '';
    await tickTo(16, 5);
    await runWaitingSweeps([await sendSweep()]);
    await tickTo(9, 0);
    const lines: Record<string, unknown>[] = [];
    await startStripePayoutSweepCheckWorker(h.owner, { log: (l) => lines.push(l) });
    for (
      let i = 0;
      i < 300 &&
      (await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_CHECK_QUEUE, check))?.state !== 'completed';
      i++
    ) {
      await h.tick(2_000);
    }
    expect((await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_CHECK_QUEUE, check))?.state).toBe(
      'completed',
    );
    expect(lines).toEqual([
      { level: 'warn', event: 'stripe.payout_sweep_unclaimed', day: day(lastNight), jobs: 1 },
    ]);
  }, 240_000);
});
