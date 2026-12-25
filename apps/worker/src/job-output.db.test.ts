/**
 * T-0479 (T-0458 security review L5, DL-1688): no worker queue stores raw error text in
 * pgboss.job.output, a table without RLS. Every consumer that can fail is started on its real
 * queue, with a database (or, for the owner's fan-outs, a database URL) that fails with sentinel
 * text: a relation name with a UUID fragment and an amount. The stored output of the failed job
 * must name the error's class and code and none of the sentinel, its message or a `cause`.
 *
 * SS-PLAT-491. Real PostgreSQL; pg-boss through the outbox harness (TestClock: time moves only
 * through `clock.tick`, nothing sleeps). The consumer list is RQ-free: AC-1 in the T-0479 card.
 */
import { randomUUID } from 'node:crypto';
import { withTenant, type Database } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import {
  enqueue,
  HandlerRegistry,
  OUTBOX_DEAD_LETTER_QUEUE,
  OUTBOX_QUEUE,
  OUTBOX_RENDER_QUEUE,
  type OutboxHandler,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import type { Kms } from '@ledgerforce/shared/crypto';
import { StripeClient } from '@ledgerforce/connector-stripe';
import type {
  Kysely,
  KyselyPlugin,
  PluginTransformQueryArgs,
  PluginTransformResultArgs,
  QueryResult,
  RootOperationNode,
  UnknownRow,
} from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BATCH_RUN_QUEUE, startBatchWorker } from './batch-jobs.ts';
import {
  AR_REMINDERS_QUEUE,
  DAILY_FANOUT_QUEUE,
  installDailySchedules,
  startFanOutWorker,
  startReminderWorker,
} from './daily-jobs.ts';
import {
  INBOX_FANOUT_QUEUE,
  INBOX_POLL_QUEUE,
  installInboxPollSchedule,
  startInboxFanOutWorker,
  startInboxPollWorker,
} from './inbox-poll-jobs.ts';
import { startOutboxWorker } from './outbox-worker.ts';
import { installJobQueues } from './queue-admin.ts';
import {
  installSecurityNoticeSchedule,
  SECURITY_NOTICES_FANOUT_QUEUE,
  SECURITY_NOTICES_QUEUE,
  startSecurityNoticeFanOutWorker,
  startSecurityNoticeWorker,
} from './security-notices.ts';
import {
  installStripePayoutSweepSchedule,
  startStripePayoutSweepWorker,
  STRIPE_PAYOUT_SWEEP_QUEUE,
} from './stripe-payout-sweep.ts';
import {
  installStripeRefundSweepSchedule,
  startStripeRefundSweepFanOutWorker,
  startStripeRefundSweepWorker,
  STRIPE_REFUND_SWEEP_FANOUT_QUEUE,
  STRIPE_REFUND_SWEEP_QUEUE,
} from './stripe-refund-sweep.ts';
import { startSyncIssueWorker } from './sync-issue-worker.ts';

/** Raw text that must never reach pgboss.job.output. */
const RAW = 'zz_raw_t0479_0190aaaa_beef';
const AMOUNT = '123.45';

let f: LedgerFixture;
let h: OutboxHarness;
const running: PgBoss[] = [];

async function runtime(): Promise<PgBoss> {
  const b = await h.startRuntime();
  running.push(b);
  return b;
}

/** A database error with sentinel text, shaped like node-postgres's (name `error`, SQLSTATE). */
const dbError = () =>
  Object.assign(new Error(`relation "app.${RAW}" does not exist (amount ${AMOUNT})`), {
    name: 'error',
    code: '42P01',
  });

/** Fails every query whose compiled node mentions `trigger` (every query when null). */
class FailingQueries implements KyselyPlugin {
  readonly #trigger: string | null;
  constructor(trigger: string | null) {
    this.#trigger = trigger;
  }
  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    if (this.#trigger === null || JSON.stringify(args.node).includes(this.#trigger)) {
      throw dbError();
    }
    return args.node;
  }
  transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(args.result);
  }
}
const failingDb = (trigger: string | null = null): Kysely<Database> =>
  h.app.withPlugin(new FailingQueries(trigger));

/** An owner URL whose database does not exist: PostgreSQL itself names the sentinel (3D000). */
const missingDatabaseUrl = () => {
  const u = new URL(f.tdb.url('lf_migrator'));
  u.pathname = `/${RAW}`;
  return u.toString();
};

/** Ticks the harness clock until the job settles; each round trip is a real query, no sleep. */
async function settled(queue: string, id: string) {
  for (let i = 0; i < 600; i++) {
    const job = await h.owner.getJobById(queue, id);
    // `retry`: the attempt failed and pg-boss stored its output; later attempts are not needed.
    if (job && ['failed', 'completed', 'retry'].includes(job.state)) return job;
    await h.clock.tick(1_000);
  }
  throw new Error(`job ${id} on ${queue} did not settle`);
}

