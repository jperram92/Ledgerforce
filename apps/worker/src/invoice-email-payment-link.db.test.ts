/**
 * T-0501 (RQ-0265, ADR-0147, DL-1772..DL-1774): the worker's invoice email offers a Stripe payment
 * link, wired through `invoiceHandlersFromEnv` with a Stripe client whose HTTP is an in-process
 * fixture (no network, no real Stripe). Real PostgreSQL as lf_app, the real PDF job, the stored
 * email, and the worker's link handlers delivered through the outbox in order.
 *
 * SS-PLAT-552 — the link is for exactly what is owed when the email is sent: it is prepared outside
 *   the email, then the email goes out once, with it. A link stored for another amount is never
 *   shown. A retry, or a second request, creates no second live link. A link deactivated earlier
 *   for the same amount is not reused (v2 key).
 * SS-PLAT-553 — a Stripe failure or a slow answer does not stop the email: it goes out after the
 *   short deadline without a link, with the other ways to pay, or the contact line when Stripe was
 *   the only one. No invoice lock is held while Stripe is called. Logs carry neither the key nor a
 *   link URL.
 * SS-PLAT-554 — links already emailed are switched off in Stripe, and their open checkout sessions
 *   expired, once the invoice is part paid, settled or credited, or Stripe is removed from the
 *   accepted methods. An exact, allowed link stays active. A Stripe failure here fails the check
 *   (retried), never an email.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  approveCreditNote,
  approveInvoice,
  CREDIT_NOTE_NUMBER_SERIES,
  createCreditNote,
  RECEIPT_NUMBER_SERIES,
  recordReceipt,
  setInvoiceSettings,
} from '@ledgerforce/ar';
import {
  ensureInvoicePaymentLink,
  PAYMENT_LINK_CHECK,
  PAYMENT_LINK_INACTIVE_MESSAGE,
  PAYMENT_LINK_REQUESTED,
  PAYMENT_LINK_SWITCH_OFF,
  storedInvoicePaymentLinks,
  StripeClient,
  stripePayoutLateMatchHandler,
} from '@ledgerforce/connector-stripe';
import {
  fakeStripePaymentLinks,
  type FakeStripeLinks,
} from '@ledgerforce/connector-stripe/testing';
import { withTenant, type Database } from '@ledgerforce/db';
import {
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import {
  addRemittanceAccounts,
  createPostedInvoiceFixture,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import { CONTACT_TO_PAY_LINE, type EmailMessage, type EmailSender } from '@ledgerforce/email';
import {
  deliver,
  deliveryRoute,
  enqueue,
  describeFailure,
  HandlerRegistry,
  ignoreSyncIssue,
  recordDeliveryFailure,
  recordSyncIssue,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql, type Transaction } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  invoiceHandlersFromEnv,
  invoicePdfHandler,
  type InvoiceEventOutbox,
} from './invoice-pdf-job.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
/**
 * A test-mode key shape the client accepts; the log check looks for it. Built at run time from
 * parts, so no key-like literal is in the source (secrets scan).
 */
const KEY = ['sk', 'test', randomBytes(12).toString('hex')].join('_');
let base: PostedInvoiceFixture;
let h: OutboxHarness;
let publisher: PgBoss;
const fixtures: PostedInvoiceFixture[] = [];
let seq = 0;

const renderer: PdfRenderPort = {
  render: async (html: string) => new TextEncoder().encode(`%PDF-1.7\n${html}\n%%EOF`),
};

class CapturingSender implements EmailSender {
  readonly sent: EmailMessage[] = [];
  async send(m: EmailMessage): Promise<string> {
    this.sent.push(m);
    return `<${String(this.sent.length)}@sink.example>`;
  }
}

interface Published {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
}
function recordingOutbox(): InvoiceEventOutbox & { events: Published[] } {
  const events: Published[] = [];
  return {
    events,
    publish: async (trx, e) => {
      events.push({ id: await enqueue(trx, publisher, e), topic: e.topic, payload: e.payload });
    },
  };
}

const inApp = <R>(x: PostedInvoiceFixture, fn: (trx: Transaction<Database>) => Promise<R>) =>
  withTenant(h.app, x.f.tenantId, fn);

const enqueueEvent = (
  x: PostedInvoiceFixture,
  topic: string,
  payload: Record<string, unknown> = { partyId: x.partyId },
  aggregate: { type: string; id: string } = { type: 'sales_invoice', id: x.invoiceId },
) =>
  inApp(x, (trx) =>
    enqueue(trx, publisher, {
      companyId: x.f.companyId,
      topic,
      aggregateType: aggregate.type,
      aggregateId: aggregate.id,
      payload,
    }),
  );

