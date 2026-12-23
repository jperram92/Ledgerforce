/**
 * T-0459 (T-0402 security review I2, DL-1623, DL-1632, DL-1652): the nightly Stripe refund sweep
 * on deployments without Stripe, and its planning errors. Real PostgreSQL; pg-boss through the
 * outbox harness (TestClock, no sleeps); assertions on the stored pg-boss job and captured log.
 *
 * SS-PLAT-461: without LF_STRIPE_SECRET_KEY the worker consumes `stripe.refunds.sweep` jobs as a
 *   logged no-op (`stripe.refund_sweep_not_configured`, one line per batch): the job completes and
 *   nothing is read, reported or sent.
 * SS-PLAT-462: a database error while planning the sweep (the candidate queries) fails the job
 *   with class and code only: pgboss.job.output (pg-boss tables have no RLS) holds no raw database
 *   text and no `cause`.
 */
import { StripeClient } from '@ledgerforce/connector-stripe';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import {
  OperationNodeTransformer,
  type IdentifierNode,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryResult,
  type RootOperationNode,
  type UnknownRow,
} from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  installStripeRefundSweepSchedule,
  startStripeRefundSweepNoopWorker,
  startStripeRefundSweepWorker,
  STRIPE_REFUND_SWEEP_QUEUE,
} from './stripe-refund-sweep.ts';

/** Raw text that must never reach the job output: a table name carrying a UUID fragment. */
const RAW = 'zz_raw_db_text_0190aaaa_beef';

let f: LedgerFixture;
let h: OutboxHarness;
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

/** Renames `app.company` in every query, so PostgreSQL itself raises "relation … does not exist". */
class MissingCompanyTable implements KyselyPlugin {
  private readonly rename: OperationNodeTransformer;
  constructor(renamed: () => void) {
    this.rename = new (class extends OperationNodeTransformer {
      protected override transformIdentifier(node: IdentifierNode): IdentifierNode {
        if (node.name !== 'company') return super.transformIdentifier(node);
        renamed();
        return { ...node, name: RAW };
      }
    })();
  }
  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    return this.rename.transformNode(args.node);
  }
  transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(args.result);
  }
}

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
  f = await createLedgerFixture('01900000-0000-7000-8000-000000045901');
  h = await createOutboxHarness(f.tdb);
  await installStripeRefundSweepSchedule(h.owner);
}, 240_000);

afterEach(async () => {
  for (const b of running.splice(0)) await b.stop({ graceful: false });
});

afterAll(async () => {
  await (h as OutboxHarness | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-461 an unconfigured worker consumes the refund sweep jobs as a logged no-op [T-0459]', () => {
  it('SS-PLAT-461 the tenant job completes, one line per batch is logged, nothing is reported', async () => {
    const before = await tenantEvents();
    const jobId = (await h.owner.send(STRIPE_REFUND_SWEEP_QUEUE, { tenantId: f.tenantId })) ?? '';
    expect(jobId).not.toBe('');
    const w = await runtime();
    const lines: Record<string, unknown>[] = [];
    let seen: () => void = () => {};
    const logged = new Promise<void>((r) => {
      seen = r;
    });
    await startStripeRefundSweepNoopWorker({
      boss: w,
      log: (l) => {
        lines.push(l);
        seen();
      },
    });
    await logged;
    // A graceful stop waits for the running batch, so its completion is recorded when it returns.
    await stop(w);
    expect(lines).toEqual([
      { level: 'warn', event: 'stripe.refund_sweep_not_configured', jobs: 1 },
    ]);
    const job = await h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, jobId);
    expect(job?.state).toBe('completed');
    expect(await tenantEvents()).toBe(before);
  });
});

describe('SS-PLAT-462 a planning error stores no raw database text in pgboss.job.output [T-0459]', () => {
  it('SS-PLAT-462 the job fails with class and code; no raw text, no UUID fragment, no cause', async () => {
    const jobId =
      (await h.owner.send(
        STRIPE_REFUND_SWEEP_QUEUE,
        { tenantId: f.tenantId },
        { retryLimit: 0 },
      )) ?? '';
    expect(jobId).not.toBe('');
    const w = await runtime();
    let calls = 0;
    // Never reached: the planning queries fail first. Any call would count (and fail the test).
    const client = new Proxy(new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test' }), {
      get(target, prop, receiver) {
        calls += 1;
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    let planned: () => void = () => {};
    const planning = new Promise<void>((r) => {
      planned = r;
    });
    await startStripeRefundSweepWorker({
      boss: w,
      db: h.app.withPlugin(new MissingCompanyTable(() => planned())),
      client,
      outbox: {
        publish: async () => {
          throw new Error('nothing may be published');
        },
      },
    });
    await planning;
    // A graceful stop waits for the running job, so its failure is recorded when it returns.
    await stop(w);
    const job = await h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, jobId);
    expect(job?.state).toBe('failed');
    const stored = JSON.stringify(job?.output);
    expect(stored).toMatch(
      /stripe refund sweep: planning the sweep failed \([A-Za-z][A-Za-z0-9_]* 42P01\); the job is retried/,
    );
    expect(stored).not.toContain('zz_raw_db_text');
    expect(stored).not.toContain('beef');
    expect(stored).not.toContain('does not exist');
    expect(stored).not.toContain('"cause"');
    expect(calls).toBe(0);
  });
});
