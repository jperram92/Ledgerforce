/**
 * The nightly Stripe payout catch-up sweep as a job (T-0402, ADR-0142, DL-1566; SS-PLAT-409,
 * SS-PLAT-406). Real PostgreSQL; pg-boss through the outbox harness (no sleeps); Stripe is the
 * local stub replaying the documented failure/sweep fixture (GET only).
 *
 * - The owner-side scheduler installs one nightly UTC schedule for `stripe.payouts.sweep`,
 *   idempotently (the deployment has one payout owner, so there is no per-tenant fan-out).
 * - The worker job (lf_app) sweeps the configured owner's company: the missed paid payout posts
 *   once; a re-run posts nothing; a Stripe error fails the job so pg-boss retries it.
 * - The worker reads the payout owner from the same variables as the API.
 */
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  setStripeSettings,
  StripeClient,
  StripeConfigError,
  stripePayoutOwnerFromEnv,
} from '@ledgerforce/connector-stripe';
import {
  loadCassette,
  PAYOUT_FAILURE_SWEEP_FIXTURE,
  startRecordedStripe,
  type RecordedStripe,
} from '@ledgerforce/connector-stripe/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  installStripePayoutSweepSchedule,
  runStripePayoutSweep,
  STRIPE_PAYOUT_SWEEP_CRON,
  STRIPE_PAYOUT_SWEEP_QUEUE,
} from './stripe-payout-sweep.ts';

let f: LedgerFixture;
let h: OutboxHarness;
let stub: RecordedStripe;
let client: StripeClient;

beforeAll(async () => {
  stub = await startRecordedStripe(loadCassette(PAYOUT_FAILURE_SWEEP_FIXTURE));
  client = new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url });
  f = await createLedgerFixture('01900000-0000-7000-8000-000000040203');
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

afterAll(async () => {
  await (h as OutboxHarness | undefined)?.close();
  await (stub as RecordedStripe | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-409 the payout sweep is scheduled nightly and runs as a job [T-0402]', () => {
  it('SS-PLAT-409 the owner installs one nightly UTC schedule and the queue, idempotently', async () => {
    await installStripePayoutSweepSchedule(h.owner);
    await installStripePayoutSweepSchedule(h.owner);
    const schedules = await h.owner.getSchedules();
    expect(schedules.filter((s) => s.name === STRIPE_PAYOUT_SWEEP_QUEUE)).toEqual([
      expect.objectContaining({ cron: STRIPE_PAYOUT_SWEEP_CRON, timezone: 'UTC' }),
    ]);
    expect(STRIPE_PAYOUT_SWEEP_CRON).toBe('5 16 * * *');
    expect(await h.owner.getQueue(STRIPE_PAYOUT_SWEEP_QUEUE)).toBeTruthy();
  });

  it('SS-PLAT-406 the job sweeps the configured company: the missed payout posts once, a re-run posts nothing, GET only', async () => {
    const deps = {
      client,
      mode: 'test' as const,
      owner: { tenantId: f.tenantId, companyId: f.companyId },
      posting: {},
      log: () => undefined,
    };
    const first = await runStripePayoutSweep(h.app, deps, new Date('2026-12-10T16:05:00Z'));
    expect(
      first.outcomes.filter((o) => o.kind === 'payout_posted').map((o) => o.stripePayoutId),
    ).toEqual(['po_1T0402WebhookPaid1', 'po_1T0402MissedPaid01']);
    const entries = await f.countEntries();
    const again = await runStripePayoutSweep(h.app, deps, new Date('2026-12-10T20:00:00Z'));
    expect(again.outcomes.some((o) => o.kind === 'payout_posted')).toBe(false);
    expect(await f.countEntries()).toBe(entries);
    expect(stub.received.every((r) => r.method === 'GET')).toBe(true);
    // A day the fixture does not know: Stripe answers 400, the job fails and pg-boss retries it.
    await expect(
      runStripePayoutSweep(h.app, deps, new Date('2026-12-20T16:05:00Z')),
    ).rejects.toThrow(/stripe payout sweep/);
    expect(h.errors).toEqual([]);
  });

  it('SS-PLAT-559 after a successful sweep the job runs the late-match recheck in the owner company and logs it (T-0500, DL-1806)', async () => {
    const lines: Record<string, unknown>[] = [];
    const published: unknown[] = [];
    await runStripePayoutSweep(
      h.app,
      {
        client,
        mode: 'test' as const,
        owner: { tenantId: f.tenantId, companyId: f.companyId },
        posting: {},
        log: (l) => lines.push(l),
        outbox: { publish: async (_trx, e) => void published.push(e) },
      },
      new Date('2026-12-10T21:00:00Z'),
    );
    // The fixture has no late match, so nothing is published; the recheck ran and said so.
    expect(published).toEqual([]);
    expect(lines).toContainEqual({
      level: 'info',
      event: 'stripe.payout_late_match_recheck_done',
      published: 0,
    });
  });

  it('SS-PLAT-559 a sweep that fails still runs the late-match recheck before the job fails (security re-review 2, L2)', async () => {
    const lines: Record<string, unknown>[] = [];
    // A day the fixture does not know: listing the payouts fails, so the job is retried.
    await expect(
      runStripePayoutSweep(
        h.app,
        {
          client,
          mode: 'test' as const,
          owner: { tenantId: f.tenantId, companyId: f.companyId },
          posting: {},
          log: (l) => lines.push(l),
          outbox: { publish: async () => undefined },
        },
        new Date('2026-12-21T16:05:00Z'),
      ),
    ).rejects.toThrow(/stripe payout sweep: listing the payouts failed/);
    expect(lines).toContainEqual({
      level: 'info',
      event: 'stripe.payout_late_match_recheck_done',
      published: 0,
    });
  });

  it('the payout owner comes from LF_STRIPE_PAYOUT_TENANT_ID / LF_STRIPE_PAYOUT_COMPANY_ID, both or neither', () => {
    expect(stripePayoutOwnerFromEnv({})).toBeUndefined();
    expect(
      stripePayoutOwnerFromEnv({
        LF_STRIPE_PAYOUT_TENANT_ID: f.tenantId.toUpperCase(),
        LF_STRIPE_PAYOUT_COMPANY_ID: f.companyId,
      }),
    ).toEqual({ tenantId: f.tenantId, companyId: f.companyId });
    expect(() => stripePayoutOwnerFromEnv({ LF_STRIPE_PAYOUT_TENANT_ID: f.tenantId })).toThrow(
      StripeConfigError,
    );
  });
});