/** The worker's handler set for this test, wired as main.ts wires it. */
interface Worker {
  stripe: FakeStripeLinks;
  client: StripeClient | null;
  sender: CapturingSender;
  outbox: ReturnType<typeof recordingOutbox>;
  logs: string[];
  registry: HandlerRegistry;
  names: string[];
}
function worker(opts: { timeoutMs?: number; keyless?: boolean } = {}): Worker {
  const stripe = fakeStripePaymentLinks();
  const client = opts.keyless
    ? null
    : new StripeClient({
        secretKey: KEY,
        mode: 'test',
        http: stripe.http,
        timeoutMs: opts.timeoutMs ?? 2_000,
      });
  const sender = new CapturingSender();
  const outbox = recordingOutbox();
  const logs: string[] = [];
  const built = invoiceHandlersFromEnv(
    {},
    { sender, outbox, kms, stripe: client, log: (line) => logs.push(JSON.stringify(line)) },
  );
  const registry = new HandlerRegistry();
  for (const handler of built.handlers) registry.register(handler);
  return {
    stripe,
    client,
    sender,
    outbox,
    logs,
    registry,
    names: built.handlers.map((x) => x.name),
  };
}

/** Delivers `first`, then every event the handlers publish, in order (as the outbox would). */
async function drain(x: PostedInvoiceFixture, w: Worker, first: string): Promise<void> {
  const queue = [first];
  let seen = w.outbox.events.length;
  for (let guard = 0; queue.length > 0 && guard < 20; guard++) {
    const id = queue.shift() ?? '';
    await deliver(h.app, w.registry, { tenantId: x.f.tenantId, eventId: id });
    for (const e of w.outbox.events.slice(seen)) queue.push(e.id);
    seen = w.outbox.events.length;
  }
}

/**
 * As `drain`, but a failing delivery does not stop the others (each event is its own job): returns
 * the failures by topic (T-0501 review M2).
 */
async function drainAll(
  x: PostedInvoiceFixture,
  w: Worker,
  first: string,
): Promise<{ topic: string; error: unknown }[]> {
  const queue = [first];
  const failed: { topic: string; error: unknown }[] = [];
  let seen = w.outbox.events.length;
  for (let guard = 0; queue.length > 0 && guard < 30; guard++) {
    const id = queue.shift() ?? '';
    try {
      await deliver(h.app, w.registry, { tenantId: x.f.tenantId, eventId: id });
    } catch (error) {
      failed.push({ topic: w.outbox.events.find((e) => e.id === id)?.topic ?? '?', error });
    }
    for (const e of w.outbox.events.slice(seen)) queue.push(e.id);
    seen = w.outbox.events.length;
  }
  return failed;
}

/** Delivers one link request to the prepare handler only: its follow-up email is not delivered. */
const prepareOnly = async (x: PostedInvoiceFixture, w: Worker) =>
  deliver(h.app, w.registry, {
    tenantId: x.f.tenantId,
    eventId: await enqueueEvent(x, PAYMENT_LINK_REQUESTED),
  });

const emailOf = async (x: PostedInvoiceFixture, w: Worker) =>
  drain(x, w, await enqueueEvent(x, INVOICE_PDF_STORED));

/** A posted invoice in the STANDARD format (Stripe links) with its stored PDF; methods as given. */
async function storedInvoice(
  methods: ('bank_transfer' | 'stripe')[],
): Promise<PostedInvoiceFixture> {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000005520${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb, billingFormatCode: 'STANDARD' },
  );
  fixtures.push(x);
  await addRemittanceAccounts(x, kms);
  await x.f.inTenant((trx) =>
    setInvoiceSettings(trx, x.f.companyId, { acceptedPaymentMethods: methods }),
  );
  await deliver(
    h.app,
    new HandlerRegistry().register(invoicePdfHandler({ renderer, outbox: recordingOutbox(), kms })),
    { tenantId: x.f.tenantId, eventId: await enqueueEvent(x, INVOICE_PDF_REQUESTED) },
  );
  return x;
}

const pay = (x: PostedInvoiceFixture, amount: string) =>
  inApp(x, async (trx) => {
    await trx
      .insertInto('app.number_series')
      .values({ company_id: x.f.companyId, code: RECEIPT_NUMBER_SERIES, prefix: 'RCT-' })
      .onConflict((oc) => oc.doNothing())
      .execute();
    return recordReceipt(trx, {
      companyId: x.f.companyId,
      partyId: x.partyId,
      receiptDate: '2026-12-01',
      amount,
      method: 'eft',
      depositTo: { accountId: x.f.acct['1010'] ?? '' },
      idempotencyKey: randomUUID(),
      allocations: [{ invoiceId: x.invoiceId, amount }],
    });
  });

const creditInFull = (x: PostedInvoiceFixture) =>
  inApp(x, async (trx) => {
    await trx
      .insertInto('app.number_series')
      .values({ company_id: x.f.companyId, code: CREDIT_NOTE_NUMBER_SERIES, prefix: 'CN-' })
      .onConflict((oc) => oc.doNothing())
      .execute();
    const draft = await createCreditNote(trx, {
      companyId: x.f.companyId,
      invoiceId: x.invoiceId,
      issueDate: '2026-12-01',
      reasonCode: 'scope_reduction',
      lines: [
        { invoiceLineNo: 1, amount: '1000.00' },
        { invoiceLineNo: 2, amount: '250.00' },
      ],
    });
    await approveCreditNote(trx, { companyId: x.f.companyId, creditNoteId: draft.creditNoteId });
  });

