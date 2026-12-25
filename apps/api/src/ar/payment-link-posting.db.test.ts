/**
 * SS-PLAT-567 (T-0501 security review M1, DL-1794): recording a receipt and approving a credit note
 * over HTTP raise `ledger.entry.posted`, so a payment link already emailed for the old amount is
 * switched off. Real PostgreSQL as lf_app and real pg-boss (outbox harness).
 *
 * Nothing is enqueued by hand. The API runs with the same posting and document outboxes as
 * main.ts. The test then delivers every event that exists, through the handlers the worker
 * registers for these topics, until none is left. Those handlers are:
 * - the link handlers: posted, check and switch-off;
 * - the other handlers of `ledger.entry.posted`: the remittance advice and the payout late-match
 *   check.
 *
 * Expected results:
 * - The link and its open Checkout Session are off.
 * - The other handlers did nothing for these entries: no email, no Sync issue.
 * - Delivering everything again changes nothing.
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { remittanceAdviceHandler } from '@ledgerforce/ap';
import { CREDIT_NOTE_NUMBER_SERIES, RECEIPT_NUMBER_SERIES } from '@ledgerforce/ar';
import {
  ensureInvoicePaymentLink,
  PAYMENT_LINK_CHECK,
  PAYMENT_LINK_SWITCH_OFF,
  StripeClient,
  stripePaymentLinkCheckHandler,
  stripePaymentLinkPostedHandler,
  stripePaymentLinkSwitchOffHandler,
  stripePayoutLateMatchHandler,
} from '@ledgerforce/connector-stripe';
import {
  fakeStripePaymentLinks,
  type FakeStripeLinks,
} from '@ledgerforce/connector-stripe/testing';
import { withTenant } from '@ledgerforce/db';
import {
  createPostedInvoiceFixture,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import type { EmailMessage, EmailSender } from '@ledgerforce/email';
import { deliver, enqueue, HandlerRegistry, ledgerOutbox } from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { sql } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let x: PostedInvoiceFixture;
let y: PostedInvoiceFixture;
let h: OutboxHarness;
let boss: PgBoss;
const apis: Api[] = [];

class CapturingSender implements EmailSender {
  readonly sent: EmailMessage[] = [];
  async send(m: EmailMessage): Promise<string> {
    this.sent.push(m);
    return `<${String(this.sent.length)}@sink.example>`;
  }
}

interface Setup {
  x: PostedInvoiceFixture;
  api: Api;
  stripe: FakeStripeLinks;
  client: StripeClient;
  sender: CapturingSender;
  registry: HandlerRegistry;
  cookie: string;
  linkId: string;
  session: string;
}

async function setup(fx: PostedInvoiceFixture): Promise<Setup> {
  const user = randomUUID();
  await fx.f.admin.query(
    `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [user, fx.f.tenantId, `clerk-${user}@plink.test`, 'clerk'],
  );
  for (const role of ['ar_clerk', 'approver']) {
    await fx.f.admin.query(
      'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
      [fx.f.tenantId, user, role],
    );
  }
  await fx.f.inTenant(async (trx) => {
    for (const [code, prefix] of [
      [RECEIPT_NUMBER_SERIES, 'RCT-'],
      [CREDIT_NOTE_NUMBER_SERIES, 'CN-'],
    ] as const) {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: fx.f.companyId, code, prefix })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
  });
  const stripe = fakeStripePaymentLinks();
  const client = new StripeClient({
    secretKey: ['sk', 'test', randomBytes(12).toString('hex')].join('_'),
    mode: 'test',
    http: stripe.http,
  });
  // The link emailed for the full amount (prepared as the worker would), and a customer on it.
  const link = await withTenant(h.app, fx.f.tenantId, (trx) =>
    ensureInvoicePaymentLink(trx, client, fx.f.companyId, fx.invoiceId),
  );
  const linkId = link?.stripeId ?? '';
  const session = stripe.openSession(linkId);
  // As main.ts: the posting outbox and the document outbox write real events and jobs.
  const api = await createApi({
    databaseUrl: fx.f.tdb.url('lf_app'),
    sessions: {},
    postingOutbox: ledgerOutbox(boss),
    documentOutbox: { publish: async (trx, e) => void (await enqueue(trx, boss, e)) },
  });
  apis.push(api);
  if (!api.sessions) throw new Error('sessions not configured');
  const cookie = await api.sessions.create(fx.f.tenantId, {
    userId: user,
    amr: ['pwd', 'otp'],
    acr: null,
    authTime: new Date(Date.now() - 30 * 60 * 1000),
  });
  const sender = new CapturingSender();
  const outbox = { publish: async (trx: never, e: never) => void (await enqueue(trx, boss, e)) };
  const registry = new HandlerRegistry()
    .register(stripePaymentLinkPostedHandler({ outbox }))
    .register(stripePaymentLinkCheckHandler({ outbox }))
    .register(stripePaymentLinkSwitchOffHandler({ client }))
    .register(remittanceAdviceHandler({ sender }))
    .register(stripePayoutLateMatchHandler());
  return { x: fx, api, stripe, client, sender, registry, cookie, linkId, session };
}

function call(s: Setup, method: string, path: string, body?: unknown) {
  return fetch(`${s.api.url}${path}`, {
    method,
    headers: {
      'sec-fetch-site': 'same-origin',
      cookie: `lf_session=${s.cookie}`,
      'idempotency-key': `k-${randomUUID()}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Every event of the tenant, oldest first. */
