/**
 * T-0073 / RQ-0115 — the fetch-based Stripe client against a local stub replaying the documented
 * Payment Links fixture. The stub fails any request whose path, form body, Idempotency-Key,
 * Stripe-Version or (test-mode) bearer key differs from the fixture.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  formEncode,
  STRIPE_API_VERSION,
  STRIPE_REQUEST_TIMEOUT_MS,
  STRIPE_SEND_IDLE_TIMEOUT_MS,
  StripeApiError,
  StripeClient,
  StripeConfigError,
} from './client.ts';
import {
  loadCassette,
  PAYMENT_LINKS_FIXTURE,
  startRecordedStripe,
  type RecordedStripe,
} from './testing/index.ts';

const cassette = loadCassette(PAYMENT_LINKS_FIXTURE);
const TEST_KEY = 'sk_test_dummy';
let stub: RecordedStripe;
let client: StripeClient;

beforeAll(async () => {
  stub = await startRecordedStripe(cassette);
  client = new StripeClient({ secretKey: TEST_KEY, mode: 'test', baseUrl: stub.url });
});
afterAll(async () => {
  await stub.close();
});

const failure = async <E extends Error>(p: Promise<unknown>, type: new (...a: never[]) => E) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(type);
  return e as E;
};

describe('Stripe client (fetch, form-encoded, test mode)', () => {
  it('pins the API version the fixture documents', () => {
    expect(STRIPE_API_VERSION).toBe(cassette.apiVersion);
  });

  it('form-encodes nested params with bracket keys, in order', () => {
    expect(
      formEncode({
        line_items: [{ price_data: { currency: 'aud', unit_amount: '100' }, quantity: '1' }],
        metadata: { a: 'x y&z' },
        active: false,
      }),
    ).toBe(
      'line_items%5B0%5D%5Bprice_data%5D%5Bcurrency%5D=aud' +
        '&line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=100' +
        '&line_items%5B0%5D%5Bquantity%5D=1&metadata%5Ba%5D=x+y%26z&active=false',
    );
  });

  it('creates a Payment Link for an exact amount with metadata, a one-payment limit and an idempotency key', async () => {
    Object.assign(stub.vars, {
      tenantId: 't-1',
      companyId: 'c-1',
      invoiceId: 'i-1',
      invoiceNo: 'INV-000001',
    });
    const meta = {
      lf_tenant_id: 't-1',
      lf_company_id: 'c-1',
      lf_invoice_id: 'i-1',
      lf_invoice_no: 'INV-000001',
    };
    const link = await client.createPaymentLink(
      {
        currency: 'AUD',
        unitAmountCents: '137500',
        name: 'Invoice INV-000001',
        singleUse: true,
        inactiveMessage:
          'This payment link is no longer valid: the amount owed has changed or the invoice is settled. Please contact the sender for the amount still owed.',
        metadata: meta,
      },
      'lf-plink-v2-i-1-137500-0',
    );
    expect(stub.mismatches).toEqual([]);
    expect(link).toEqual({
      id: 'plink_1SQbTestFullAmount0001',
      url: 'https://buy.stripe.com/test_8x2bJ1aB3cD4eF5gH6',
      active: true,
      livemode: false,
    });
    expect(stub.received.at(-1)?.matched).toBe('create-link-amount-due-1375.00');
  });

  it('deactivates a Payment Link', async () => {
    const link = await client.deactivatePaymentLink('plink_1SQbTestFullAmount0001');
    expect(stub.mismatches).toEqual([]);
    expect(link.active).toBe(false);
  });

  it('maps a Stripe 4xx to a non-retryable StripeApiError with the Stripe code', async () => {
    const e = await failure(
      client.createPaymentLink(
        { currency: 'aud', unitAmountCents: '0', name: 'Invoice INV-ERR' },
        'lf-contract-invalid-amount',
      ),
      StripeApiError,
    );
    expect(e.status).toBe(400);
    expect(e.stripeCode).toBe('amount_too_small');
    expect(e.retryable).toBe(false);
    expect(e.message).not.toContain(TEST_KEY);
  });

  it('maps a 5xx to a retryable StripeApiError', async () => {
    const e = await failure(
      client.createPaymentLink(
        { currency: 'aud', unitAmountCents: '100', name: 'Invoice INV-500' },
        'lf-contract-server-error',
      ),
      StripeApiError,
    );
    expect(e.status).toBe(500);
    expect(e.retryable).toBe(true);
  });

  it('refuses a live-mode object returned to a test-mode client', async () => {
    const e = await failure(
      client.createPaymentLink(
        { currency: 'aud', unitAmountCents: '100', name: 'Invoice INV-LIVE' },
        'lf-contract-livemode',
      ),
      StripeApiError,
    );
    expect(e.stripeCode).toBe('livemode_mismatch');
  });

  it('refuses a live key in test mode, a test key in live mode, and plain http off loopback — before any request', () => {
    const n = stub.received.length;
    expect(() => new StripeClient({ secretKey: 'sk_live_dummy', mode: 'test' })).toThrow(
      StripeConfigError,
    );
    expect(() => new StripeClient({ secretKey: TEST_KEY, mode: 'live' })).toThrow(
      StripeConfigError,
    );
    expect(
      () => new StripeClient({ secretKey: TEST_KEY, baseUrl: 'http://stripe.example.com' }),
    ).toThrow(StripeConfigError);
    expect(() => StripeClient.fromEnv({})).toThrow(/LF_STRIPE_SECRET_KEY/);
    expect(StripeClient.fromEnv({ LF_STRIPE_SECRET_KEY: TEST_KEY }).mode).toBe('test');
    expect(stub.received.length).toBe(n);
  });
});

describe('Security review r10 M1(a): every Stripe request has a deadline shorter than the database idle timeout', () => {
  it('SS-UC11-11 a request that never answers fails after the timeout as a retryable "timeout", and the transport is told to abort', async () => {
    let signal: AbortSignal | undefined;
    const hung = new StripeClient({
      secretKey: TEST_KEY,
      mode: 'test',
      baseUrl: stub.url,
      timeoutMs: 50,
      http: (_url, init) => {
        signal = init.signal;
        return new Promise(() => {});
      },
    });
    const started = Date.now();
    const e = await failure(
      hung.findRefund('pi_1SQbTHung', () => true),
      StripeApiError,
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(e).toMatchObject({ status: null, stripeCode: 'timeout', retryable: true });
    expect(e.message).toMatch(/did not answer within 50 ms/);
    expect(signal?.aborted).toBe(true);
  });

  it('SS-UC11-11 the default deadline is 30 s, below the send transaction idle timeout (STRIPE_SEND_IDLE_TIMEOUT_MS), and out-of-range values are refused', () => {
    expect(STRIPE_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(STRIPE_REQUEST_TIMEOUT_MS).toBeLessThan(STRIPE_SEND_IDLE_TIMEOUT_MS);
    expect(() => new StripeClient({ secretKey: TEST_KEY, mode: 'test', timeoutMs: 0 })).toThrow(
      StripeConfigError,
    );
    expect(
      () =>
        new StripeClient({
          secretKey: TEST_KEY,
          mode: 'test',
          timeoutMs: STRIPE_SEND_IDLE_TIMEOUT_MS,
        }),
    ).toThrow(/below/);
  });
});

describe('SS-UC11-29 security review r14 L4: List Events paging is bounded', () => {
  it('SS-UC11-29 L4 an account with more refund events than 20 pages is too_many_events (retryable: the outbox retries, then a Sync issue); every page is a GET', async () => {
    const urls: string[] = [];
    let n = 0;
    const http = async (url: string, init: { method: string }) => {
      urls.push(`${init.method} ${url}`);
      n += 1;
      const id = `evt_${String(n).padStart(8, '0')}`;
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            object: 'list',
            has_more: true,
            data: [
              {
                id,
                object: 'event',
                type: 'refund.updated',
                created: 1795478400 + n,
                livemode: false,
                data: { object: { id: 're_other', object: 'refund', status: 'succeeded' } },
              },
            ],
          }),
      };
    };
    const busy = new StripeClient({ secretKey: TEST_KEY, mode: 'test', http });
    const e = await failure(busy.listRefundEvents('re_mine', 1795478400), StripeApiError);
    expect(e).toMatchObject({ stripeCode: 'too_many_events', retryable: true });
    expect(urls).toHaveLength(20);
    expect(urls.every((u) => u.startsWith('GET https://api.stripe.com/v1/events?'))).toBe(true);
    expect(urls[1]).toContain('starting_after=evt_00000001');
    expect(decodeURIComponent(urls[0] ?? '')).toContain('types[0]=refund.failed');
    expect(decodeURIComponent(urls[0] ?? '')).toContain('created[gte]=1795478400');
  });

  it('SS-UC11-29 L4 a page item that is not an Event is a malformed response (never trusted)', async () => {
    const http = async () => ({
      status: 200,
      text: async () =>
        JSON.stringify({ object: 'list', has_more: false, data: [{ id: 'evt_1', object: 'x' }] }),
    });
    const odd = new StripeClient({ secretKey: TEST_KEY, mode: 'test', http });
    const e = await failure(odd.listRefundEvents('re_mine', 1), StripeApiError);
    expect(e).toMatchObject({ stripeCode: 'malformed_response' });
  });
});
