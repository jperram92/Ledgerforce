/**
 * T-0486 AC-4 (T-0479 security review, "not checked"; DL-1720): the worker's start-up wiring.
 * `startWorkerConsumers` is what main.ts calls; for each configuration it must start exactly the
 * consumers that configuration can serve. Real PostgreSQL; pg-boss through the outbox harness
 * (TestClock, nothing sleeps).
 *
 * SS-PLAT-519: a bare worker (no renderer, KMS, Stripe key or payout owner) consumes the outbox,
 *   batches, reminders, security notices and dead letters, warns about the rest, and leaves the
 *   Stripe sweep jobs waiting; a fully configured worker also consumes renders, the bills inbox and
 *   both Stripe sweeps; the key without the payout owner consumes the refund sweep only.
 */
import { StripeClient } from '@ledgerforce/connector-stripe';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { HandlerRegistry } from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import type { Kms } from '@ledgerforce/shared/crypto';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerConsumers, type WorkerConsumerConfig } from './consumers.ts';
import { installInboxPollSchedule } from './inbox-poll-jobs.ts';
import { installJobQueues } from './queue-admin.ts';
import {
  installStripePayoutSweepSchedule,
  STRIPE_PAYOUT_SWEEP_QUEUE,
} from './stripe-payout-sweep.ts';
import {
  installStripeRefundSweepSchedule,
  STRIPE_REFUND_SWEEP_QUEUE,
} from './stripe-refund-sweep.ts';

let f: LedgerFixture;
let h: OutboxHarness;
const running: PgBoss[] = [];

async function config(
  over: Partial<WorkerConsumerConfig>,
  lines: Record<string, unknown>[],
  warnings: string[],
): Promise<WorkerConsumerConfig> {
  const boss = await h.startRuntime();
  running.push(boss);
  return {
    boss,
    db: h.app,
    registry: new HandlerRegistry(),
    documentOutbox: { publish: async () => {} },
    posting: {},
    renders: false,
    sender: null,
    inbox: null,
    stripeClient: null,
    payoutOwner: null,
    log: (l) => lines.push(l),
    warn: (m) => warnings.push(m),
    ...over,
  };
}

const client = () =>
  new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: 'http://127.0.0.1:9' });

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000048602');
  h = await createOutboxHarness(f.tdb);
  await installJobQueues(h.owner);
  await installInboxPollSchedule(h.owner);
  await installStripeRefundSweepSchedule(h.owner);
  await installStripePayoutSweepSchedule(h.owner);
}, 240_000);

afterEach(async () => {
  for (const b of running.splice(0)) await b.stop({ graceful: false });
  for (const q of [STRIPE_REFUND_SWEEP_QUEUE, STRIPE_PAYOUT_SWEEP_QUEUE]) {
    for (const j of await h.owner.findJobs(q, { queued: true })) await h.owner.cancel(q, j.id);
  }
});

afterAll(async () => {
  await (h as OutboxHarness | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-519 the worker starts the consumers its configuration can serve [T-0486]', () => {
  it('SS-PLAT-519 a bare worker: core consumers only, warnings for the rest, Stripe sweep jobs left waiting', async () => {
    const lines: Record<string, unknown>[] = [];
    const warnings: string[] = [];
    const queues = await startWorkerConsumers(await config({}, lines, warnings));
    expect(queues).toEqual([
      'outbox.deliver',
      'ar.batch.run',
      'ar.reminders.run',
      'security.notices.dispatch',
      'outbox.deliver.dead',
    ]);
    expect(warnings).toEqual([
      'LF_KMS_PROVIDER not set: bills mailboxes are not polled',
      'LF_STRIPE_SECRET_KEY or LF_STRIPE_PAYOUT_TENANT_ID / LF_STRIPE_PAYOUT_COMPANY_ID not set: Stripe payouts are not swept nightly',
    ]);
    expect(lines.map((l) => l['event'])).toEqual([
      'stripe.refund_sweep_not_configured',
      'stripe.payout_sweep_not_configured',
    ]);
    // Nothing takes the sweep jobs.
    const refund = (await h.owner.send(STRIPE_REFUND_SWEEP_QUEUE, { tenantId: f.tenantId })) ?? '';
    const payout = (await h.owner.send(STRIPE_PAYOUT_SWEEP_QUEUE, {})) ?? '';
    for (let i = 0; i < 10; i++) await h.clock.tick(2_000);
    expect((await h.owner.getJobById(STRIPE_REFUND_SWEEP_QUEUE, refund))?.state).toBe('created');
    expect((await h.owner.getJobById(STRIPE_PAYOUT_SWEEP_QUEUE, payout))?.state).toBe('created');
  }, 60_000);

  it('SS-PLAT-519 a fully configured worker also consumes renders, the bills inbox and both Stripe sweeps', async () => {
    const lines: Record<string, unknown>[] = [];
    const warnings: string[] = [];
    const queues = await startWorkerConsumers(
      await config(
        {
          renders: true,
          inbox: { kms: {} as Kms },
          stripeClient: client(),
          payoutOwner: { tenantId: f.tenantId, companyId: f.companyId },
        },
        lines,
        warnings,
      ),
    );
    expect(queues).toEqual([
      'outbox.deliver',
      'outbox.render',
      'ar.batch.run',
      'ar.reminders.run',
      'security.notices.dispatch',
      'ap.inbox.poll',
      'stripe.refunds.sweep',
      'stripe.payouts.sweep',
      'outbox.deliver.dead',
    ]);
    expect(warnings).toEqual([]);
    expect(lines).toEqual([]);
  }, 60_000);

  it('SS-PLAT-519 the Stripe key without the payout owner consumes the refund sweep only', async () => {
    const lines: Record<string, unknown>[] = [];
    const warnings: string[] = [];
    const queues = await startWorkerConsumers(
      await config({ stripeClient: client() }, lines, warnings),
    );
    expect(queues).toContain('stripe.refunds.sweep');
    expect(queues).not.toContain('stripe.payouts.sweep');
    expect(lines.map((l) => l['event'])).toEqual(['stripe.payout_sweep_not_configured']);
  }, 60_000);
});
