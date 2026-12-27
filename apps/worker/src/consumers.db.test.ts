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
 * SS-PLAT-518 (extended, T-0486 security review I2, DL-1732): every one of the nine consumers a
 *   fully configured worker starts completes its job with no stored output, so a failing pg-boss
 *   completion statement can only carry queue name and job ids (DL-1721).
 */
import { StripeClient } from '@ledgerforce/connector-stripe';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { randomUUID } from 'node:crypto';
import { approveBatch, previewBatch } from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { withTenant } from '@ledgerforce/db';
import {
  enqueue,
  HandlerRegistry,
  OUTBOX_DEAD_LETTER_QUEUE,
  OUTBOX_QUEUE,
  OUTBOX_PAYMENT_LINK_QUEUE,
  OUTBOX_RENDER_QUEUE,
  type OutboxHandler,
} from '@ledgerforce/outbox';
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
  new StripeClient({
    // Built from parts (no key-like literal); never sent anywhere that answers.
    secretKey: ['sk', 'test', 'dummy'].join('_'),
    mode: 'test',
    baseUrl: 'http://127.0.0.1:9',
  });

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
      // T-0501 review M3 (DL-1795): payment-link work has its own queue, consumed by every worker.
      'outbox.payment_link',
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
      'outbox.payment_link',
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

describe("SS-PLAT-518 every consumer completes with no stored output (pg-boss's completion statement carries none) [T-0486 review I2]", () => {
  it('SS-PLAT-518 one job on each of the ten queues of a fully configured worker (the payment-link queue since T-0501 review M3): all completed, output null', async () => {
    const topic = 'probe.t0486.i2';
    const failing = 'probe.t0486.i2.fails';
    const ok: OutboxHandler = { name: 'probe.t0486_i2_ok', topics: [topic], async handle() {} };
    const bad: OutboxHandler = {
      name: 'probe.t0486_i2_bad',
      topics: [failing],
      handle: () => Promise.reject(Object.assign(new Error('probe'), { retryable: false })),
    };
    const payoutClient = Object.assign(client(), {
      listPayouts: () => Promise.resolve([]),
    }) as StripeClient;
    const c = await config(
      {
        registry: new HandlerRegistry().register(ok).register(bad),
        renders: true,
        inbox: { kms: {} as Kms },
        stripeClient: payoutClient,
        payoutOwner: { tenantId: f.tenantId, companyId: f.companyId },
      },
      [],
      [],
    );
    const queues = await startWorkerConsumers(c);
    expect(queues).toHaveLength(10);
    const event = (t: string) =>
      withTenant(h.app, f.tenantId, (trx) =>
        enqueue(trx, c.boss, {
          companyId: f.companyId,
          topic: t,
          aggregateType: 'probe',
          aggregateId: f.companyId,
          payload: {},
        }),
      );
    // An approved billing batch of one customer, as the batch run job finds it.
    const profiles = await seedBillingCompany(f);
    await seedBillableCustomers(f, profiles, { count: 1, prefix: 'I2', billDate: '2026-11-01' });
    const approver = await f.addUser('approver');
    const batchId = (
      await f.inTenant((trx) =>
        previewBatch(trx, {
          companyId: f.companyId,
          periodFrom: '2026-11-01',
          periodTo: '2026-11-30',
          idempotencyKey: 'i2-nov',
        }),
      )
    ).batchId;
    await f.inTenant((trx) =>
      approveBatch(
        trx,
        { companyId: f.companyId, batchId, approvedBy: approver },
        { outbox: { publish: async () => {} } },
      ),
    );
    const delivered = await event(topic);
    const dead = await event(failing);
    const other = randomUUID();
    const sent: [string, string][] = [
      [OUTBOX_QUEUE, delivered],
      [
        OUTBOX_PAYMENT_LINK_QUEUE,
        (await h.owner.send(OUTBOX_PAYMENT_LINK_QUEUE, {
          tenantId: f.tenantId,
          eventId: delivered,
        })) ?? '',
      ],
      [
        OUTBOX_RENDER_QUEUE,
        (await h.owner.send(OUTBOX_RENDER_QUEUE, { tenantId: f.tenantId, eventId: delivered })) ??
          '',
      ],
      [
        'ar.batch.run',
        (await h.owner.send('ar.batch.run', {
          tenantId: f.tenantId,
          companyId: f.companyId,
          batchId,
        })) ?? '',
      ],
      ['ar.reminders.run', (await h.owner.send('ar.reminders.run', { tenantId: other })) ?? ''],
      [
        'security.notices.dispatch',
        (await h.owner.send('security.notices.dispatch', { tenantId: other })) ?? '',
      ],
      ['ap.inbox.poll', (await h.owner.send('ap.inbox.poll', { tenantId: other })) ?? ''],
      [
        STRIPE_REFUND_SWEEP_QUEUE,
        (await h.owner.send(STRIPE_REFUND_SWEEP_QUEUE, { tenantId: other })) ?? '',
      ],
      [STRIPE_PAYOUT_SWEEP_QUEUE, (await h.owner.send(STRIPE_PAYOUT_SWEEP_QUEUE, {})) ?? ''],
    ];
    const state = async (q: string, id: string) => h.owner.getJobById(q, id);
    const deadJob = async () =>
      (await h.owner.findJobs(OUTBOX_DEAD_LETTER_QUEUE)).find(
        (j) => (j.data as { eventId?: string } | null)?.eventId === dead,
      );
    const settled = async () =>
      (await Promise.all(sent.map(async ([q, id]) => (await state(q, id))?.state))).every(
        (s) => s === 'completed' || s === 'failed',
      ) && (await deadJob())?.state === 'completed';
    for (let i = 0; i < 300 && !(await settled()); i++) await h.clock.tick(2_000);
    const rows = await Promise.all(
      sent.map(async ([q, id]) => {
        const j = await state(q, id);
        return [q, j?.state ?? null, j?.output ?? null];
      }),
    );
    const d = await deadJob();
    rows.push([OUTBOX_DEAD_LETTER_QUEUE, d?.state ?? null, d?.output ?? null]);
    expect(rows).toEqual(
      [...sent.map(([q]) => q), OUTBOX_DEAD_LETTER_QUEUE].map((q) => [q, 'completed', null]),
    );
    expect(new Set(rows.map((r) => r[0]))).toEqual(new Set(queues));
  }, 120_000);
});
