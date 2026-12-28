/**
 * SS-PLAT-567 (client part): T-0501 security review L1, L2 and L3 (ADR-0147 amendment 1, DL-1796).
 *
 * - L1: a 400 from expiring a Checkout Session counts as finished only when reading the session
 *   again shows `expired` or `complete` (paid: the webhook records it); otherwise it is an error.
 * - L2: switching a link off and expiring a session carry a new Idempotency-Key on each attempt, so
 *   a stored 500 is never replayed to the retry.
 * - L3: a connection lost while the answer is read is `unreachable` (a StripeApiError), not a
 *   TypeError.
 *
 * Against the in-process fake; the network is never contacted.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { StripeApiError, StripeClient } from './client.ts';
import { linkStaleReason } from './payment-link-handlers.ts';
import { fakeStripePaymentLinks } from './testing/fake-payment-links.ts';

const key = () => ['sk', 'test', randomBytes(8).toString('hex')].join('_');

function setup() {
  const stripe = fakeStripePaymentLinks();
  const client = new StripeClient({ secretKey: key(), mode: 'test', http: stripe.http });
  return { stripe, client };
}

async function aLink(c: StripeClient) {
  return c.createPaymentLink(
    { unitAmountCents: '10000', currency: 'AUD', name: 'Invoice INV-1', inactiveMessage: 'off' },
    'lf-plink-v2-test-10000-0',
  );
}

describe('SS-PLAT-567 Stripe client: expire, idempotency keys and lost answers [T-0501 review]', () => {
  it('L1 a 400 on a session that is still open is an error, not "not open"', async () => {
    const { stripe, client } = setup();
    const l = await aLink(client);
    const cs = stripe.openSession(l.id);
    stripe.reject400.add(cs);
    await expect(client.expireCheckoutSession(cs)).rejects.toBeInstanceOf(StripeApiError);
    expect(stripe.sessions.get(cs)?.status).toBe('open');
  });

  it('L1 a 400 on a session already expired or complete is "not open"; the session is read again', async () => {
    const { stripe, client } = setup();
    const l = await aLink(client);
    const done = stripe.openSession(l.id);
    const gone = stripe.openSession(l.id);
    const s1 = stripe.sessions.get(done);
    const s2 = stripe.sessions.get(gone);
    if (s1) s1.status = 'complete';
    if (s2) s2.status = 'expired';
    expect(await client.expireCheckoutSession(done)).toBe('not_open');
    expect(await client.expireCheckoutSession(gone)).toBe('not_open');
    expect(
      stripe.requests.filter(
        (r) => r.method === 'GET' && r.path.startsWith('/v1/checkout/sessions/cs_'),
      ).length,
    ).toBe(2);
  });

  it('L2 each switch-off and expire attempt has its own key, so a stored 500 is not replayed to the retry', async () => {
    const { stripe, client } = setup();
    const l = await aLink(client);
    const cs = stripe.openSession(l.id);
    stripe.storeErrors = true;
    stripe.mode = 'error';
    await expect(client.deactivatePaymentLink(l.id)).rejects.toBeInstanceOf(StripeApiError);
    await expect(client.expireCheckoutSession(cs)).rejects.toBeInstanceOf(StripeApiError);
    stripe.mode = 'ok';
    expect((await client.deactivatePaymentLink(l.id)).active).toBe(false);
    expect(await client.expireCheckoutSession(cs)).toBe('expired');
    const keys = stripe
      .posts('/v1/payment_links/')
      .concat(stripe.posts('/v1/checkout/sessions/'))
      .map((r) => r.idempotencyKey);
    expect(keys.every((k) => typeof k === 'string' && k.length > 0)).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('L3 a connection lost while the answer is read is unreachable', async () => {
    const { stripe, client } = setup();
    const l = await aLink(client);
    stripe.mode = 'cut';
    const e = await client.deactivatePaymentLink(l.id).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StripeApiError);
    expect(e).toMatchObject({ status: null, stripeCode: 'unreachable', retryable: true });
  });
});

describe('SS-PLAT-567 which stored links the check switches off [T-0501 review L4]', () => {
  const exact = {
    owed: '1375.0000',
    invoiceStatus: 'posted',
    amountDue: '1375.0000',
    currency: 'AUD',
    invoiceCurrency: 'AUD',
    paymentLink: 'stripe',
    stripeAccepted: true,
  } as const;

  it('L4 an exact, allowed link is kept', () => {
    expect(linkStaleReason(exact)).toBeNull();
  });

  it('L4 a void invoice: the link goes, even with the amount still open in the subledger', () => {
    expect(linkStaleReason({ ...exact, invoiceStatus: 'void' })).toBe('void');
  });

  it('L4 a billing format that no longer offers Stripe links: the link goes', () => {
    expect(linkStaleReason({ ...exact, paymentLink: 'none' })).toBe('format');
    expect(linkStaleReason({ ...exact, paymentLink: null })).toBe('format');
  });

  it('L4 amount, currency and accepted methods', () => {
    expect(linkStaleReason({ ...exact, owed: '1000.0000' })).toBe('amount');
    expect(linkStaleReason({ ...exact, currency: 'NZD' })).toBe('currency');
    expect(linkStaleReason({ ...exact, stripeAccepted: false })).toBe('methods');
  });
});