const events = (s: Setup): Promise<{ id: string; topic: string }[]> =>
  s.x.f.inTenant(
    async (trx) =>
      (
        await sql<{
          id: string;
          topic: string;
        }>`SELECT id, topic FROM app.outbox_event ORDER BY created_at, id`.execute(trx)
      ).rows,
  );

/** Delivers every event not yet delivered here, until no new event appears. */
async function drain(s: Setup, done: Set<string>): Promise<{ topic: string; handled: string[] }[]> {
  const out: { topic: string; handled: string[] }[] = [];
  for (let round = 0; round < 10; round++) {
    const fresh = (await events(s)).filter((e) => !done.has(e.id));
    if (fresh.length === 0) return out;
    for (const e of fresh) {
      done.add(e.id);
      const r = await deliver(h.app, s.registry, { tenantId: s.x.f.tenantId, eventId: e.id });
      out.push({ topic: e.topic, handled: r.handled });
    }
  }
  throw new Error('events kept appearing');
}

const linkRow = (s: Setup) =>
  s.x.f.inTenant((trx) =>
    trx
      .selectFrom('app.stripe_payment_link')
      .select(['status'])
      .where('invoice_id', '=', s.x.invoiceId)
      .executeTakeFirstOrThrow(),
  );

async function expectSwitchedOffOnce(s: Setup, done: Set<string>) {
  const delivered = await drain(s, done);
  expect(delivered.map((d) => d.topic)).toEqual(
    expect.arrayContaining(['ledger.entry.posted', PAYMENT_LINK_CHECK, PAYMENT_LINK_SWITCH_OFF]),
  );
  const posted = delivered.find((d) => d.topic === 'ledger.entry.posted');
  expect(posted?.handled).toEqual(
    expect.arrayContaining([
      'stripe.payment_link_posted',
      'email.remittance_advice',
      'stripe.payout.late_match',
    ]),
  );
  expect(s.stripe.links.get(s.linkId)?.active).toBe(false);
  expect(s.stripe.sessions.get(s.session)?.status).toBe('expired');
  expect((await linkRow(s)).status).toBe('deactivated');
  // The other handlers of the posting did nothing for this entry.
  expect(s.sender.sent).toEqual([]);
  const issues = await s.x.f.inTenant(
    async (trx) => (await sql<{ id: string }>`SELECT id FROM app.sync_issue`.execute(trx)).rows,
  );
  expect(issues).toEqual([]);
  // Delivering everything again: each handler skips, Stripe is not called.
  const calls = s.stripe.requests.length;
  for (const e of await events(s)) {
    const r = await deliver(h.app, s.registry, { tenantId: s.x.f.tenantId, eventId: e.id });
    expect(r.handled).toEqual([]);
  }
  expect(s.stripe.requests).toHaveLength(calls);
}

beforeAll(async () => {
  x = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000056701', {
    billingFormatCode: 'STANDARD',
  });
  y = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000056702', {
    tdb: x.f.tdb,
    billingFormatCode: 'STANDARD',
  });
  h = await createOutboxHarness(x.f.tdb);
  boss = await h.startRuntime();
}, 240_000);

afterAll(async () => {
  for (const a of apis.splice(0)) await a.close();
  await (h as OutboxHarness | undefined)?.close();
  await (y as PostedInvoiceFixture | undefined)?.f.close();
  await (x as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-567 a receipt or credit note recorded over HTTP switches off the stale payment link [T-0501 review M1]', () => {
  it('M1 POST /ar/receipts (part payment, allocated): the $1,375.00 link and its session are switched off', async () => {
    const s = await setup(x);
    const done = new Set<string>((await events(s)).map((e) => e.id));
    const r = await call(s, 'POST', '/ar/receipts', {
      company_id: x.f.companyId,
      party_id: x.partyId,
      receipt_date: '2026-12-01',
      amount: '375.00',
      method: 'eft',
      deposit_to: { account_id: x.f.acct['1010'] },
      allocations: [{ invoice_id: x.invoiceId, amount: '375.00' }],
    });
    expect(r.status).toBe(201);
    await expectSwitchedOffOnce(s, done);
  }, 120_000);

  it('M1 POST /ar/credit-notes/:id/approve: the link is switched off', async () => {
    const s = await setup(y);
    const done = new Set<string>((await events(s)).map((e) => e.id));
    const id = randomUUID();
    const created = await call(s, 'PUT', `/ar/credit-notes/${id}`, {
      company_id: y.f.companyId,
      invoice_id: y.invoiceId,
      issue_date: '2026-12-01',
      reason_code: 'price_concession',
      lines: [{ invoice_line_no: 1, amount: '200.00' }],
    });
    expect(created.status).toBe(201);
    const approved = await call(
      s,
      'POST',
      `/ar/credit-notes/${id}/approve?company_id=${y.f.companyId}`,
    );
    expect(approved.status).toBe(200);
    await expectSwitchedOffOnce(s, done);
  }, 120_000);
});
