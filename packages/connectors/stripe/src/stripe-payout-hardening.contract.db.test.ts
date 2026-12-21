/**
 * Stripe payout failure hardening (T-0448, the T-0402 security review L1, L2, L3, I4; RQ-0248
 * addendum Q7; SS-PLAT-440, SS-PLAT-441, SS-PLAT-442, SS-PLAT-443).
 *
 * Real PostgreSQL as lf_app. Payout event bodies are signed here with a per-run secret; balance
 * transactions come from the local Stripe stub replaying the documented T-0448 fixture (GET only,
 * never the network). The payout owner is the deployment configuration (DL-1486).
 *
 * - SS-PLAT-440: a `payout_failure` balance transaction must name its payout as `source`; a null
 *   source is refused and nothing posts.
 * - SS-PLAT-441: the database refuses a failure record whose entry is not Dr the GP-027 clearing
 *   account / Cr the GP-027 bank account of that payout for the payout amount, or whose failure
 *   date is before the payout's arrival date (migration 0113, defence in depth under the engine).
 * - SS-PLAT-442 (handler half): the not-posted report's handler fails permanently while the payout
 *   is not fully posted and succeeds once it is.
 * - SS-PLAT-443: the webhook and the sweep racing on one failed, unposted payout post one GP-027,
 *   one GP-061 and one failure record.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import { post } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StripeClient } from './client.ts';
import {
  reportPayoutNotPosted,
  STRIPE_PAYOUT_NOT_POSTED,
  stripePayoutNotPostedHandler,
} from './payout-not-posted.ts';
import { processPayoutObject } from './payout-webhook.ts';
import {
  loadCassette,
  PAYOUT_HARDENING_FIXTURE,
  startRecordedStripe,
  type RecordedStripe,
} from './testing/index.ts';
import { handleStripeWebhook, setStripeSettings, type StripeWebhookConfig } from './webhook.ts';

const NULLSRC = 'po_1T0448NullSource01';
const STUCK = 'po_1T0448StuckFee0001';
const CONC = 'po_1T0448Concurrent01';
const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 1000;
const NOW = Date.UTC(2026, 11, 10, 9, 0, 0) / 1000;
const secret = `whsec_${randomBytes(24).toString('hex')}`;

let f: LedgerFixture;
let stub: RecordedStripe;
let cfg: StripeWebhookConfig;

function payoutObject(o: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    object: 'payout',
    automatic: true,
    created: day('2026-11-28'),
    currency: 'aud',
    description: 'STRIPE PAYOUT',
    failure_balance_transaction: null,
    failure_code: null,
    failure_message: null,
    livemode: false,
    metadata: {},
    method: 'standard',
    reconciliation_status: 'completed',
    source_type: 'card',
    statement_descriptor: 'HARBOUR STRIPE',
    status: 'paid',
    trace_id: null,
    type: 'bank_account',
    ...o,
  };
}
const nullSourcePaid = payoutObject({
  id: NULLSRC,
  amount: 20000,
  arrival_date: day('2026-12-01'),
});
const nullSourceFailed = { ...nullSourcePaid, ...failedFields('txn_1T0448NullSource1') };
const concurrentFailed = payoutObject({
  id: CONC,
  amount: 15000,
  arrival_date: day('2026-12-03'),
  ...failedFields('txn_1T0448Concurrent1'),
});
function failedFields(txn: string): Record<string, unknown> {
  return {
    status: 'failed',
    failure_balance_transaction: txn,
    failure_code: 'account_closed',
    failure_message: 'The bank account has been closed.',
  };
}

const event = (id: string, type: string, object: Record<string, unknown>) =>
  JSON.stringify({
    id,
    object: 'event',
    api_version: '2026-10-28.endive',
    created: NOW - 60,
    livemode: false,
    type,
    data: { object },
  });
const sign = (body: string) =>
  `t=${String(NOW)},v1=${createHmac('sha256', secret)
    .update(`${String(NOW)}.${body}`)
    .digest('hex')}`;
const deliver = (body: string) => handleStripeWebhook(f.db, Buffer.from(body), sign(body), cfg);

const failureRows = (payout: string) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{ entry_id: string }>`
          SELECT entry_id::text FROM app.stripe_payout_failure
           WHERE stripe_payout_id = ${payout}`.execute(trx)
      ).rows,
  );
const entriesOf = async (sourceType: string, memoLike: string) =>
  (
    (
      await f.admin.query(
        `SELECT count(*)::int AS n FROM app.journal_entry
          WHERE tenant_id = $1 AND source_type = $2 AND memo LIKE $3`,
        [f.tenantId, sourceType, memoLike],
      )
    ).rows[0] as { n: number }
  ).n;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000044801');
  await seedBillingCompany(f);
  stub = await startRecordedStripe(loadCassette(PAYOUT_HARDENING_FIXTURE));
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
  cfg = {
    secrets: [secret],
    mode: 'test',
    outbox: { publish: async () => undefined },
    now: () => NOW,
    log: () => undefined,
    payouts: {
      tenantId: f.tenantId,
      companyId: f.companyId,
      client: new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url }),
    },
  };
}, 120_000);

afterAll(async () => {
  await (stub as RecordedStripe | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

let nullSourceEntry = '';

describe('SS-PLAT-440: a payout_failure balance transaction must name its payout [T-0448]', () => {
  it('SS-PLAT-440 a failure transaction with a null source is refused (INVALID_PAYOUT) and posts nothing', async () => {
    const paid = await deliver(event('evt_1T0448NullSrcPaid', 'payout.paid', nullSourcePaid));
    expect(paid).toMatchObject({ kind: 'payout_posted', stripePayoutId: NULLSRC });
    nullSourceEntry = paid.kind === 'payout_posted' ? paid.entryId : '';
    const entries = await f.countEntries();
    await expect(
      deliver(event('evt_1T0448NullSrcFail', 'payout.failed', nullSourceFailed)),
    ).rejects.toMatchObject({ name: 'StripePayoutError', code: 'INVALID_PAYOUT' });
    expect(await f.countEntries()).toBe(entries);
    expect(await failureRows(NULLSRC)).toEqual([]);
    // SS-PLAT-442: with GP-027 but no GP-061 the failed payout is still not posted; as a paid
    // payout it would be.
    const handler = stripePayoutNotPostedHandler();
    const ev = (status: 'paid' | 'failed') => ({
      companyId: f.companyId,
      aggregateId: f.companyId,
      payload: { version: 1, stripePayoutId: NULLSRC, status },
    });
    await expect(f.inTenant((trx) => handler.handle(trx, ev('failed')))).rejects.toMatchObject({
      errorCode: 'PAYOUT_NOT_POSTED',
    });
    await f.inTenant((trx) => handler.handle(trx, ev('paid')));
  });
});

describe('SS-PLAT-441: the failure record is tied to its payout GP-027 accounts and dates [T-0448]', () => {
  /** A payments_stripe_payout_failure entry through the engine, then the record, as lf_app. */
  const record = (o: {
    key: string;
    date: string;
    debit: string;
    credit: string;
    failedOn?: string;
    txn: string;
  }) =>
    f.inTenant(async (trx) => {
      const posted = await post(trx, {
        companyId: f.companyId,
        idempotencyKey: o.key,
        entryDate: o.date,
        sourceType: 'payments_stripe_payout_failure',
        memo: `T-0448 guard probe ${o.key}`,
        lines: [
          { account: { id: f.acct[o.debit] ?? '' }, debit: '200.00' },
          { account: { id: f.acct[o.credit] ?? '' }, credit: '200.00' },
        ],
      });
      await trx
        .insertInto('app.stripe_payout_failure')
        .values({
          company_id: f.companyId,
          stripe_payout_id: NULLSRC,
          failure_balance_transaction: o.txn,
          failure_code: 'account_closed',
          failed_on: o.failedOn ?? o.date,
          amount: '200.0000',
          entry_id: posted.entryId,
        })
        .execute();
    });

  it('SS-PLAT-441 an entry whose lines are not Dr the GP-027 clearing / Cr the GP-027 bank account is refused', async () => {
    expect(nullSourceEntry).not.toBe('');
    // Cr the fees account instead of the bank.
    await expect(
      record({
        key: 't0448-guard-wrong-credit',
        date: '2026-12-03',
        debit: '1210',
        credit: '6120',
        txn: 'txn_1T0448GuardProbe1',
      }),
    ).rejects.toThrow(/stripe_payout_failure_lines|GP-027/);
    // The right accounts the wrong way round.
    await expect(
      record({
        key: 't0448-guard-swapped',
        date: '2026-12-03',
        debit: '1010',
        credit: '1210',
        txn: 'txn_1T0448GuardProbe2',
      }),
    ).rejects.toThrow(/stripe_payout_failure_lines|GP-027/);
    expect(await failureRows(NULLSRC)).toEqual([]);
  });

  it('SS-PLAT-441 a failure dated before the payout arrival date is refused', async () => {
    await expect(
      record({
        key: 't0448-guard-early',
        date: '2026-11-30',
        debit: '1210',
        credit: '1010',
        txn: 'txn_1T0448GuardProbe3',
      }),
    ).rejects.toThrow(/stripe_payout_failure_date|arrival/);
    expect(await failureRows(NULLSRC)).toEqual([]);
  });

  it('SS-PLAT-441 the exact GP-061 shape on or after arrival is accepted (the guard is not over-tight)', async () => {
    await record({
      key: 't0448-guard-ok',
      date: '2026-12-01',
      debit: '1210',
      credit: '1010',
      txn: 'txn_1T0448GuardProbe4',
    });
    expect(await failureRows(NULLSRC)).toHaveLength(1);
  });
});