const rows = (x: PostedInvoiceFixture) =>
  inApp(x, (trx) =>
    trx
      .selectFrom('app.stripe_payment_link')
      .select(['stripe_id', 'url', 'amount_due', 'status', 'idempotency_key'])
      .where('invoice_id', '=', x.invoiceId)
      .orderBy('created_at')
      .execute(),
  );

/** The check runs on ledger.entry.posted (any entry of the company) or on its own topic. */
const check = async (x: PostedInvoiceFixture, w: Worker, topic = 'ledger.entry.posted') =>
  drain(
    x,
    w,
    await enqueueEvent(
      x,
      topic,
      { sourceType: 'test' },
      { type: 'journal_entry', id: randomUUID() },
    ),
  );

/** Prepares the link (email then link handler) and returns the one email. */
async function emailed(x: PostedInvoiceFixture, w: Worker): Promise<EmailMessage> {
  await emailOf(x, w);
  expect(w.sender.sent).toHaveLength(1);
  const m = w.sender.sent[0];
  if (!m) throw new Error('no email');
  return m;
}

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000552000');
  h = await createOutboxHarness(base.f.tdb);
  publisher = await h.startRuntime();
}, 120_000);

afterAll(async () => {
  await h?.close();
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-552 the worker’s email offers a link for exactly what is owed [T-0501]', () => {
  // T-0501 review M3 (DL-1795) replaced "none without one": the link handlers are always
  // registered, so a request is never delivered to nobody.
  it('SS-PLAT-552 the worker wires the link handlers with or without a Stripe client', () => {
    const all = [
      'email.invoice_posted',
      'stripe.payment_link_prepare',
      'stripe.payment_link_check',
      'stripe.payment_link_switch_off',
      'stripe.payment_link_posted',
    ];
    expect(worker().names).toEqual(all);
    const without = invoiceHandlersFromEnv(
      {},
      { sender: new CapturingSender(), outbox: recordingOutbox(), kms },
    ).handlers.map((x) => x.name);
    expect(without).toEqual(all);
  });

  it('SS-PLAT-552 unpaid: the email waits for the link, then goes out once with it for $1,375.00', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    const m = await emailed(x, w);
    // The ready link also asks for a check (review I3, DL-1796).
    expect(w.outbox.events.map((e) => e.topic)).toEqual([
      PAYMENT_LINK_REQUESTED,
      INVOICE_PDF_STORED,
      PAYMENT_LINK_CHECK,
    ]);
    expect(w.outbox.events[1]?.payload['paymentLink']).toBe('ready');
    const [link] = await rows(x);
    expect(link?.status).toBe('active');
    expect(link?.amount_due).toBe('1375.0000');
    expect(link?.idempotency_key).toBe(`lf-plink-v2-${x.invoiceId}-137500-0`);
    expect(m.text).toContain(`Pay online: ${link?.url ?? 'none'}`);
    expect(m.html).toContain(`Amount due $1,375.00<br><a href="${link?.url ?? 'none'}">`);
    expect(w.stripe.posts('/v1/payment_links')).toHaveLength(1);
    // The customer who opens an old link sees why it no longer works.
    expect(w.stripe.links.get(link?.stripe_id ?? '')?.inactiveMessage).toBe(
      PAYMENT_LINK_INACTIVE_MESSAGE,
    );
  }, 60_000);

  it('SS-PLAT-552 a link stored for the full amount is never shown after a part payment; a new one for $1,000.00 is', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    // A link prepared earlier for 1,375.00 (a request that never reached its email).
    await prepareOnly(x, w);
    const [old] = await rows(x);
    await pay(x, '375.00');
    const m = await emailed(x, w);
    expect(m.text).not.toContain(old?.url ?? 'none');
    expect(m.html).not.toContain(old?.url ?? 'none');
    const all = await rows(x);
    expect(all.map((r) => [r.amount_due, r.status])).toEqual([
      ['1375.0000', 'deactivated'],
      ['1000.0000', 'active'],
    ]);
    expect(m.text).toContain(`Pay online: ${all[1]?.url ?? 'none'}`);
    expect(w.stripe.links.get(old?.stripe_id ?? '')?.active).toBe(false);
  }, 60_000);

  it('SS-PLAT-552 an email whose link no longer matches after it was prepared goes out without a link, never for more', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    await prepareOnly(x, w);
    const [old] = await rows(x);
    await pay(x, '375.00');
    // The email of a prepared link arrives after the payment: it does not ask again.
    await drain(
      x,
      w,
      await enqueueEvent(x, INVOICE_PDF_STORED, { partyId: x.partyId, paymentLink: 'ready' }),
    );
    expect(w.sender.sent).toHaveLength(1);
    const m = w.sender.sent[0];
    expect(m?.text).not.toContain(old?.url ?? 'none');
    expect(m?.text).not.toContain('Pay online');
    expect(m?.html).toContain('062-000');
  }, 60_000);

  it('SS-PLAT-552 a second request, and a retry after a rollback, create no second live link', async () => {
    const x = await storedInvoice(['stripe']);
    const w = worker();
    await prepareOnly(x, w);
    await prepareOnly(x, w);
    expect((await rows(x)).filter((r) => r.status === 'active')).toHaveLength(1);
    expect(w.stripe.posts('/v1/payment_links')).toHaveLength(1);

    // A retry after the transaction rolled back once Stripe answered: same key, same link.
    const y = await storedInvoice(['stripe']);
    const v = worker();
    let fail = true;
    const realPublish = v.outbox.publish;
    v.outbox.publish = async (trx, e) => {
      if (fail && e.topic === INVOICE_PDF_STORED) {
        fail = false;
        throw new Error('database went away');
      }
      await realPublish(trx, e);
    };
    const id = await enqueueEvent(y, PAYMENT_LINK_REQUESTED);
    await expect(
      deliver(h.app, v.registry, { tenantId: y.f.tenantId, eventId: id }),
    ).rejects.toThrow();
    await deliver(h.app, v.registry, { tenantId: y.f.tenantId, eventId: id });
    const creates = v.stripe.posts('/v1/payment_links');
    expect(creates).toHaveLength(2);
    expect(creates[0]?.idempotencyKey).toBe(creates[1]?.idempotencyKey);
    expect(v.stripe.links.size).toBe(1);
    expect((await rows(y)).filter((r) => r.status === 'active')).toHaveLength(1);
  }, 60_000);

  it('SS-PLAT-552 a link deactivated earlier for the same amount is not reused: a new live link with a new key', async () => {
    const x = await storedInvoice(['stripe']);
    const w = worker();
    await prepareOnly(x, w);
    const [first] = await rows(x);
    // As if the amount moved away and came back (100 → 60 → 100): the link for this amount is off.
    await x.f.admin.query(
      `UPDATE app.stripe_payment_link SET status = 'deactivated', deactivated_at = now() WHERE invoice_id = $1`,
      [x.invoiceId],
    );
    const inStripe = w.stripe.links.get(first?.stripe_id ?? '');
    if (inStripe) inStripe.active = false;
    await prepareOnly(x, w);
    const all = await rows(x);
    expect(all).toHaveLength(2);
    expect(all[1]?.status).toBe('active');
    expect(all[1]?.stripe_id).not.toBe(first?.stripe_id);
    expect(all[1]?.idempotency_key).toBe(`lf-plink-v2-${x.invoiceId}-137500-1`);
    expect(w.stripe.links.get(all[1]?.stripe_id ?? '')?.active).toBe(true);
  }, 60_000);

  it('SS-PLAT-552 nothing owed: no link is requested or created', async () => {
    const x = await storedInvoice(['stripe']);
    await pay(x, '1375.00');
    const w = worker();
    const m = await emailed(x, w);
    expect(w.outbox.events.map((e) => e.topic)).not.toContain(PAYMENT_LINK_REQUESTED);
    expect(w.stripe.requests).toHaveLength(0);
    expect(m.text).not.toContain('Pay online');
  }, 60_000);
});

