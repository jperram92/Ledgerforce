/**
 * T-0480 (T-0458 security review L1, DL-1689): a worker without the Stripe key must not take the
 * nightly refund sweep jobs from a worker that has it, and a deployment whose only worker has no
 * key must still leave no failed or stuck jobs. Real PostgreSQL; pg-boss through the outbox
 * harness (TestClock: time moves only through `clock.tick`, nothing sleeps). Both "processes" start
 * the consumer exactly as main.ts does (`startStripeRefundSweepConsumer`).
 *
 * SS-PLAT-493: one keyless and one keyed worker on the queue; every tenant job is swept by the
 *   keyed worker and none is completed unswept.
 * SS-PLAT-461 (amended by T-0480): a single keyless worker takes no job; the fan-out's job waits
 *   (never failed) and pg-boss's retention removes it before the next night's fan-out.
 */
import { randomUUID } from 'node:crypto';
import { StripeClient } from '@ledgerforce/connector-stripe';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import type {
  KyselyPlugin,
  PluginTransformQueryArgs,
  PluginTransformResultArgs,
  QueryResult,
  RootOperationNode,
  UnknownRow,
} from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  fanOutStripeRefundSweep,
  installStripeRefundSweepSchedule,
  startStripeRefundSweepConsumer,
  STRIPE_REFUND_SWEEP_QUEUE,
} from './stripe-refund-sweep.ts';

let f: LedgerFixture;
let h: OutboxHarness;
const running: PgBoss[] = [];

async function runtime(): Promise<PgBoss> {
  const b = await h.startRuntime();
  running.push(b);
  return b;
}

/** Counts the sweep's planning query (one `app.company` read per tenant job it runs). */
class CountPlanning implements KyselyPlugin {
  count = 0;
  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    if (JSON.stringify(args.node).includes('"company"')) this.count += 1;
    return args.node;
  }
  transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(args.result);
  }
}

const client = () =>
  new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: 'http://127.0.0.1:9' });
const noOutbox = {
  publish: async () => {
    throw new Error('nothing may be published');
  },
};

const states = async (ids: string[]) =>
  Promise.all(
    ids.map(async (id) => (await h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, id))?.state ?? null),
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000048001');
  h = await createOutboxHarness(f.tdb);
  await installStripeRefundSweepSchedule(h.owner);
}, 240_000);

afterEach(async () => {
  for (const b of running.splice(0)) await b.stop({ graceful: false });
  for (const j of await h.owner.findJobs(STRIPE_REFUND_SWEEP_QUEUE, { queued: true }))
    await h.owner.cancel(STRIPE_REFUND_SWEEP_QUEUE, j.id);
});

afterAll(async () => {
  await (h as OutboxHarness | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-493 a keyless worker takes no refund sweep job from a keyed one [T-0480]', () => {
  it('SS-PLAT-493 twelve tenant jobs, one keyless and one keyed worker: the keyed worker sweeps all twelve', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      ids.push((await h.owner.send(STRIPE_REFUND_SWEEP_QUEUE, { tenantId: randomUUID() })) ?? '');
    }
    const keylessLines: Record<string, unknown>[] = [];
    const planning = new CountPlanning();
    // The keyless process starts first, so it is the first to poll.
    await startStripeRefundSweepConsumer({
      boss: await runtime(),
      db: h.app,
      client: null,
      outbox: noOutbox,
      log: (l) => keylessLines.push(l),
    });
    await startStripeRefundSweepConsumer({
      boss: await runtime(),
      db: h.app.withPlugin(planning),
      client: client(),
      outbox: noOutbox,
      log: () => {},
    });
    for (let i = 0; i < 300 && (await states(ids)).some((s) => s !== 'completed'); i++) {
      await h.clock.tick(2_000);
    }
    expect(await states(ids)).toEqual(ids.map(() => 'completed'));
    // Every job was swept by the keyed worker; none was completed unswept by the keyless one.
    expect(planning.count).toBe(12);
    expect(keylessLines.filter((l) => typeof l['jobs'] === 'number')).toEqual([]);
  }, 120_000);
});

describe('SS-PLAT-461 a single keyless worker leaves no failed or stuck sweep job [T-0459, T-0480]', () => {
  it('SS-PLAT-461 the fan-out job waits, unfailed, and retention removes it before the next fan-out', async () => {
    const lines: Record<string, unknown>[] = [];
    const sent = await fanOutStripeRefundSweep(
      h.owner,
      f.tdb.url('lf_migrator'),
      new Date(h.clock.now()),
    );
    expect(sent.tenants).toContain(f.tenantId);
    const [id = ''] = (await h.owner.findJobs(STRIPE_REFUND_SWEEP_QUEUE, { queued: true })).map(
      (j) => j.id,
    );
    expect(id).not.toBe('');
    await startStripeRefundSweepConsumer({
      boss: await runtime(),
      db: h.app,
      client: null,
      outbox: noOutbox,
      log: (l) => lines.push(l),
    });
    // Polls go by: the keyless worker takes nothing and nothing fails.
    for (let i = 0; i < 10; i++) await h.clock.tick(2_000);
    expect((await h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, id))?.state).toBe('created');
    expect(lines).toEqual([
      expect.objectContaining({ level: 'warn', event: 'stripe.refund_sweep_not_configured' }),
    ]);
    // Past the job's retention (before the next night's fan-out), maintenance removes it.
    await h.clock.tick(20 * 3600 * 1000 + 1_000);
    await h.owner.supervise(STRIPE_REFUND_SWEEP_QUEUE);
    expect(await h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, id)).toBeNull();
    // Nothing waits, nothing failed (the queue's stored counts are refreshed later; read the jobs).
    const left = await f.admin.query<{ state: string }>(
      `SELECT state::text AS state FROM pgboss.job WHERE name = $1`,
      [STRIPE_REFUND_SWEEP_QUEUE],
    );
    expect(left.rows.filter((r) => r.state !== 'completed' && r.state !== 'cancelled')).toEqual([]);
  }, 120_000);
});
