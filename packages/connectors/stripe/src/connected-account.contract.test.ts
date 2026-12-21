/**
 * T-0458 (T-0402 security review I1, RQ-0248 Q8, DL-1651): a signed Stripe event that carries
 * `account` comes from a connected account (stripe@19.1.0 `Event.account`, RQ-0248 S11) and is not
 * the owner company's money. It is answered `ignored` / `connected_account_event` and logged
 * (event id, type, account) before any database access and before any Stripe call.
 *
 * The bodies are signed here with a per-run secret (node:crypto, independent of the verifier). The
 * database is a guard that counts every use and refuses it; the payout client is a stub that
 * counts every call. SS-PLAT-459 (payouts), SS-PLAT-460 (refunds and every other event type).
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Database } from '@ledgerforce/db';
import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { parseStripeEvent, WebhookSignatureError } from './webhook-signature.ts';
import { handleStripeWebhook, type StripeWebhookConfig } from './webhook.ts';

const NOW = Date.UTC(2026, 11, 21, 9, 0, 0) / 1000;
const secret = `whsec_${randomBytes(24).toString('hex')}`;
const ACCOUNT = 'acct_1T0458Connected01';
const TENANT = randomUUID();
const COMPANY = randomUUID();

const sign = (body: string, t = NOW) =>
  `t=${String(t)},v1=${createHmac('sha256', secret)
    .update(`${String(t)}.${body}`)
    .digest('hex')}`;

function event(id: string, type: string, object: Record<string, unknown>, extra = {}) {
  return JSON.stringify({
    id,
    object: 'event',
    api_version: '2026-10-28.endive',
    created: NOW - 60,
    livemode: false,
    type,
    data: { object },
    ...extra,
  });
}

const payout = (status: string) => ({
  id: 'po_1T0458Connected0001',
  object: 'payout',
  amount: 135132,
  arrival_date: NOW - 3600,
  automatic: true,
  balance_transaction: 'txn_1T0458Connected01',
  currency: 'aud',
  livemode: false,
  status,
  type: 'bank_account',
  ...(status === 'failed'
    ? { failure_balance_transaction: 'txn_1T0458ConnectedFail', failure_code: 'account_closed' }
    : {}),
});

const refund = {
  id: 're_1T0458Connected0001',
  object: 'refund',
  amount: 5000,
  currency: 'aud',
  status: 'failed',
  failure_reason: 'expired_or_canceled_card',
  payment_intent: 'pi_1T0458Connected0001',
  metadata: { lf_tenant_id: TENANT, lf_company_id: COMPANY, lf_refund_id: randomUUID() },
};

const paymentIntent = {
  id: 'pi_1T0458Connected0002',
  object: 'payment_intent',
  amount_received: 125000,
  currency: 'aud',
  livemode: false,
  status: 'succeeded',
  metadata: { lf_tenant_id: TENANT, lf_company_id: COMPANY, lf_invoice_id: randomUUID() },
};

/** A database that refuses (and counts) every use, and a payout client that counts every call. */
function harness() {
  const used = { db: 0, stripe: 0 };
  const db = new Proxy(
    {},
    {
      get() {
        used.db += 1;
        throw new Error('T-0458 guard: the database was used');
      },
    },
  ) as unknown as Kysely<Database>;
  const call = () => {
    used.stripe += 1;
    return Promise.reject(new Error('T-0458 guard: Stripe was called'));
  };
  const lines: Record<string, unknown>[] = [];
  const cfg: StripeWebhookConfig = {
    secrets: [secret],
    mode: 'test',
    now: () => NOW,
    outbox: { publish: async () => {} },
    log: (l) => lines.push(l),
    payouts: {
      tenantId: TENANT,
      companyId: COMPANY,
      client: { listPayoutBalanceTransactions: call, retrieveBalanceTransaction: call },
    },
  };
  const deliver = (body: string) => handleStripeWebhook(db, Buffer.from(body), sign(body), cfg);
  return { used, lines, deliver };
}

