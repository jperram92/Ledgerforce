/**
 * T-0486 (T-0479/T-0480 follow-up, DL-1719): a worker without the Stripe key or the payout owner
 * must not take the nightly payout sweep job from one that has them, and a deployment whose only
 * worker lacks them must still leave no failed or stuck job. Real PostgreSQL; pg-boss through the
 * outbox harness (TestClock: time moves only through the harness's `tick` and `jump`, nothing sleeps). Both
 * "processes" start the consumer as main.ts does (`startStripePayoutSweepConsumer`).
 *
 * SS-PLAT-516: one unconfigured and one configured worker; every payout sweep job is run by the
 *   configured worker.
 * SS-PLAT-442 (amended by T-0486): a single unconfigured worker takes no job; the scheduled job
 *   waits (never failed) and the queue's retention removes it 20 to 44 h after it was sent.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  installStripePayoutSweepSchedule,
  startStripePayoutSweepConsumer,
  STRIPE_PAYOUT_SWEEP_QUEUE,
  STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS,
  type StripePayoutSweepDeps,
} from './stripe-payout-sweep.ts';

let f: LedgerFixture;
let h: OutboxHarness;
const running: PgBoss[] = [];

async function runtime(): Promise<PgBoss> {
  const b = await h.startRuntime();
  running.push(b);
  return b;
}

/** A configured sweep whose Stripe listing is empty: it runs, posts nothing, logs `done`. */
const configured = (log: (l: Record<string, unknown>) => void): StripePayoutSweepDeps => ({
  client: {
    listPayouts: () => Promise.resolve([]),
    listPayoutBalanceTransactions: () => Promise.reject(new Error('not called')),
    retrieveBalanceTransaction: () => Promise.reject(new Error('not called')),
  },
  mode: 'test',
  owner: { tenantId: f.tenantId, companyId: f.companyId },
  posting: {},
  log,
});

const states = async (ids: string[]) =>
  Promise.all(
    ids.map(async (id) => (await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_QUEUE, id))?.state ?? null),
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000048601');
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

describe('SS-PLAT-516 an unconfigured worker takes no payout sweep job from a configured one [T-0486]', () => {
  it('SS-PLAT-516 twelve sweep jobs, one unconfigured and one configured worker: the configured worker runs all twelve', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i++)
      ids.push((await h.owner.send(STRIPE_PAYOUT_SWEEP_QUEUE, {})) ?? '');
    const unconfiguredLines: Record<string, unknown>[] = [];
    const done: Record<string, unknown>[] = [];
    // The unconfigured process starts first, so it is the first to poll.
    await startStripePayoutSweepConsumer({
      boss: await runtime(),
      db: h.app,
      deps: null,
      log: (l) => unconfiguredLines.push(l),
    });
    await startStripePayoutSweepConsumer({
      boss: await runtime(),
      db: h.app,
      deps: configured((l) => {
        if (l['event'] === 'stripe.payout_sweep_done') done.push(l);
      }),
      log: () => {},
    });
    for (let i = 0; i < 300 && (await states(ids)).some((s) => s !== 'completed'); i++) {
      await h.tick(2_000);
    }
    expect(await states(ids)).toEqual(ids.map(() => 'completed'));
    expect(done).toHaveLength(12);
    expect(unconfiguredLines.filter((l) => typeof l['jobs'] === 'number')).toEqual([]);
  }, 120_000);
});

describe('SS-PLAT-442 a single unconfigured worker leaves no failed or stuck payout sweep job [T-0448, T-0486]', () => {
  it('SS-PLAT-442 the job waits, unfailed, and the queue retention removes it 20 to 44 h after it was sent', async () => {
    const lines: Record<string, unknown>[] = [];
    // As the schedule sends it: no options, the queue's policy applies.
    const id = (await h.owner.send(STRIPE_PAYOUT_SWEEP_QUEUE, {})) ?? '';
    expect(id).not.toBe('');
    await startStripePayoutSweepConsumer({
      boss: await runtime(),
      db: h.app,
      deps: null,
      log: (l) => lines.push(l),
    });
    for (let i = 0; i < 10; i++) await h.tick(2_000);
    expect((await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_QUEUE, id))?.state).toBe('created');
    expect(lines).toEqual([
      {
        level: 'warn',
        event: 'stripe.payout_sweep_not_configured',
        retentionSeconds: STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS,
      },
    ]);
    // pg-boss maintains a queue at most once a day (DL-1692): maintenance now; past the 20 h
    // retention the job is still waiting, and the next day's maintenance removes it.
    await h.owner.supervise(STRIPE_PAYOUT_SWEEP_QUEUE);
    // T-0502 (DL-1758): hours pass at once (jump), not one 2 s poll at a time.
    await h.jump(STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS * 1000 + 1_000);
    // The worker polls again at the new time and still takes nothing.
    for (let i = 0; i < 3; i++) await h.tick(2_000);
    await h.owner.supervise(STRIPE_PAYOUT_SWEEP_QUEUE);
    expect((await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_QUEUE, id))?.state).toBe('created');
    await h.jump(4 * 3600 * 1000);
    // The worker polls again at the new time and still takes nothing.
    for (let i = 0; i < 3; i++) await h.tick(2_000);
    await h.owner.supervise(STRIPE_PAYOUT_SWEEP_QUEUE);
    expect(await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_QUEUE, id)).toBeNull();
    const left = await f.admin.query<{ state: string }>(
      `SELECT state::text AS state FROM pgboss.job WHERE name = $1`,
      [STRIPE_PAYOUT_SWEEP_QUEUE],
    );
    expect(left.rows.filter((r) => r.state !== 'completed' && r.state !== 'cancelled')).toEqual([]);
  }, 120_000);

  it('SS-PLAT-442 the owner sets the queue retention on an existing queue too (install is idempotent)', async () => {
    await h.owner.updateQueue(STRIPE_PAYOUT_SWEEP_QUEUE, { retentionSeconds: 14 * 86_400 });
    await installStripePayoutSweepSchedule(h.owner);
    expect((await h.owner.getQueue(STRIPE_PAYOUT_SWEEP_QUEUE))?.retentionSeconds).toBe(
      STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS,
    );
  });
});