describe('SS-PLAT-443: webhook and sweep racing on one failed payout post once [T-0448]', () => {
  it('SS-PLAT-443 three webhook and three sweep calls at once give one GP-027, one GP-061 and one failure record', async () => {
    const calls = [
      ...['evt_1T0448ConcFail01', 'evt_1T0448ConcFail02', 'evt_1T0448ConcFail03'].map((id) =>
        deliver(event(id, 'payout.failed', concurrentFailed)),
      ),
      ...[1, 2, 3].map(() =>
        processPayoutObject(
          f.db,
          concurrentFailed,
          { ...cfg, log: () => undefined },
          { stripeEventId: null, via: 'sweep' },
        ),
      ),
    ];
    const outs = await Promise.all(calls);
    const kinds = outs.map((o) => o.kind).sort();
    expect(kinds).toEqual([
      'payout_failure_duplicate',
      'payout_failure_duplicate',
      'payout_failure_duplicate',
      'payout_failure_duplicate',
      'payout_failure_duplicate',
      'payout_failure_posted',
    ]);
    expect(await entriesOf('payments_stripe_payout', `%${CONC}%`)).toBe(1);
    expect(await entriesOf('payments_stripe_payout_failure', `%${CONC}%`)).toBe(1);
    const rows = await failureRows(CONC);
    expect(rows).toHaveLength(1);
    const posted = outs.find((o) => o.kind === 'payout_failure_posted');
    expect(posted && 'failureEntryId' in posted ? posted.failureEntryId : '').toBe(
      rows[0]?.entry_id,
    );
    // Every caller names the same GP-027 entry.
    const gp027 = new Set(outs.map((o) => ('entryId' in o ? o.entryId : '')));
    expect(gp027.size).toBe(1);
  });
});