describe('SS-PLAT-553 a failure or slow answer at Stripe neither stops the email nor holds an invoice lock [T-0501]', () => {
  it('SS-PLAT-553 Stripe fails: the email goes out without a link, with the bank details', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    w.stripe.mode = 'error';
    const m = await emailed(x, w);
    expect(w.outbox.events[1]?.payload['paymentLink']).toBe('unavailable');
    expect(m.text).not.toContain('Pay online');
    expect(m.html).toContain('062-000');
    expect(await rows(x)).toHaveLength(0);
  }, 60_000);

  it('SS-PLAT-553 Stripe is the only way to pay and does not answer: after the deadline the email goes out with the contact line', async () => {
    const x = await storedInvoice(['stripe']);
    const w = worker({ timeoutMs: 300 });
    w.stripe.mode = 'hang';
    const started = Date.now();
    const m = await emailed(x, w);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(m.text).toContain(CONTACT_TO_PAY_LINE);
    expect(m.text).not.toContain('Pay online');
  }, 60_000);

  it('SS-PLAT-553 while Stripe is being called, the invoice-email lock is free and a receipt can be allocated', async () => {
    const x = await storedInvoice(['stripe']);
    const w = worker();
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let calling = (): void => undefined;
    const called = new Promise<void>((r) => (calling = r));
    w.stripe.onRequest = async () => {
      calling();
      await gate;
    };
    const emailing = emailOf(x, w);
    try {
      await Promise.race([
        called,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Stripe was never called')), 15_000),
        ),
      ]);
      const free = await inApp(
        x,
        async (trx) =>
          (
            await sql<{ ok: boolean }>`
            SELECT pg_try_advisory_xact_lock(hashtextextended(${`lf.invoice_email:${x.invoiceId}`}, 0)) AS ok`.execute(
              trx,
            )
          ).rows[0]?.ok,
      );
      expect(free).toBe(true);
      // The open-item lock is free too: a receipt commits while Stripe has not answered.
      await pay(x, '375.00');
    } finally {
      release();
    }
    await emailing;
    // The link was prepared for 1,375.00 before the receipt; the email states 1,000.00 and does
    // not show it.
    expect(w.sender.sent).toHaveLength(1);
    expect(w.sender.sent[0]?.text).not.toContain('Pay online');
  }, 60_000);

  it('SS-PLAT-553 logs name the invoice and Stripe’s code, never the key or a link URL', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    await emailed(x, w);
    const y = await storedInvoice(['bank_transfer', 'stripe']);
    const v = worker();
    v.stripe.mode = 'error';
    await emailed(y, v);
    const logs = [...w.logs, ...v.logs].join('\n');
    expect(v.logs.join('\n')).toContain('fake_outage');
    expect(logs).not.toContain(KEY);
    expect(logs).not.toContain('https://');
    expect(logs).not.toContain('buy.stripe.com');
  }, 60_000);
});