describe('SS-PLAT-459 parseStripeEvent keeps the connected account [T-0458]', () => {
  it('SS-PLAT-459 keeps a string `account` and leaves it absent otherwise', () => {
    const withAccount = parseStripeEvent(
      event('evt_1T0458Parse01', 'payout.paid', payout('paid'), { account: ACCOUNT }),
    );
    expect(withAccount.account).toBe(ACCOUNT);
    const own = parseStripeEvent(event('evt_1T0458Parse02', 'payout.paid', payout('paid')));
    expect(own.account).toBeUndefined();
    expect('account' in own).toBe(false);
  });

  it('SS-PLAT-459 refuses an `account` that is not a connected account id', () => {
    for (const account of [null, 42, '', 'po_1T0458NotAnAcct', { id: ACCOUNT }]) {
      const body = event('evt_1T0458Parse03', 'payout.paid', payout('paid'), { account });
      expect(() => parseStripeEvent(body)).toThrow(WebhookSignatureError);
    }
  });
});

describe('SS-PLAT-459 a payout event of a connected account is ignored before any Stripe call [T-0458]', () => {
  for (const [type, status] of [
    ['payout.paid', 'paid'],
    ['payout.reconciliation_completed', 'paid'],
    ['payout.failed', 'failed'],
  ] as const) {
    it(`SS-PLAT-459 ${type}: ignored, logged, no database and no Stripe call`, async () => {
      const h = harness();
      const id = `evt_1T0458Payout${status}${String(type.length)}`;
      const out = await h.deliver(event(id, type, payout(status), { account: ACCOUNT }));
      expect(out).toEqual({ kind: 'ignored', eventId: id, reason: 'connected_account_event' });
      expect(h.used).toEqual({ db: 0, stripe: 0 });
      expect(h.lines).toEqual([
        {
          level: 'warn',
          event: 'stripe.connected_account_event_ignored',
          stripeEventId: id,
          type,
          account: ACCOUNT,
        },
      ]);
    });
  }

  it('SS-PLAT-459 the same payout event without `account` goes on (the guards see it)', async () => {
    const h = harness();
    await expect(
      h.deliver(event('evt_1T0458PayoutOwn01', 'payout.paid', payout('paid'))),
    ).rejects.toThrow(/T-0458 guard/);
    expect(h.used.db + h.used.stripe).toBeGreaterThan(0);
    expect(h.lines).toEqual([]);
  });
});

describe('SS-PLAT-460 refund and other events of a connected account are ignored the same way [T-0458]', () => {
  for (const type of ['refund.updated', 'refund.failed', 'charge.refund.updated']) {
    it(`SS-PLAT-460 ${type}: ignored, logged, no database and no Stripe call`, async () => {
      const h = harness();
      const id = `evt_1T0458Refund${String(type.length)}`;
      const out = await h.deliver(event(id, type, refund, { account: ACCOUNT }));
      expect(out).toEqual({ kind: 'ignored', eventId: id, reason: 'connected_account_event' });
      expect(h.used).toEqual({ db: 0, stripe: 0 });
      expect(h.lines).toEqual([
        {
          level: 'warn',
          event: 'stripe.connected_account_event_ignored',
          stripeEventId: id,
          type,
          account: ACCOUNT,
        },
      ]);
    });
  }

  it('SS-PLAT-460 the same refund event without `account` goes on to its tenant', async () => {
    const h = harness();
    await expect(
      h.deliver(event('evt_1T0458RefundOwn01', 'refund.failed', refund)),
    ).rejects.toThrow(/T-0458 guard/);
    expect(h.used.db).toBeGreaterThan(0);
  });

  it('SS-PLAT-460 payment_intent.succeeded of a connected account never reaches a tenant', async () => {
    const h = harness();
    const id = 'evt_1T0458PaymentIntent1';
    const out = await h.deliver(
      event(id, 'payment_intent.succeeded', paymentIntent, { account: ACCOUNT }),
    );
    expect(out).toEqual({ kind: 'ignored', eventId: id, reason: 'connected_account_event' });
    expect(h.used).toEqual({ db: 0, stripe: 0 });
    expect(h.lines).toHaveLength(1);
  });
});