describe('SS-PLAT-442: the not-posted report and its handler [T-0448]', () => {
  const handler = stripePayoutNotPostedHandler();
  const ev = (payout: string, status: 'paid' | 'failed') => ({
    companyId: f.companyId,
    aggregateId: f.companyId,
    payload: { version: 1, stripePayoutId: payout, status, errorClass: 'StripePayoutError' },
  });

  it('SS-PLAT-442 the report is written once per payout, however often it is raised', async () => {
    const published: unknown[] = [];
    const outbox = {
      publish: async (
        trx: Parameters<typeof reportPayoutNotPosted>[0],
        e: Parameters<Parameters<typeof reportPayoutNotPosted>[1]['publish']>[1],
      ) => {
        published.push(e);
        await sql`
          INSERT INTO app.outbox_event (company_id, topic, aggregate_type, aggregate_id, payload)
          VALUES (${e.companyId}::uuid, ${e.topic}, ${e.aggregateType}, ${e.aggregateId}::uuid,
                  ${JSON.stringify(e.payload)}::jsonb)`.execute(trx);
      },
    };
    const report = {
      companyId: f.companyId,
      stripePayoutId: STUCK,
      status: 'failed' as const,
      errorClass: 'StripePayoutError',
      errorCode: 'INVALID_PAYOUT',
    };
    expect(await f.inTenant((trx) => reportPayoutNotPosted(trx, outbox, report))).toBe(true);
    expect(await f.inTenant((trx) => reportPayoutNotPosted(trx, outbox, report))).toBe(false);
    expect(published).toEqual([
      expect.objectContaining({
        companyId: f.companyId,
        topic: STRIPE_PAYOUT_NOT_POSTED,
        aggregateType: 'company',
        aggregateId: f.companyId,
        payload: expect.objectContaining({ stripePayoutId: STUCK, errorCode: 'INVALID_PAYOUT' }),
      }),
    ]);
    // Ids, class and code only: no raw error text in the event.
    expect(JSON.stringify(published)).not.toMatch(/message/i);
  });

  it('SS-PLAT-442 the handler fails permanently while the payout is not posted, naming it', async () => {
    await expect(
      f.inTenant((trx) => handler.handle(trx, ev(STUCK, 'failed'))),
    ).rejects.toMatchObject({
      name: 'StripePayoutNotPosted',
      retryable: false,
      errorCode: 'PAYOUT_NOT_POSTED',
      message: expect.stringContaining(STUCK),
    });
    // A payout LedgerForce never saw at all is not posted either.
    await expect(
      f.inTenant((trx) => handler.handle(trx, ev('po_1T0448NeverPosted1', 'failed'))),
    ).rejects.toMatchObject({ errorCode: 'PAYOUT_NOT_POSTED' });
  });

  it('SS-PLAT-442 the handler succeeds once the payout is fully posted (a retried issue resolves)', async () => {
    await f.inTenant((trx) => handler.handle(trx, ev(CONC, 'failed')));
    await f.inTenant((trx) => handler.handle(trx, ev(CONC, 'paid')));
  });

  it('SS-PLAT-442 a report event without a valid payout id is refused permanently', async () => {
    await expect(
      f.inTenant((trx) =>
        handler.handle(trx, { ...ev(STUCK, 'failed'), payload: { stripePayoutId: 'nope' } }),
      ),
    ).rejects.toMatchObject({ retryable: false });
  });
});

