/**
 * T-0463 (T-0448 security review I-b, DL-1630, RQ-0255, DL-1653): unexpected errors are logged by
 * the API without their raw message text or stack.
 *
 * SS-PLAT-460:
 * - an unexpected error from the Stripe webhook route (a StripeApiError whose text carries a
 *   company UUID and an amount, raised by the payout client) answers 500 with Nest's unchanged
 *   body, and the captured log names the class, code, method, route and request id, never the
 *   text or the stack;
 * - 4xx and 5xx HttpException answers keep their status and body and are not logged.
 * Real PostgreSQL as lf_app; the signing secret is generated per run; stdout and stderr are
 * captured around each request.
 */
import 'reflect-metadata';
import { createHmac, randomBytes } from 'node:crypto';
import { StripeApiError } from '@ledgerforce/connector-stripe';
import { NO_OUTBOX } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const secret = `whsec_${randomBytes(24).toString('hex')}`;
const RAW = 'RAW-STRIPE-TEXT company 0190aaaa-0000-7000-8000-00000000beef amount 123.45';
const NOW = () => Math.floor(Date.now() / 1000);

let f: LedgerFixture;
let api: Api;
let unconfigured: Api;
let stripeCalls = 0;

const payoutPaid = (id: string) =>
  JSON.stringify({
    id,
    object: 'event',
    api_version: '2026-10-28.endive',
    created: NOW() - 60,
    livemode: false,
    type: 'payout.paid',
    data: {
      object: {
        id: 'po_1T0463ErrorLog00001',
        object: 'payout',
        amount: 135132,
        arrival_date: NOW() - 3600,
        automatic: true,
        balance_transaction: 'txn_1T0463ErrorLog0001',
        currency: 'aud',
        livemode: false,
        reconciliation_status: 'completed',
        status: 'paid',
        type: 'bank_account',
      },
    },
  });

const sign = (body: string, t = NOW()) =>
  `t=${String(t)},v1=${createHmac('sha256', secret)
    .update(`${String(t)}.${body}`)
    .digest('hex')}`;

/** POST one delivery with stdout and stderr captured until the answer is read. */
async function deliver(target: Api, body: string, signature: string | undefined) {
  const logged: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const capture =
    (orig: typeof out) =>
    (chunk: unknown, ...rest: unknown[]): boolean => {
      logged.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString());
      return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
    };
  process.stdout.write = capture(out) as typeof process.stdout.write;
  process.stderr.write = capture(err) as typeof process.stderr.write;
  try {
    const res = await fetch(`${target.url}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'req-t0463-sentinel',
        ...(signature === undefined ? {} : { 'stripe-signature': signature }),
      },
      body,
    });
    const json = (await res.json()) as Record<string, unknown>;
    // The filter logs after it replies; wait for the server side of this request to settle.
    await new Promise<void>((r) => setImmediate(r));
    return { status: res.status, json, log: logged.join('') };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000046301');
  const fail = () => {
    stripeCalls += 1;
    return Promise.reject(new StripeApiError(500, 'api_error', RAW));
  };
  api = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    stripeWebhook: {
      secrets: [secret],
      mode: 'test',
      payouts: {
        tenantId: f.tenantId,
        companyId: f.companyId,
        client: { listPayoutBalanceTransactions: fail, retrieveBalanceTransaction: fail },
      },
    },
    documentOutbox: { publish: async () => {} },
    postingOutbox: NO_OUTBOX,
  });
  unconfigured = await createApi({ databaseUrl: f.tdb.url('lf_app'), postingOutbox: NO_OUTBOX });
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (unconfigured as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-460 unexpected API errors are logged without raw text or stack [T-0463]', () => {
  it('SS-PLAT-460 a Stripe error from the webhook answers 500; the log has class, code, route and request id only', async () => {
    const body = payoutPaid('evt_1T0463ErrorLog0001');
    const r = await deliver(api, body, sign(body));
    expect(stripeCalls).toBe(1);
    expect({ status: r.status, json: r.json }).toEqual({
      status: 500,
      json: { statusCode: 500, message: 'Internal server error' },
    });
    expect(r.log).toContain(
      'unexpected error StripeApiError api_error on POST /webhooks/stripe (request req-t0463-sentinel)',
    );
    for (const raw of ['RAW-STRIPE-TEXT', 'beef', '123.45', 'stripe request failed', '    at ']) {
      expect(r.log).not.toContain(raw);
    }
    // T-0478: where it was raised, as application path:line only (here the test's payout client).
    expect(r.log).toMatch(
      /\(request req-t0463-sentinel\) at (?:apps|packages)\/[A-Za-z0-9_./-]+\.(?:ts|js):\d+(?:, (?:apps|packages)\/[A-Za-z0-9_./-]+\.(?:ts|js):\d+)?/,
    );
  });

  it('SS-PLAT-460 a 400 keeps its body and is not logged', async () => {
    const body = payoutPaid('evt_1T0463ErrorLog0002');
    const r = await deliver(api, body, sign(body, NOW() - 3600));
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: 'timestamp_outside_tolerance' });
    expect(r.log).toBe('');
  });

  it('SS-PLAT-460 a 503 HttpException keeps its body and is not logged', async () => {
    const body = payoutPaid('evt_1T0463ErrorLog0003');
    const r = await deliver(unconfigured, body, sign(body));
    expect({ status: r.status, json: r.json }).toEqual({
      status: 503,
      json: { error: 'stripe_webhook_not_configured' },
    });
    expect(r.log).toBe('');
  });
});
