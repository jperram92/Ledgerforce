/**
 * T-0130 / RQ-0241 — listing a payout's balance transactions with the fetch-based client against
 * the local stub replaying the documented payouts fixture (never the network). AC-3: more than 100
 * transactions are read over two pages (`starting_after` = the last id while `has_more`).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StripeApiError, StripeClient, StripeConfigError } from './client.ts';
import { payoutFigures } from './payout.ts';
import {
  loadCassette,
  PAYOUTS_FIXTURE,
  startRecordedStripe,
  type RecordedStripe,
} from './testing/index.ts';

let stub: RecordedStripe;
let client: StripeClient;

beforeAll(async () => {
  stub = await startRecordedStripe(loadCassette(PAYOUTS_FIXTURE));
  client = new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url });
});
afterAll(async () => {
  await stub.close();
});

describe('SS-PLAT-366: a payout with more than 100 balance transactions is read over every page [T-0130]', () => {
  it('SS-PLAT-366 AC-3 follows has_more with starting_after and returns all 102 transactions in order', async () => {
    const txns = await client.listPayoutBalanceTransactions('po_1T0130PagedPayout1');
    expect(txns).toHaveLength(102);
    expect(txns[0]?.id).toBe('txn_1T0130Paged0001');
    expect(txns[100]?.id).toBe('txn_1T0130Paged0101');
    expect(txns[101]).toMatchObject({
      id: 'txn_1T0130PagedPayout',
      type: 'payout',
      amount: -95041,
    });
    expect(stub.received.map((r) => r.matched)).toEqual(['list-paged-1', 'list-paged-2']);
    expect(stub.mismatches).toEqual([]);
    // The figures net to the payout only when every page was read.
    const fig = payoutFigures(
      {
        id: 'po_1T0130PagedPayout1',
        amountCents: 95041,
        currency: 'aud',
        arrivalDate: '2026-11-17',
      },
      txns,
    );
    expect(fig.gross.toFixed(2)).toBe('1010.00');
    expect(fig.fee.toFixed(2)).toBe('54.54');
    expect(fig.feeGst.toFixed(2)).toBe('5.05');
  });

  it('reads a one-page payout (the GP-027 fixture) with a single request', async () => {
    const before = stub.received.length;
    const txns = await client.listPayoutBalanceTransactions('po_1T0130Gp027Payout1');
    expect(txns.map((t) => t.id)).toEqual(['txn_1T0130Gp027Charge', 'txn_1T0130Gp027Payout']);
    expect(txns[0]?.fee_details).toEqual([
      {
        amount: 2153,
        currency: 'aud',
        description: 'Stripe processing fees',
        type: 'stripe_fee',
        application: null,
      },
      { amount: 215, currency: 'aud', description: 'GST', type: 'tax', application: null },
    ]);
    expect(stub.received.length - before).toBe(1);
  });

  it('refuses a fractional amount as a malformed response', async () => {
    await expect(
      client.listPayoutBalanceTransactions('po_1T0130Malformed01'),
    ).rejects.toMatchObject({
      name: 'StripeApiError',
      stripeCode: 'malformed_response',
    });
    await expect(
      client.listPayoutBalanceTransactions('po_1T0130Malformed01'),
    ).rejects.toBeInstanceOf(StripeApiError);
  });

  it('refuses something that is not a payout id before any request', async () => {
    const before = stub.received.length;
    await expect(client.listPayoutBalanceTransactions('ch_123')).rejects.toBeInstanceOf(
      StripeConfigError,
    );
    expect(stub.received.length).toBe(before);
  });
});
