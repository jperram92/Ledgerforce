/**
 * T-0402 / RQ-0248 — List Payouts and Retrieve Balance Transaction with the fetch-based client
 * against the local stub replaying the documented failure/sweep fixture (never the network).
 * SS-PLAT-406: the list follows `starting_after` while `has_more`, is bounded at 10 pages per
 * status, refuses malformed items and sends GET only. SS-PLAT-407: the failure balance transaction
 * is read with its `created` time and `source`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MAX_PAYOUT_LIST_PAGES,
  StripeApiError,
  StripeClient,
  StripeConfigError,
} from './client.ts';
import {
  loadCassette,
  PAYOUT_FAILURE_SWEEP_FIXTURE,
  startRecordedStripe,
  type RecordedStripe,
} from './testing/index.ts';

let stub: RecordedStripe;
let client: StripeClient;
const NOV_10 = Date.UTC(2026, 10, 10) / 1000;
const NOV_05 = Date.UTC(2026, 10, 5) / 1000;

beforeAll(async () => {
  stub = await startRecordedStripe(loadCassette(PAYOUT_FAILURE_SWEEP_FIXTURE));
  client = new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url });
});
afterAll(async () => {
  await stub.close();
});

describe('SS-PLAT-406: List Payouts is paged, bounded and read-only [T-0402]', () => {
  it('SS-PLAT-406 lists paid payouts arriving on or after the window start over every page, in order', async () => {
    const paid = await client.listPayouts({ status: 'paid', arrivalFrom: NOV_10 });
    expect(paid.map((p) => p['id'])).toEqual([
      'po_1T0402WebhookPaid1',
      'po_1T0402MissedPaid01',
      'po_1T0402ManualPay01',
      'po_1T0402Pending0001',
    ]);
    expect(paid[1]).toMatchObject({ object: 'payout', status: 'paid', amount: 49000 });
    expect(stub.received.map((r) => [r.method, r.matched])).toEqual([
      ['GET', 'list-paid-1'],
      ['GET', 'list-paid-2'],
    ]);
    expect(stub.mismatches).toEqual([]);
  });

  it(`SS-PLAT-406 a list that still has more after ${String(10)} pages is refused, never swept partially`, async () => {
    expect(MAX_PAYOUT_LIST_PAGES).toBe(10);
    const before = stub.received.length;
    const err = await client
      .listPayouts({ status: 'paid', arrivalFrom: NOV_05 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StripeApiError);
    expect(err).toMatchObject({ stripeCode: 'too_many_payouts' });
    expect(stub.received.slice(before).map((r) => r.matched)).toEqual([
      'list-loop-1',
      ...Array.from({ length: 9 }, () => 'list-loop-n'),
    ]);
  });

  it('SS-PLAT-406 a malformed payout in the list is refused; a bad status or start is refused before any request', async () => {
    await expect(
      client.listPayouts({ status: 'failed', arrivalFrom: NOV_05 }),
    ).rejects.toMatchObject({ stripeCode: 'malformed_response' });
    const before = stub.received.length;
    await expect(
      client.listPayouts({ status: 'pending' as 'paid', arrivalFrom: NOV_05 }),
    ).rejects.toBeInstanceOf(StripeConfigError);
    await expect(client.listPayouts({ status: 'paid', arrivalFrom: -1 })).rejects.toBeInstanceOf(
      StripeConfigError,
    );
    expect(stub.received.length).toBe(before);
    expect(stub.received.every((r) => r.method === 'GET')).toBe(true);
  });
});

describe('SS-PLAT-407: the failure balance transaction is retrieved read-only [T-0402]', () => {
  it('SS-PLAT-407 returns the payout_failure transaction with its created time and source', async () => {
    const t = await client.retrieveBalanceTransaction('txn_1T0402Gp061Failure');
    expect(t).toEqual({
      id: 'txn_1T0402Gp061Failure',
      type: 'payout_failure',
      amount: 135132,
      fee: 0,
      net: 135132,
      currency: 'aud',
      fee_details: [],
      created: Date.UTC(2026, 10, 20, 3) / 1000,
      source: 'po_1T0402Gp061Payout1',
    });
    await expect(client.retrieveBalanceTransaction('po_1T0402Gp061Payout1')).rejects.toBeInstanceOf(
      StripeConfigError,
    );
    expect(stub.received.at(-1)).toMatchObject({
      method: 'GET',
      path: '/v1/balance_transactions/txn_1T0402Gp061Failure',
      matched: 'retrieve-txn_1T0402Gp061Failure',
    });
  });
});