function expectSafe(output: unknown, code: string): void {
  const stored = JSON.stringify(output);
  expect(stored).toContain(code);
  for (const raw of [RAW, 'beef', AMOUNT, 'does not exist', '"cause"']) {
    expect(stored).not.toContain(raw);
  }
}

const tenantJob = () => ({ tenantId: f.tenantId });

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000047901');
  h = await createOutboxHarness(f.tdb);
  await installJobQueues(h.owner);
  await installDailySchedules(h.owner);
  await installSecurityNoticeSchedule(h.owner);
  await installInboxPollSchedule(h.owner);
  await installStripeRefundSweepSchedule(h.owner);
  await installStripePayoutSweepSchedule(h.owner);
}, 240_000);

afterEach(async () => {
  for (const b of running.splice(0)) await b.stop({ graceful: false });
});

afterAll(async () => {
  await (h as OutboxHarness | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

interface Case {
  readonly queue: string;
  /** Names a second case on the same queue. */
  readonly label?: string;
  readonly data: () => object;
  readonly code: string;
  readonly start: (w: PgBoss) => Promise<unknown>;
}

const dummyClient = () =>
  new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: 'http://127.0.0.1:9' });

const cases: Case[] = [
  {
    queue: AR_REMINDERS_QUEUE,
    data: tenantJob,
    code: '42P01',
    start: (w) =>
      startReminderWorker({ boss: w, db: failingDb(), outbox: { publish: async () => {} } }),
  },
  {
    queue: BATCH_RUN_QUEUE,
    data: () => ({ tenantId: f.tenantId, companyId: f.companyId, batchId: f.companyId }),
    code: '42P01',
    start: (w) =>
      startBatchWorker({ boss: w, db: failingDb(), outbox: { publish: async () => {} } }),
  },
  {
    queue: SECURITY_NOTICES_QUEUE,
    data: tenantJob,
    code: '42P01',
    start: (w) =>
      startSecurityNoticeWorker({
        boss: w,
        db: failingDb(),
        sender: { send: async () => ({ messageId: 'never' }) } as never,
      }),
  },
  {
    queue: INBOX_POLL_QUEUE,
    data: tenantJob,
    code: '42P01',
    start: (w) => startInboxPollWorker({ boss: w, db: failingDb(), deps: { kms: {} as Kms } }),
  },
  {
    queue: STRIPE_REFUND_SWEEP_QUEUE,
    data: tenantJob,
    code: '42P01',
    start: (w) =>
      startStripeRefundSweepWorker({
        boss: w,
        db: failingDb(),
        client: dummyClient(),
        outbox: { publish: async () => {} },
      }),
  },
  {
    queue: STRIPE_PAYOUT_SWEEP_QUEUE,
    data: () => ({}),
    code: '42P01',
    start: (w) => {
      const client = dummyClient();
      return startStripePayoutSweepWorker({
        boss: w,
        db: failingDb(),
        deps: {
          client: {
            // The listing fails with the sentinel text (the database is never reached).
            listPayouts: () => Promise.reject(dbError()),
            listPayoutBalanceTransactions: (id) => client.listPayoutBalanceTransactions(id),
            retrieveBalanceTransaction: (id) => client.retrieveBalanceTransaction(id),
          },
          mode: 'test',
          owner: { tenantId: f.tenantId, companyId: f.companyId },
          posting: {},
          log: () => {},
        },
      });
    },
  },
  {
    queue: OUTBOX_DEAD_LETTER_QUEUE,
    data: () => ({ tenantId: f.tenantId, eventId: f.companyId }),
    code: '42P01',
    start: (w) => startSyncIssueWorker({ boss: w, db: failingDb() }),
  },
  {
    // T-0479 security review I1: an error escaping the payout sweep's own catch (here the
    // completion log line, written after the sweep) reaches only the wrapper.
    queue: STRIPE_PAYOUT_SWEEP_QUEUE,
    label: 'error after the sweep',
    data: () => ({}),
    code: '42P01',
    start: (w) => {
      const client = dummyClient();
      return startStripePayoutSweepWorker({
        boss: w,
        db: h.app,
        deps: {
          client: {
            listPayouts: () => Promise.resolve([]),
            listPayoutBalanceTransactions: (id) => client.listPayoutBalanceTransactions(id),
            retrieveBalanceTransaction: (id) => client.retrieveBalanceTransaction(id),
          },
          mode: 'test',
          owner: { tenantId: f.tenantId, companyId: f.companyId },
          posting: {},
          log: (line) => {
            if (line['event'] === 'stripe.payout_sweep_done') throw dbError();
          },
        },
      });
    },
  },
  // The owner's fan-outs (lf_migrator in production): the tenant list read fails.
  {
    queue: DAILY_FANOUT_QUEUE,
    data: () => ({}),
    code: '3D000',
    start: (w) => startFanOutWorker(w, missingDatabaseUrl()),
  },
  {
    queue: SECURITY_NOTICES_FANOUT_QUEUE,
    data: () => ({}),
    code: '3D000',
    start: (w) => startSecurityNoticeFanOutWorker(w, missingDatabaseUrl()),
  },
  {
    queue: INBOX_FANOUT_QUEUE,
    data: () => ({}),
    code: '3D000',
    start: (w) => startInboxFanOutWorker(w, missingDatabaseUrl()),
  },
  {
    queue: STRIPE_REFUND_SWEEP_FANOUT_QUEUE,
    data: () => ({}),
    code: '3D000',
    start: (w) => startStripeRefundSweepFanOutWorker(w, missingDatabaseUrl()),
  },
];

describe('SS-PLAT-491 no worker queue stores raw error text in pgboss.job.output [T-0479]', () => {
  for (const c of cases) {
    it(`SS-PLAT-491 ${c.queue}${c.label ? ` (${c.label})` : ''}: the failed job stores class and code only`, async () => {
      const id = (await h.owner.send(c.queue, c.data(), { retryLimit: 0 })) ?? '';
      expect(id).not.toBe('');
      const w = await runtime();
      await c.start(w);
      const job = await settled(c.queue, id);
      expect(job.state).toBe('failed');
      expectSafe(job.output, c.code);
    }, 60_000);
  }

  for (const queue of [OUTBOX_QUEUE, OUTBOX_RENDER_QUEUE]) {
    it(`SS-PLAT-491 ${queue}: a delivery whose failure cannot be recorded stores class and code only`, async () => {
      const topic = `probe.t0479.${queue.replace(/\./g, '_')}`;
      const publisher = await runtime();
      const eventId = await withTenant(h.app, f.tenantId, (trx) =>
        enqueue(trx, publisher, {
          companyId: f.companyId,
          topic,
          aggregateType: 'probe',
          aggregateId: f.companyId,
          payload: {},
        }),
      );
      // A render job carries the same data on its own queue (enqueue routes by topic).
      const jobId =
        queue === OUTBOX_QUEUE
          ? eventId
          : ((await h.owner.send(queue, { tenantId: f.tenantId, eventId })) ?? '');
      const failing: OutboxHandler = {
        name: 'probe.t0479_failure',
        topics: [topic],
        async handle() {
          throw new Error(`handler text ${RAW}`);
        },
      };
      const w = await runtime();
      await startOutboxWorker({
        boss: w,
        // Delivery works; only recording the handler's failure fails (it escapes the worker).
        db: failingDb('outbox_delivery_failure'),
        registry: new HandlerRegistry().register(failing),
        queue,
      });
      const job = await settled(queue, jobId);
      expect(['failed', 'retry']).toContain(job.state);
      expectSafe(job.output, '42P01');
    }, 60_000);
  }
});

describe("SS-PLAT-518 pg-boss's own completion statement carries no handler data [T-0486]", () => {
  // T-0486 AC-3 (DL-1721): if pg-boss's completion statement itself fails, pg-boss stores that
  // database error as the job's output, and no wrapper can reach it. The risk is accepted because
  // the statement carries only pg-boss's queue name and job ids and the completion data, and the
  // completion data of every consumer is empty: a database error about that statement then holds
  // no tenant data. This pins the precondition.
  it('SS-PLAT-518 a reminder job and an outbox delivery complete with no stored output', async () => {
    const reminder =
      (await h.owner.send(AR_REMINDERS_QUEUE, { tenantId: randomUUID() }, { retryLimit: 0 })) ?? '';
    const w = await runtime();
    await startReminderWorker({ boss: w, db: h.app, outbox: { publish: async () => {} } });
    const topic = 'probe.t0486.completed';
    const eventId = await withTenant(h.app, f.tenantId, (trx) =>
      enqueue(trx, w, {
        companyId: f.companyId,
        topic,
        aggregateType: 'probe',
        aggregateId: f.companyId,
        payload: {},
      }),
    );
    const ok: OutboxHandler = { name: 'probe.t0486_ok', topics: [topic], async handle() {} };
    await startOutboxWorker({ boss: w, db: h.app, registry: new HandlerRegistry().register(ok) });
    const jobs = [
      await settled(AR_REMINDERS_QUEUE, reminder),
      await settled(OUTBOX_QUEUE, eventId),
    ];
    expect(jobs.map((j) => [j.state, j.output ?? null])).toEqual([
      ['completed', null],
      ['completed', null],
    ]);
  }, 60_000);
});