describe('SS-PLAT-442: a payout reported as paid and later as failed gets a report for each status [T-0448 review F1]', () => {
  it('SS-PLAT-442 the report is deduplicated on (payout, status), not on the payout alone', async () => {
    const statuses: unknown[] = [];
    const outbox = {
      publish: async (
        trx: Parameters<typeof reportPayoutNotPosted>[0],
        e: Parameters<Parameters<typeof reportPayoutNotPosted>[1]['publish']>[1],
      ) => {
        statuses.push(e.payload['status']);
        await sql`
          INSERT INTO app.outbox_event (company_id, topic, aggregate_type, aggregate_id, payload)
          VALUES (${e.companyId}::uuid, ${e.topic}, ${e.aggregateType}, ${e.aggregateId}::uuid,
                  ${JSON.stringify(e.payload)}::jsonb)`.execute(trx);
      },
    };
    const po = 'po_1T0448PaidThenFail1';
    const base = { companyId: f.companyId, stripePayoutId: po, errorCode: null };
    const paid = { ...base, status: 'paid' as const, errorClass: 'StripeApiError' };
    const failed = {
      ...base,
      status: 'failed' as const,
      errorClass: 'StripePayoutError',
      errorCode: 'INVALID_PAYOUT',
    };
    // Night N: the paid payout cannot post → the paid report.
    expect(await f.inTenant((trx) => reportPayoutNotPosted(trx, outbox, paid))).toBe(true);
    // Later Stripe marks it failed and GP-061 is refused → a new report for the failed status.
    expect(await f.inTenant((trx) => reportPayoutNotPosted(trx, outbox, failed))).toBe(true);
    // Each status is still reported once, however many nights it fails.
    expect(await f.inTenant((trx) => reportPayoutNotPosted(trx, outbox, failed))).toBe(false);
    expect(await f.inTenant((trx) => reportPayoutNotPosted(trx, outbox, paid))).toBe(false);
    expect(statuses).toEqual(['paid', 'failed']);
  });
});
