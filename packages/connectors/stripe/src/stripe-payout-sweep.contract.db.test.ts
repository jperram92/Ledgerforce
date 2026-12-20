/**
 * The Stripe payout catch-up sweep (T-0402, RQ-0248, ADR-0142, DL-1566, DL-1568;
 * SS-PLAT-406, SS-PLAT-408).
 *
 * Real PostgreSQL as lf_app; Stripe is the local stub replaying the documented failure/sweep
 * fixture (GET only). The sweep lists paid and failed payouts of the last 30 days of arrival dates
 * and runs each through the webhook's own path: the same advisory lock, the same idempotency on
 * app.stripe_payout / app.stripe_payout_failure, the same audit rows.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StripeClient } from './client.ts';
import { PAYOUT_SWEEP_DAYS, sweepStripePayouts, type PayoutSweepConfig } from './payout-sweep.ts';
import {
  loadCassette,
  PAYOUT_FAILURE_SWEEP_FIXTURE,
  startRecordedStripe,
  type RecordedStripe,
} from './testing/index.ts';
import { handleStripeWebhook, setStripeSettings, type StripeWebhookConfig } from './webhook.ts';

const WEBHOOK = 'po_1T0402WebhookPaid1';
const MISSED = 'po_1T0402MissedPaid01';
const LATE = 'po_1T0402LateRecon01';
const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 1000;
const NOW = new Date('2026-12-10T09:00:00Z');
const secret = `whsec_${randomBytes(24).toString('hex')}`;

let f: LedgerFixture;
let stub: RecordedStripe;
let client: StripeClient;
let hook: StripeWebhookConfig;
let sweep: PayoutSweepConfig;

function payoutObject(o: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    object: 'payout',
    automatic: true,
    created: day('2026-11-30'),
    currency: 'aud',
    failure_balance_transaction: null,
    failure_code: null,
    livemode: false,
    metadata: {},
    reconciliation_status: 'completed',
    statement_descriptor: 'HARBOUR STRIPE',
    status: 'paid',
    trace_id: null,
    ...o,
  };
}
const deliver = (id: string, type: string, object: Record<string, unknown>) => {
  const t = Math.floor(NOW.getTime() / 1000);
  const body = JSON.stringify({
    id,
    object: 'event',
    api_version: '2026-10-28.endive',
    created: t - 60,
    livemode: false,
    type,
    data: { object },
  });
  const sig = `t=${String(t)},v1=${createHmac('sha256', secret)
    .update(`${String(t)}.${body}`)
    .digest('hex')}`;
  return handleStripeWebhook(f.db, Buffer.from(body), sig, hook);
};

const payoutRows = () =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{ id: string; entry: string }>`
          SELECT stripe_payout_id AS id, entry_id::text AS entry FROM app.stripe_payout
           ORDER BY stripe_payout_id`.execute(trx)
      ).rows,
  );
const failureRows = () =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{ id: string; entry: string; on: string }>`
          SELECT stripe_payout_id AS id, entry_id::text AS entry, to_char(failed_on, 'YYYY-MM-DD') AS on
            FROM app.stripe_payout_failure ORDER BY stripe_payout_id`.execute(trx)
      ).rows,
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000040202');
  await seedBillingCompany(f);
  stub = await startRecordedStripe(loadCassette(PAYOUT_FAILURE_SWEEP_FIXTURE));
  client = new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url });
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
  const owner = { tenantId: f.tenantId, companyId: f.companyId, client };
  hook = {
    secrets: [secret],
    mode: 'test',
    outbox: { publish: async () => undefined },
    now: () => Math.floor(NOW.getTime() / 1000),
    log: () => undefined,
    payouts: owner,
  };
  sweep = { mode: 'test', payouts: owner, log: () => undefined };
}, 120_000);

afterAll(async () => {
  await (stub as RecordedStripe | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-406: the sweep posts paid payouts the webhook missed, once [T-0402]', () => {
  it('SS-PLAT-406 lists 30 days of paid and failed payouts and posts the missed one; webhook-posted, manual and pending ones post nothing', async () => {
    expect(PAYOUT_SWEEP_DAYS).toBe(30);
    // The webhook posted one paid payout earlier.
    const hooked = await deliver(
      'evt_1T0402WebhookPd1',
      'payout.paid',
      payoutObject({ id: WEBHOOK, amount: 25000, arrival_date: day('2026-12-01') }),
    );
    expect(hooked).toMatchObject({ kind: 'payout_posted', stripePayoutId: WEBHOOK });
    // The failed payout's webhook came while reconciliation was still in progress: ignored.
    const early = await deliver(
      'evt_1T0402LateFail01',
      'payout.failed',
      payoutObject({
        id: LATE,
        amount: 19060,
        arrival_date: day('2026-11-20'),
        status: 'failed',
        reconciliation_status: 'in_progress',
        failure_balance_transaction: 'txn_1T0402LateFailure',
        failure_code: 'account_closed',
      }),
    );
    expect(early).toMatchObject({ kind: 'ignored', reason: 'payout_reconciliation_pending' });
    expect(await payoutRows()).toHaveLength(1);

    const run = await sweepStripePayouts(f.db, sweep, NOW);
    expect(run.window).toEqual({ arrivalFrom: '2026-11-10' });
    expect(run.failed).toEqual([]);
    expect(run.outcomes).toEqual([
      { stripePayoutId: WEBHOOK, kind: 'payout_duplicate' },
      { stripePayoutId: MISSED, kind: 'payout_posted' },
      { stripePayoutId: 'po_1T0402ManualPay01', kind: 'ignored', reason: 'manual_payout' },
      {
        stripePayoutId: 'po_1T0402Pending0001',
        kind: 'ignored',
        reason: 'payout_reconciliation_pending',
      },
      { stripePayoutId: LATE, kind: 'payout_failure_posted' },
    ]);
    const rows = await payoutRows();
    expect(rows.map((r) => r.id)).toEqual([LATE, MISSED, WEBHOOK]);
    // SS-PLAT-408: the late failure posted its GP-027 and GP-061 (dated the failure, 2026-11-24).
    expect((await failureRows()).map((r) => [r.id, r.on])).toEqual([[LATE, '2026-11-24']]);
    const missedEntry = rows.find((r) => r.id === MISSED)?.entry ?? '';
    const audit = (
      await f.admin.query(
        `SELECT count(*)::int AS n FROM audit.audit_log WHERE action = 'stripe.payout_posted' AND entity_id = $1`,
        [missedEntry],
      )
    ).rows[0] as { n: number };
    expect(audit.n).toBe(1);
    expect(stub.received.every((r) => r.method === 'GET')).toBe(true);
    expect(stub.mismatches).toEqual([]);
  });

  it('SS-PLAT-406 a second run and a later webhook for a swept payout post nothing more', async () => {
    const entries = await f.countEntries();
    const again = await sweepStripePayouts(f.db, sweep, NOW);
    expect(again.outcomes.map((o) => o.kind)).toEqual([
      'payout_duplicate',
      'payout_duplicate',
      'ignored',
      'ignored',
      'payout_failure_duplicate',
    ]);
    const late = await deliver(
      'evt_1T0402MissedPd1',
      'payout.paid',
      payoutObject({ id: MISSED, amount: 49000, arrival_date: day('2026-12-01') }),
    );
    expect(late).toMatchObject({ kind: 'payout_duplicate', stripePayoutId: MISSED });
    expect(await f.countEntries()).toBe(entries);
    expect(stub.received.every((r) => r.method === 'GET')).toBe(true);
  });

  it('SS-PLAT-406 without a configured payout owner the sweep lists nothing and posts nothing', async () => {
    const calls = stub.received.length;
    const out = await sweepStripePayouts(f.db, { mode: 'test', log: () => undefined }, NOW);
    expect(out).toEqual({ window: { arrivalFrom: '2026-11-10' }, outcomes: [], failed: [] });
    expect(stub.received.length).toBe(calls);
  });
});
