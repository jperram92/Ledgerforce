/**
 * T-0480 (T-0458 security review L1, DL-1689): a worker without the Stripe key must not take the
 * nightly refund sweep jobs from a worker that has it, and a deployment whose only worker has no
 * key must still leave no failed or stuck jobs. Real PostgreSQL; pg-boss through the outbox
 * harness (TestClock: time moves only through the harness's `tick` and `jump`, nothing sleeps). Both "processes" start
 * the consumer exactly as main.ts does (`startStripeRefundSweepConsumer`).
 *
 * SS-PLAT-493: one keyless and one keyed worker on the queue; every tenant job is swept by the
 *   keyed worker and none is completed unswept.
 * SS-PLAT-461 (amended by T-0480): a single keyless worker takes no job; the fan-out's job waits
 *   (never failed) and pg-boss's retention removes it 20 to 44 h after it was sent (pg-boss
 *   maintains a queue at most once a day; DL-1692).
 * SS-PLAT-494: the nightly fan-out logs one warn line with the number of the previous night's jobs
 *   that were never claimed (still waiting or removed by retention); no line when there are none.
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
import { activeTenantIds, jobId } from './daily-jobs.ts';
import {
  fanOutStripeRefundSweep,
  installStripeRefundSweepSchedule,
  startStripeRefundSweepConsumer,
  STRIPE_REFUND_SWEEP_QUEUE,
  STRIPE_REFUND_SWEEP_RETENTION_SECONDS,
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

const tenantEvents = async () =>
  Number(
    (
      await f.admin.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM app.outbox_event WHERE tenant_id = $1`,
        [f.tenantId],
      )
    ).rows[0]?.n,
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000048001');
  h = await createOutboxHarness(f.tdb);
  await installStripeRefundSweepSchedule(h.owner);
}, 240_000);

afterEach(async () => {
  // T-0502 (DL-1758): a test that timed out mid-move finishes it before anything else runs.
  await h.idle();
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
      await h.tick(2_000);
    }
    expect(await states(ids)).toEqual(ids.map(() => 'completed'));
    // Every job was swept by the keyed worker; none was completed unswept by the keyless one.
    expect(planning.count).toBe(12);
    expect(keylessLines.filter((l) => typeof l['jobs'] === 'number')).toEqual([]);
  }, 120_000);
});

describe('SS-PLAT-461 a single keyless worker leaves no failed or stuck sweep job [T-0459, T-0480]', () => {
  it('SS-PLAT-461 the fan-out job waits, unfailed, and retention removes it 20 to 44 h after it was sent', async () => {
    const before = await tenantEvents();
    const lines: Record<string, unknown>[] = [];
    const now = new Date(h.clock.now());
    const sent = await fanOutStripeRefundSweep(h.owner, f.tdb.url('lf_migrator'), now, () => {});
    expect(sent.tenants).toContain(f.tenantId);
    const id = jobId(STRIPE_REFUND_SWEEP_QUEUE, f.tenantId, now.toISOString().slice(0, 10));
    expect((await h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, id))?.state).toBe('created');
    await startStripeRefundSweepConsumer({
      boss: await runtime(),
      db: h.app,
      client: null,
      outbox: noOutbox,
      log: (l) => lines.push(l),
    });
    // Polls go by: the keyless worker takes nothing and nothing fails.
    for (let i = 0; i < 10; i++) await h.tick(2_000);
    expect((await h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, id))?.state).toBe('created');
    expect(lines).toEqual([
      {
        level: 'warn',
        event: 'stripe.refund_sweep_not_configured',
        retentionSeconds: STRIPE_REFUND_SWEEP_RETENTION_SECONDS,
      },
    ]);
    // pg-boss maintains a queue at most once a day (security review L1): maintenance now, then
    // past the 20 h retention the job is still there, waiting and not failed ...
    await h.owner.supervise(STRIPE_REFUND_SWEEP_QUEUE);
    // T-0502 (DL-1758): hours pass at once (jump), not one 2 s poll at a time.
    await h.jump(STRIPE_REFUND_SWEEP_RETENTION_SECONDS * 1000 + 1_000);
    // The worker polls again at the new time and still takes nothing.
    for (let i = 0; i < 3; i++) await h.tick(2_000);
    await h.owner.supervise(STRIPE_REFUND_SWEEP_QUEUE);
    expect((await h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, id))?.state).toBe('created');
    // ... and the next day's maintenance removes it.
    await h.jump(4 * 3600 * 1000);
    // The worker polls again at the new time and still takes nothing.
    for (let i = 0; i < 3; i++) await h.tick(2_000);
    await h.owner.supervise(STRIPE_REFUND_SWEEP_QUEUE);
    expect(await h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, id)).toBeNull();
    // Nothing waits, nothing failed (the queue's stored counts are refreshed later; read the jobs).
    const left = await f.admin.query<{ state: string }>(
      `SELECT state::text AS state FROM pgboss.job WHERE name = $1`,
      [STRIPE_REFUND_SWEEP_QUEUE],
    );
    expect(left.rows.filter((r) => r.state !== 'completed' && r.state !== 'cancelled')).toEqual([]);
    // Nothing was reported for the tenant.
    expect(await tenantEvents()).toBe(before);
  }, 120_000);
});

describe("SS-PLAT-494 the nightly fan-out counts the previous night's unclaimed sweep jobs [T-0480]", () => {
  it('SS-PLAT-494 no line after a night whose jobs ran; one warn line with the count after a night whose jobs waited, and after one whose jobs retention removed', async () => {
    const url = f.tdb.url('lf_migrator');
    const tenants = await activeTenantIds(url);
    expect(tenants).toContain(f.tenantId);
    const dayOf = (d: Date) => d.toISOString().slice(0, 10);
    const ids = (day: string) => tenants.map((t) => jobId(STRIPE_REFUND_SWEEP_QUEUE, t, day));
    const unclaimedLines = (lines: Record<string, unknown>[]) =>
      lines.filter((l) => l['event'] === 'stripe.refund_sweep_unclaimed');
    // The previous night's jobs ran (completed by a keyed worker).
    const a = new Date(h.clock.now());
    const prev = dayOf(new Date(a.getTime() - 86_400_000));
    for (const id of ids(prev)) {
      await h.owner.send(STRIPE_REFUND_SWEEP_QUEUE, { tenantId: f.tenantId }, { id });
    }
    await h.owner.complete(STRIPE_REFUND_SWEEP_QUEUE, ids(prev), undefined, {
      includeQueued: true,
    });
    const nightA: Record<string, unknown>[] = [];
    await fanOutStripeRefundSweep(h.owner, url, a, (l) => nightA.push(l));
    expect(unclaimedLines(nightA)).toEqual([]);
    // Nobody claims night A's jobs; the next night counts them, still waiting.
    await h.jump(86_400_000);
    const b = new Date(h.clock.now());
    expect(
      (
        await Promise.all(
          ids(dayOf(a)).map((id) => h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, id)),
        )
      ).map((j) => j?.state),
    ).toEqual(tenants.map(() => 'created'));
    const nightB: Record<string, unknown>[] = [];
    const sentB = await fanOutStripeRefundSweep(h.owner, url, b, (l) => nightB.push(l));
    expect(sentB.unclaimed).toBe(tenants.length);
    expect(unclaimedLines(nightB)).toEqual([
      {
        level: 'warn',
        event: 'stripe.refund_sweep_unclaimed',
        day: dayOf(a),
        jobs: tenants.length,
      },
    ]);
    // Night B's jobs are removed by retention before night C: still counted.
    await h.jump(STRIPE_REFUND_SWEEP_RETENTION_SECONDS * 1000 + 1_000);
    await h.owner.supervise(STRIPE_REFUND_SWEEP_QUEUE);
    for (const id of ids(dayOf(b))) {
      expect(await h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, id)).toBeNull();
    }
    await h.jump(86_400_000 - STRIPE_REFUND_SWEEP_RETENTION_SECONDS * 1000 - 1_000);
    const nightC: Record<string, unknown>[] = [];
    await fanOutStripeRefundSweep(h.owner, url, new Date(h.clock.now()), (l) => nightC.push(l));
    expect(unclaimedLines(nightC)).toEqual([
      {
        level: 'warn',
        event: 'stripe.refund_sweep_unclaimed',
        day: dayOf(b),
        jobs: tenants.length,
      },
    ]);
    // The lines hold a count and a day only.
    for (const l of [...nightB, ...nightC])
      expect(Object.keys(l).sort()).toEqual(['day', 'event', 'jobs', 'level']);
  }, 120_000);
});