describe('SS-PLAT-554 links already emailed stop working when they are no longer right [T-0501]', () => {
  async function linked(methods: ('bank_transfer' | 'stripe')[] = ['bank_transfer', 'stripe']) {
    const x = await storedInvoice(methods);
    const w = worker();
    await emailed(x, w);
    const [link] = await rows(x);
    const session = w.stripe.openSession(link?.stripe_id ?? '');
    return { x, w, id: link?.stripe_id ?? '', session };
  }
  const off = async (c: Awaited<ReturnType<typeof linked>>) => {
    expect(c.w.stripe.links.get(c.id)?.active).toBe(false);
    expect(c.w.stripe.sessions.get(c.session)?.status).toBe('expired');
    expect((await rows(c.x))[0]?.status).toBe('deactivated');
  };

  it('SS-PLAT-554 part paid: the $1,375.00 link is deactivated and its open session expired', async () => {
    const c = await linked();
    await pay(c.x, '375.00');
    await check(c.x, c.w);
    await off(c);
  }, 60_000);

  it('SS-PLAT-554 settled in full: the link is switched off', async () => {
    const c = await linked();
    await pay(c.x, '1375.00');
    await check(c.x, c.w);
    await off(c);
  }, 60_000);

  it('SS-PLAT-554 credited in full: the link is switched off', async () => {
    const c = await linked();
    await creditInFull(c.x);
    await check(c.x, c.w);
    await off(c);
  }, 60_000);

  it('SS-PLAT-554 Stripe removed from the accepted methods: the link is switched off on the check topic', async () => {
    const c = await linked();
    await c.x.f.inTenant((trx) =>
      setInvoiceSettings(trx, c.x.f.companyId, { acceptedPaymentMethods: ['bank_transfer'] }),
    );
    await check(c.x, c.w, PAYMENT_LINK_CHECK);
    await off(c);
  }, 60_000);

  it('SS-PLAT-554 an exact, allowed link stays active and Stripe is not called', async () => {
    const c = await linked();
    const before = c.w.stripe.requests.length;
    await check(c.x, c.w);
    expect(c.w.stripe.requests).toHaveLength(before);
    expect((await rows(c.x))[0]?.status).toBe('active');
    expect(c.w.stripe.links.get(c.id)?.active).toBe(true);
  }, 60_000);

  // T-0501 review M2 (DL-1795): the check itself calls no Stripe API; each stale link is switched
  // off by its own event, which fails, is retried and ends as a Sync issue on its own.
  it('SS-PLAT-554 Stripe fails during the switch-off: that event fails (and is retried), the row stays active, no email is touched', async () => {
    const c = await linked();
    await pay(c.x, '375.00');
    c.w.stripe.mode = 'error';
    const id = await enqueueEvent(
      c.x,
      PAYMENT_LINK_CHECK,
      {},
      { type: 'company', id: c.x.f.companyId },
    );
    const failed = await drainAll(c.x, c.w, id);
    expect(failed.map((x) => x.topic)).toEqual([PAYMENT_LINK_SWITCH_OFF]);
    expect((await rows(c.x))[0]?.status).toBe('active');
    c.w.stripe.mode = 'ok';
    const off1 = c.w.outbox.events.find((e) => e.topic === PAYMENT_LINK_SWITCH_OFF);
    await deliver(h.app, c.w.registry, { tenantId: c.x.f.tenantId, eventId: off1?.id ?? '' });
    await off(c);
    expect(c.w.sender.sent).toHaveLength(1);
  }, 60_000);
});

describe('SS-PLAT-567 T-0501 security review: one link never blocks another, no request is lost, every rule tested [T-0501]', () => {
  /** A second posted invoice of the same company in the Stripe format (the fixture's draft). */
  async function secondInvoice(x: PostedInvoiceFixture): Promise<string> {
    return inApp(x, async (trx) => {
      const fmt = await trx
        .selectFrom('app.billing_format')
        .select('id')
        .where('company_id', '=', x.f.companyId)
        .where('code', '=', 'STANDARD')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('app.sales_invoice')
        .set({ billing_format_id: fmt.id })
        .where('id', '=', x.draftId)
        .execute();
      await approveInvoice(
        trx,
        { companyId: x.f.companyId, invoiceId: x.draftId },
        {
          outbox: { publish: async () => {} },
        },
      );
      return x.draftId;
    });
  }

  const payInvoice = (x: PostedInvoiceFixture, invoiceId: string, amount: string) =>
    inApp(x, async (trx) => {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: x.f.companyId, code: RECEIPT_NUMBER_SERIES, prefix: 'RCT-' })
        .onConflict((oc) => oc.doNothing())
        .execute();
      return recordReceipt(trx, {
        companyId: x.f.companyId,
        partyId: x.partyId,
        receiptDate: '2026-12-01',
        amount,
        method: 'eft',
        depositTo: { accountId: x.f.acct['1010'] ?? '' },
        idempotencyKey: randomUUID(),
        allocations: [{ invoiceId, amount }],
      });
    });

  it('M2 a link Stripe does not know for this key fails on its own, permanently; the other stale link is still switched off and the posting event reaches every handler', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    await emailed(x, w);
    const second = await secondInvoice(x);
    await inApp(x, (trx) =>
      ensureInvoicePaymentLink(trx, w.client as StripeClient, x.f.companyId, second),
    );
    const before = await inApp(x, (trx) =>
      trx
        .selectFrom('app.stripe_payment_link')
        .select(['invoice_id', 'stripe_id'])
        .where('status', '=', 'active')
        .orderBy('invoice_id')
        .execute(),
    );
    expect(before).toHaveLength(2);
    await payInvoice(x, x.invoiceId, '1375.00');
    await payInvoice(x, second, '1375.00');
    // The first invoice's link is unknown to this key (another account, or test links after live).
    const first = before.find((r) => r.invoice_id === x.invoiceId);
    w.stripe.links.delete(first?.stripe_id ?? '');
    // A later handler on the same posting event, as main.ts registers it.
    w.registry.register(stripePayoutLateMatchHandler());
    const posted = await enqueueEvent(
      x,
      'ledger.entry.posted',
      { sourceType: 'ar_receipt' },
      { type: 'journal_entry', id: randomUUID() },
    );
    const seen = w.outbox.events.length;
    const r = await deliver(h.app, w.registry, { tenantId: x.f.tenantId, eventId: posted });
    expect(r.handled).toEqual(
      expect.arrayContaining(['stripe.payment_link_posted', 'stripe.payout.late_match']),
    );
    const check = w.outbox.events.slice(seen).filter((e) => e.topic === PAYMENT_LINK_CHECK);
    expect(check).toHaveLength(1);
    const failed = await drainAll(x, w, check[0]?.id ?? '');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.topic).toBe(PAYMENT_LINK_SWITCH_OFF);
    expect(failed[0]?.error).toMatchObject({ retryable: false, code: 'LINK_NOT_FOUND_FOR_KEY' });
    const after = await inApp(x, (trx) =>
      trx
        .selectFrom('app.stripe_payment_link')
        .select(['invoice_id', 'status'])
        .orderBy('invoice_id')
        .execute(),
    );
    expect(after.find((a) => a.invoice_id === second)?.status).toBe('deactivated');
    expect(after.find((a) => a.invoice_id === x.invoiceId)?.status).toBe('active');
    // A second check does not queue a second switch-off while the first is still undelivered.
    const again = await enqueueEvent(
      x,
      PAYMENT_LINK_CHECK,
      {},
      { type: 'company', id: x.f.companyId },
    );
    const n = w.outbox.events.filter((e) => e.topic === PAYMENT_LINK_SWITCH_OFF).length;
    await deliver(h.app, w.registry, { tenantId: x.f.tenantId, eventId: again });
    expect(w.outbox.events.filter((e) => e.topic === PAYMENT_LINK_SWITCH_OFF)).toHaveLength(n);
  }, 90_000);

  it('M2 a posting of a company with no active link publishes nothing', async () => {
    const x = await storedInvoice(['bank_transfer']);
    const w = worker();
    const id = await enqueueEvent(
      x,
      'ledger.entry.posted',
      { sourceType: 'ar_receipt' },
      {
        type: 'journal_entry',
        id: randomUUID(),
      },
    );
    await deliver(h.app, w.registry, { tenantId: x.f.tenantId, eventId: id });
    expect(w.outbox.events).toEqual([]);
  }, 60_000);

  it('M3 link requests, checks and switch-offs go to their own queue, which a worker of the previous release never takes', async () => {
    for (const topic of [PAYMENT_LINK_REQUESTED, PAYMENT_LINK_CHECK, PAYMENT_LINK_SWITCH_OFF]) {
      expect(deliveryRoute(topic, base.f.tenantId).queue).toBe('outbox.payment_link');
    }
    expect(deliveryRoute(INVOICE_PDF_STORED, base.f.tenantId).queue).toBe('outbox.deliver');
    const x = await storedInvoice(['stripe']);
    const id = await enqueueEvent(x, PAYMENT_LINK_REQUESTED);
    const job = await h.owner.getJobById('outbox.payment_link', id);
    expect(job?.state).toBe('created');
    expect(await h.owner.getJobById('outbox.deliver', id)).toBeNull();
  }, 60_000);

  it('M3 without a Stripe key: the email still goes out, with the other ways to pay; a stale link fails visibly and permanently', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker({ keyless: true });
    const m = await emailed(x, w);
    expect(w.outbox.events.map((e) => [e.topic, e.payload['paymentLink'] ?? null])).toEqual([
      [PAYMENT_LINK_REQUESTED, null],
      [INVOICE_PDF_STORED, 'unavailable'],
    ]);
    expect(m.text).not.toContain('Pay online');
    expect(m.html).toContain('062-000');
    expect(w.stripe.requests).toHaveLength(0);

    // A link made while the key was set, now stale, with the key removed.
    const y = await storedInvoice(['bank_transfer', 'stripe']);
    const keyed = worker();
    await emailed(y, keyed);
    await pay(y, '375.00');
    const v = worker({ keyless: true });
    const failed = await drainAll(
      y,
      v,
      await enqueueEvent(y, PAYMENT_LINK_CHECK, {}, { type: 'company', id: y.f.companyId }),
    );
    expect(failed.map((f) => f.topic)).toEqual([PAYMENT_LINK_SWITCH_OFF]);
    expect(failed[0]?.error).toMatchObject({ retryable: false, code: 'STRIPE_NOT_CONFIGURED' });
    expect((await rows(y))[0]?.status).toBe('active');
  }, 90_000);

  it('L2 a retry of the switch-off after Stripe stored a 500 succeeds (a new key per attempt)', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    await emailed(x, w);
    await pay(x, '375.00');
    w.stripe.storeErrors = true;
    w.stripe.mode = 'error';
    const failed = await drainAll(
      x,
      w,
      await enqueueEvent(x, PAYMENT_LINK_CHECK, {}, { type: 'company', id: x.f.companyId }),
    );
    expect(failed).toHaveLength(1);
    w.stripe.mode = 'ok';
    const off1 = w.outbox.events.find((e) => e.topic === PAYMENT_LINK_SWITCH_OFF);
    await deliver(h.app, w.registry, { tenantId: x.f.tenantId, eventId: off1?.id ?? '' });
    expect((await rows(x))[0]?.status).toBe('deactivated');
  }, 60_000);

  it('L3 a connection lost while Stripe answers: the email goes out in the same chain, without a link', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    w.stripe.mode = 'cut';
    const m = await emailed(x, w);
    expect(w.outbox.events[1]?.payload['paymentLink']).toBe('unavailable');
    expect(m.text).not.toContain('Pay online');
  }, 60_000);

  it('L4 once the invoice email is sent, a late request calls no Stripe API and publishes nothing', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    await emailed(x, w);
    const calls = w.stripe.requests.length;
    const events = w.outbox.events.length;
    await prepareOnly(x, w);
    expect(w.stripe.requests).toHaveLength(calls);
    expect(w.outbox.events).toHaveLength(events);
  }, 60_000);

  it('L4 the email never shows a stored link in another currency, even for the exact amount', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    await inApp(x, (trx) =>
      trx
        .insertInto('app.stripe_payment_link')
        .values({
          company_id: x.f.companyId,
          invoice_id: x.invoiceId,
          stripe_id: 'plink_otherccy1',
          url: 'https://buy.stripe.com/test_otherccy1',
          amount_due: '1375.0000',
          currency: 'NZD',
          livemode: false,
          status: 'active',
          idempotency_key: `lf-plink-v2-${x.invoiceId}-137500-0`,
        })
        .execute(),
    );
    const got = await inApp(x, (trx) =>
      storedInvoicePaymentLinks().lookup(trx, x.f.companyId, x.invoiceId, '1375.0000'),
    );
    expect(got).toEqual({ kind: 'missing' });
  }, 60_000);

  it('I2 a link replaced after a part payment has its open sessions expired too', async () => {
    const x = await storedInvoice(['stripe']);
    const w = worker();
    await prepareOnly(x, w);
    const [old] = await rows(x);
    const session = w.stripe.openSession(old?.stripe_id ?? '');
    await pay(x, '375.00');
    // Only the request: the replacement happens in ensure, not in a check.
    await deliver(h.app, w.registry, {
      tenantId: x.f.tenantId,
      eventId: await enqueueEvent(x, PAYMENT_LINK_REQUESTED),
    });
    expect(w.stripe.links.get(old?.stripe_id ?? '')?.active).toBe(false);
    expect(w.stripe.sessions.get(session)?.status).toBe('expired');
  }, 60_000);

  it('I3 preparing a link asks for a check, so a payment committed meanwhile switches it off', async () => {
    const x = await storedInvoice(['stripe']);
    const w = worker();
    await prepareOnly(x, w);
    expect(w.outbox.events.map((e) => e.topic)).toEqual([INVOICE_PDF_STORED, PAYMENT_LINK_CHECK]);
  }, 60_000);

  // Security re-review (review 2) N1, N2, N4 and I4 (DL-1796 addendum 1).
  const companyCheck = (x: PostedInvoiceFixture) =>
    enqueueEvent(x, PAYMENT_LINK_CHECK, {}, { type: 'company', id: x.f.companyId });
  const switchOffs = (w: Worker) =>
    w.outbox.events.filter((e) => e.topic === PAYMENT_LINK_SWITCH_OFF);

  it('N1 a switch-off whose Sync issue is ignored no longer counts as waiting: the next check asks again; an open issue is never doubled', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    await emailed(x, w);
    const [link] = await rows(x);
    w.stripe.links.delete(link?.stripe_id ?? '');
    await pay(x, '375.00');
    const failed = await drainAll(x, w, await companyCheck(x));
    expect(failed.map((f) => f.topic)).toEqual([PAYMENT_LINK_SWITCH_OFF]);
    const [first] = switchOffs(w);
    // The dead letter becomes an open Sync issue, as the worker records it.
    const issue = await inApp(x, async (trx) => {
      const failureId = await recordDeliveryFailure(trx, {
        eventId: first?.id ?? '',
        handler: 'stripe.payment_link_switch_off',
        attempt: 1,
        failure: describeFailure(failed[0]?.error),
      });
      return recordSyncIssue(trx, {
        eventId: first?.id ?? '',
        attempts: 1,
        deadLetterJobId: randomUUID(),
        output: { handler: 'stripe.payment_link_switch_off', failureId },
      });
    });
    expect(issue.handler).toBe('stripe.payment_link_switch_off');
    await deliver(h.app, w.registry, { tenantId: x.f.tenantId, eventId: await companyCheck(x) });
    expect(switchOffs(w)).toHaveLength(1);
    const person = await x.f.addUser('owner');
    await inApp(x, (trx) => ignoreSyncIssue(trx, issue.id, person, 'looked at it'));
    await deliver(h.app, w.registry, { tenantId: x.f.tenantId, eventId: await companyCheck(x) });
    expect(switchOffs(w)).toHaveLength(2);
    // The new one is waiting: no third while it is.
    await deliver(h.app, w.registry, { tenantId: x.f.tenantId, eventId: await companyCheck(x) });
    expect(switchOffs(w)).toHaveLength(2);
  }, 90_000);

  it('N4 a Retry after the person switched the link off in Stripe succeeds: the link is read, the row marked, its sessions expired', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    await emailed(x, w);
    const [link] = await rows(x);
    const id = link?.stripe_id ?? '';
    const session = w.stripe.openSession(id);
    await pay(x, '375.00');
    const fake = w.stripe.links.get(id);
    if (fake) fake.active = false;
    const posts = w.stripe.posts('/v1/payment_links/').length;
    expect(await drainAll(x, w, await companyCheck(x))).toEqual([]);
    expect((await rows(x))[0]?.status).toBe('deactivated');
    expect(w.stripe.posts('/v1/payment_links/')).toHaveLength(posts);
    expect(w.stripe.sessions.get(session)?.status).toBe('expired');
  }, 60_000);

  it('N4 the Sync issue messages say what to do and how the issue closes', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    await emailed(x, w);
    const [link] = await rows(x);
    w.stripe.links.delete(link?.stripe_id ?? '');
    await pay(x, '375.00');
    const [notFound] = await drainAll(x, w, await companyCheck(x));
    const nf = (notFound?.error as Error).message;
    expect(nf).toMatch(/another Stripe account or mode/);
    expect(nf).toMatch(/that account's key/);
    expect(nf).toMatch(/Retry/);
    expect(nf).toMatch(/raises it again/);
    expect(nf).not.toMatch(/switch it off there, then retry/i);

    const y = await storedInvoice(['bank_transfer', 'stripe']);
    await emailed(y, worker());
    await pay(y, '375.00');
    const v = worker({ keyless: true });
    const [noKey] = await drainAll(y, v, await companyCheck(y));
    const nk = (noKey?.error as Error).message;
    expect(nk).toMatch(/Set LF_STRIPE_SECRET_KEY on every worker/);
    expect(nk).toMatch(/Retry/);
    expect(nk).toMatch(/raises it again/);
    expect(nk).not.toMatch(/switch the link off in Stripe and retry/i);
  }, 90_000);

  it('I4 ensure reuses a stored link only in the invoice currency', async () => {
    const x = await storedInvoice(['stripe']);
    const w = worker();
    await prepareOnly(x, w);
    const [old] = await rows(x);
    await inApp(x, (trx) =>
      trx
        .updateTable('app.stripe_payment_link')
        .set({ currency: 'NZD' })
        .where('invoice_id', '=', x.invoiceId)
        .execute(),
    );
    const link = await inApp(x, (trx) =>
      ensureInvoicePaymentLink(trx, w.client as StripeClient, x.f.companyId, x.invoiceId),
    );
    expect(link?.stripeId).not.toBe(old?.stripe_id);
    expect(w.stripe.links.get(old?.stripe_id ?? '')?.active).toBe(false);
  }, 60_000);

  it('I4 the switch-off reads staleness again: a link exact again by then is left alone, Stripe not called', async () => {
    const x = await storedInvoice(['bank_transfer', 'stripe']);
    const w = worker();
    await emailed(x, w);
    const [link] = await rows(x);
    const row = await inApp(x, (trx) =>
      trx
        .selectFrom('app.stripe_payment_link')
        .select('id')
        .where('invoice_id', '=', x.invoiceId)
        .executeTakeFirstOrThrow(),
    );
    const calls = w.stripe.requests.length;
    await deliver(h.app, w.registry, {
      tenantId: x.f.tenantId,
      eventId: await enqueueEvent(
        x,
        PAYMENT_LINK_SWITCH_OFF,
        { invoiceId: x.invoiceId },
        { type: 'stripe_payment_link', id: row.id },
      ),
    });
    expect(w.stripe.requests).toHaveLength(calls);
    expect((await rows(x))[0]?.status).toBe('active');
    expect(w.stripe.links.get(link?.stripe_id ?? '')?.active).toBe(true);
  }, 60_000);
});
