/**
 * T-0390 (RQ-0249, DL-1572..DL-1575, security review M-2): rendering leaves the outbox consumer and
 * the invoice email attaches the stored PDF. Real PostgreSQL as lf_app, the real outbox worker on
 * runtime pg-boss instances driven by the harness clock, a scripted renderer and a capturing sender.
 *
 * SS-PLAT-411 — ar.invoice.posted is handled on outbox.deliver without rendering; the render request
 *   goes to outbox.render grouped by tenant (ids only in the job); the render consumer stores the PDF
 *   and publishes documents.invoice_pdf.stored; one tenant's backlog takes one render slot and another
 *   tenant's render takes the next. Security review M-1 (DL-1582): with OUTBOX_RENDER_WORK
 *   (localGroupConcurrency 1) this holds even when the two render workers fetch at the same moment,
 *   which pg-boss's global groupConcurrency probe did not guarantee (both slots went to one tenant).
 * SS-PLAT-412 — the email attaches the stored rendition byte for byte (renderer that fails if called);
 *   a payment link goes in the body only; without a stored rendition the email fails retryably and
 *   sends nothing. Security review L-2: a stored event of one tenant (or company) naming another's
 *   invoice never attaches that invoice's stored PDF.
 * SS-PLAT-413 — an invoice over the size cap dead-letters at once (TOO_LARGE) without rendering,
 *   sends no email, and its one-click retry goes back to outbox.render. Security review L-1: the
 *   legacy rendering invoiceEmailHandler goes through the same cap and PDF check.
 */
import { createHash, randomUUID } from 'node:crypto';
import { INVOICE_POSTED } from '@ledgerforce/ar';
import { withTenant, type Database } from '@ledgerforce/db';
import {
  CUSTOMER_INVOICE,
  findDocumentRendition,
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  RenditionError,
  type InvoicePaymentLinkProvider,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import {
  createPostedInvoiceFixture,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import {
  invoiceEmailHandler,
  storedInvoiceEmailHandler,
  type EmailMessage,
  type EmailSender,
} from '@ledgerforce/email';
import {
  bossRequeue,
  enqueue,
  HandlerRegistry,
  OUTBOX_DEAD_LETTER_QUEUE,
  OUTBOX_QUEUE,
  OUTBOX_RENDER_QUEUE,
  OUTBOX_RENDER_WORK,
  retrySyncIssue,
  type DeliveryJob,
  type OutboxHandler,
  type SyncIssue,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import type { Transaction } from 'kysely';
import type { JobResult, PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  INVOICE_PDF_HANDLER,
  invoicePdfHandler,
  invoicePdfRequestHandler,
  type InvoiceEventOutbox,
} from './invoice-pdf-job.ts';
import { startOutboxWorker } from './outbox-worker.ts';
import { startSyncIssueWorker } from './sync-issue-worker.ts';

let x: PostedInvoiceFixture;
let y: PostedInvoiceFixture;
let h: OutboxHarness;
let publisher: PgBoss;
const running: PgBoss[] = [];

/** A renderer that counts calls and can be told to fail if called at all. */
class Renderer implements PdfRenderPort {
  calls = 0;
  failIfCalled = false;
  async render(): Promise<Uint8Array> {
    this.calls++;
    if (this.failIfCalled) throw new Error('the renderer must not be called here');
    return new TextEncoder().encode(`%PDF-1.7\nrender ${String(this.calls)}\n%%EOF`);
  }
}

class CapturingSender implements EmailSender {
  readonly sent: EmailMessage[] = [];
  async send(m: EmailMessage): Promise<string> {
    this.sent.push(m);
    return `<${String(this.sent.length)}@sink.example>`;
  }
}

const outbox: InvoiceEventOutbox = {
  publish: async (trx, e) => {
    await enqueue(trx, publisher, e);
  },
};

function registry(handlers: OutboxHandler[]): HandlerRegistry {
  const r = new HandlerRegistry();
  for (const handler of handlers) r.register(handler);
  return r;
}

const chain = (
  renderer: PdfRenderPort,
  sender: EmailSender,
  extra: { paymentLinks?: InvoicePaymentLinkProvider; maxLines?: number } = {},
) =>
  registry([
    invoicePdfRequestHandler({ outbox }),
    invoicePdfHandler({
      renderer,
      outbox,
      ...(extra.maxLines === undefined
        ? {}
        : { limits: { maxLines: extra.maxLines, maxHtmlBytes: 4 * 1024 * 1024 } }),
    }),
    storedInvoiceEmailHandler({
      sender,
      ...(extra.paymentLinks ? { paymentLinks: extra.paymentLinks } : {}),
    }),
  ]);

async function runtime(): Promise<PgBoss> {
  const b = await h.startRuntime();
  running.push(b);
  return b;
}

async function stop(b: PgBoss): Promise<void> {
  await b.stop({ graceful: true, timeout: 5_000 });
  running.splice(running.indexOf(b), 1);
}

/** One pass of a consumer (outbox.deliver or outbox.render) until `jobId` settles. */
async function pass(reg: HandlerRegistry, jobId: string, queue?: string): Promise<JobResult> {
  const w = await runtime();
  let resolve: (r: JobResult) => void = () => {};
  const settled = new Promise<JobResult>((r) => {
    resolve = r;
  });
  await startOutboxWorker({
    boss: w,
    db: h.app,
    registry: reg,
    ...(queue === undefined ? {} : { queue, ...OUTBOX_RENDER_WORK }),
    onResult: (j, r) => {
      if (j.id === jobId) resolve(r);
    },
  });
  const result = await settled;
  await stop(w);
  return result;
}

async function deadLetterPass(eventId: string): Promise<SyncIssue> {
  const w = await runtime();
  let resolve: (r: SyncIssue) => void = () => {};
  const recorded = new Promise<SyncIssue>((r) => {
    resolve = r;
  });
  await startSyncIssueWorker({
    boss: w,
    db: h.app,
    onRecorded: (issue) => {
      if (issue.eventId === eventId) resolve(issue);
    },
  });
  const issue = await recorded;
  await stop(w);
  return issue;
}

const inTenant = <R>(p: PostedInvoiceFixture, fn: (trx: Transaction<Database>) => Promise<R>) =>
  withTenant(h.app, p.f.tenantId, fn);

async function posted(p: PostedInvoiceFixture): Promise<string> {
  return inTenant(p, (trx) =>
    enqueue(trx, publisher, {
      companyId: p.f.companyId,
      topic: INVOICE_POSTED,
      aggregateType: 'sales_invoice',
      aggregateId: p.invoiceId,
      payload: { partyId: p.partyId },
    }),
  );
}

/** The ids of the events of `topic` for the fixture's invoice, oldest first. */
async function events(p: PostedInvoiceFixture, topic: string): Promise<string[]> {
  const { rows } = await p.f.admin.query<{ id: string }>(
    `SELECT id FROM app.outbox_event WHERE tenant_id = $1 AND topic = $2 AND aggregate_id = $3
      ORDER BY created_at, id`,
    [p.f.tenantId, topic, p.invoiceId],
  );
  return rows.map((r) => r.id);
}

async function jobRow(id: string) {
  const { rows } = await x.f.admin.query<{ name: string; group_id: string | null; data: unknown }>(
    'SELECT name, group_id, data FROM pgboss.job WHERE id = $1',
    [id],
  );
  return rows;
}

async function stored(p: PostedInvoiceFixture) {
  const { rows } = await p.f.admin.query<{ sha256: string; content: Buffer }>(
    `SELECT sha256, content FROM app.document_rendition WHERE tenant_id = $1 AND document_id = $2`,
    [p.f.tenantId, p.invoiceId],
  );
  return rows;
}

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

beforeAll(async () => {
  x = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000039001');
  y = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000039002', {
    tdb: x.f.tdb,
    prefix: 'YINV-',
  });
  h = await createOutboxHarness(x.f.tdb);
  publisher = await h.startRuntime();
}, 180_000);

afterEach(async () => {
  for (const b of running.splice(0)) await b.stop({ graceful: false });
  for (const q of [OUTBOX_QUEUE, OUTBOX_RENDER_QUEUE, OUTBOX_DEAD_LETTER_QUEUE]) {
    for (const j of await h.owner.findJobs(q, { queued: true })) await h.owner.cancel(q, j.id);
  }
});

afterAll(async () => {
  await publisher?.stop({ graceful: false });
  await h?.close();
  await y?.f.close();
  await x?.f.close();
});

describe('SS-PLAT-411 rendering runs on its own queue [T-0390]', () => {
  it('SS-PLAT-411 SS-PLAT-412 posted → request (no render on outbox.deliver) → render on outbox.render → stored → email with the stored PDF', async () => {
    const renderer = new Renderer();
    const sender = new CapturingSender();
    const reg = chain(renderer, sender);

    // 1. ar.invoice.posted on the outbox consumer: nothing renders, one render request is queued.
    const postedId = await posted(x);
    expect((await pass(reg, postedId)).status).toBe('completed');
    expect(renderer.calls).toBe(0);
    const [requestId] = await events(x, INVOICE_PDF_REQUESTED);
    expect(requestId).toBeDefined();
    expect(await jobRow(requestId ?? '')).toEqual([
      {
        name: OUTBOX_RENDER_QUEUE,
        group_id: x.f.tenantId,
        data: { tenantId: x.f.tenantId, eventId: requestId },
      },
    ]);

    // 2. The render consumer stores the PDF and publishes documents.invoice_pdf.stored.
    expect((await pass(reg, requestId ?? '', OUTBOX_RENDER_QUEUE)).status).toBe('completed');
    expect(renderer.calls).toBe(1);
    const [pdf] = await stored(x);
    expect(pdf).toBeDefined();
    const [storedId] = await events(x, INVOICE_PDF_STORED);
    expect((await jobRow(storedId ?? ''))[0]?.name).toBe(OUTBOX_QUEUE);

    // 3. The email: the renderer now fails if called; the attachment is the stored PDF.
    renderer.failIfCalled = true;
    expect((await pass(reg, storedId ?? '')).status).toBe('completed');
    expect(renderer.calls).toBe(1);
    expect(sender.sent).toHaveLength(1);
    const m = sender.sent[0];
    expect(m?.to).toEqual(['ap@acme.example']);
    expect(m?.subject).toBe(`Tax invoice ${x.invoiceNo} from Harbour Co Pty Ltd`);
    expect(m?.attachments).toHaveLength(1);
    const attachment = m?.attachments?.[0];
    expect(attachment?.filename).toBe(`${x.invoiceNo}.pdf`);
    expect(attachment?.contentType).toBe('application/pdf');
    expect(sha(attachment?.content ?? new Uint8Array())).toBe(pdf?.sha256);
    expect(Buffer.from(attachment?.content ?? []).equals(pdf?.content ?? Buffer.alloc(0))).toBe(
      true,
    );
  }, 90_000);

  // Kept as the record of pg-boss's ranking within ONE fetch statement (the path the first version of
  // OUTBOX_RENDER_WORK relied on). It does not cover two workers fetching at once: superseded as the
  // proof of render fairness by the M-1 test below (DL-1582).
  it('SS-PLAT-411 with groupConcurrency 1 one fetch statement takes one job per tenant; the other tenant renders next', async () => {
    const send = (p: PostedInvoiceFixture) =>
      inTenant(p, (trx) =>
        enqueue(trx, publisher, {
          companyId: p.f.companyId,
          topic: INVOICE_PDF_REQUESTED,
          aggregateType: 'sales_invoice',
          aggregateId: p.invoiceId,
          payload: { partyId: p.partyId },
        }),
      );
    const a1 = await send(x);
    const a2 = await send(x);
    const a3 = await send(x);
    const b1 = await send(y);
    const w = await runtime();
    const opts = { batchSize: 4, groupConcurrency: 1 };
    const first = await w.fetch<DeliveryJob>(OUTBOX_RENDER_QUEUE, opts);
    // Tenant A queued three before tenant B's one, yet one fetch takes one of each.
    expect(first.map((j) => j.id).sort()).toEqual([a1, b1].sort());
    // While both are active, neither tenant gets a second slot.
    expect(await w.fetch(OUTBOX_RENDER_QUEUE, opts)).toEqual([]);
    await w.complete(OUTBOX_RENDER_QUEUE, a1);
    expect((await w.fetch<DeliveryJob>(OUTBOX_RENDER_QUEUE, opts)).map((j) => j.id)).toEqual([a2]);
    await w.complete(OUTBOX_RENDER_QUEUE, [a2, b1]);
    expect((await w.fetch<DeliveryJob>(OUTBOX_RENDER_QUEUE, opts)).map((j) => j.id)).toEqual([a3]);
    await w.complete(OUTBOX_RENDER_QUEUE, a3);
  }, 60_000);
});

/** Yield to the event loop until `cond` holds (a condition wait, not a timed sleep). */
async function until(cond: () => boolean): Promise<void> {
  while (!cond()) await new Promise((r) => setImmediate(r));
}

describe('SS-PLAT-411 two render workers never run one tenant twice at once [T-0390 security review M-1]', () => {
  it('SS-PLAT-411 with OUTBOX_RENDER_WORK two workers fetching one job each at the same moment never take two jobs of one tenant; the other tenant takes the second slot', async () => {
    const TRIALS = 20;
    const violations: string[][] = [];
    const slots: string[][] = [];
    for (let trial = 0; trial < TRIALS; trial++) {
      const inFlight: string[] = [];
      let open: () => void = () => {};
      let gate = new Promise<void>((r) => {
        open = r;
      });
      let entered = 0;
      const gateHandler: OutboxHandler = {
        name: 'test.render_gate',
        topics: [INVOICE_PDF_REQUESTED],
        handle: async (_trx, e) => {
          inFlight.push(e.tenantId);
          entered++;
          if (new Set(inFlight).size < inFlight.length) violations.push([...inFlight]);
          await gate;
          inFlight.splice(inFlight.indexOf(e.tenantId), 1);
        },
      };
      const request = (p: PostedInvoiceFixture) =>
        inTenant(p, (trx) =>
          enqueue(trx, publisher, {
            companyId: p.f.companyId,
            topic: INVOICE_PDF_REQUESTED,
            aggregateType: 'sales_invoice',
            aggregateId: p.invoiceId,
            payload: { partyId: p.partyId },
          }),
        );
      const done = new Set<string>();
      const w = await runtime();
      await startOutboxWorker({
        boss: w,
        db: h.app,
        registry: registry([gateHandler]),
        queue: OUTBOX_RENDER_QUEUE,
        ...OUTBOX_RENDER_WORK,
        onResult: (j, r) => {
          if (r.status === 'completed') done.add(j.id);
        },
      });
      const workers = () => w.getWipData().filter((d) => d.name === OUTBOX_RENDER_QUEUE);
      // Every worker is inside the handler or has fetched at or after `since` (harness clock) and is
      // back to waiting (a job past the tenant's limit was put back).
      const settled = (since: number) => {
        const ws = workers();
        const busy = ws.reduce((n, d) => n + d.count, 0);
        return (
          ws.length === 2 &&
          ws.every((d) => d.count > 0 || (d.lastFetchedOn ?? -1) >= since) &&
          busy === inFlight.length
        );
      };
      const poll = async () => {
        await h.clock.tick(2_000);
        const since = h.clock.now();
        await until(() => settled(since));
      };
      // Both workers have polled the empty queue once (warm connections, polling in phase, as
      // two workers do in steady state); then tenant A queues two renders before tenant B's one
      // and the next poll makes both workers fetch one job each at the same moment.
      await until(() => settled(0) && workers().every((d) => d.count === 0));
      const ids = [await request(x), await request(x), await request(y)];
      await poll();
      // Next polls: the idle slot goes to the other tenant, never to a second job of the first.
      for (let n = 0; n < 3 && inFlight.length < 2; n++) await poll();
      slots.push([...inFlight].sort());
      // Let everything finish; every job is delivered exactly once.
      open();
      gate = Promise.resolve();
      while (done.size < ids.length) await h.clock.tick(2_000);
      expect([...done].sort()).toEqual([...ids].sort());
      expect(entered).toBe(ids.length);
      await stop(w);
    }
    expect(violations).toEqual([]);
    const both = [x.f.tenantId, y.f.tenantId].sort();
    expect(slots).toEqual(Array.from({ length: TRIALS }, () => both));
  }, 180_000);
});

describe('SS-PLAT-412 the invoice email attaches the stored PDF [T-0390]', () => {
  it('SS-PLAT-412 without a stored rendition the email fails retryably, renders nothing and sends nothing', async () => {
    const renderer = new Renderer();
    renderer.failIfCalled = true;
    const sender = new CapturingSender();
    // y's invoice has no stored PDF: a stored event made by hand (or a lost rendition).
    const eventId = await inTenant(y, (trx) =>
      enqueue(trx, publisher, {
        companyId: y.f.companyId,
        topic: INVOICE_PDF_STORED,
        aggregateType: 'sales_invoice',
        aggregateId: y.invoiceId,
        payload: { partyId: y.partyId },
      }),
    );
    expect(await stored(y)).toEqual([]);
    const r = await pass(chain(renderer, sender), eventId);
    expect(r.status).toBe('failed'); // retried with backoff, not dead-lettered
    expect(renderer.calls).toBe(0);
    expect(sender.sent).toEqual([]);
    const { rows } = await y.f.admin.query<{ error_name: string; retryable: boolean }>(
      `SELECT error_name, retryable FROM app.outbox_delivery_failure WHERE event_id = $1`,
      [eventId],
    );
    expect(rows).toEqual([{ error_name: 'RenditionMissingError', retryable: true }]);
  }, 60_000);

  it('SS-PLAT-412 with a payment link the link is in the body only; the attachment is still the stored PDF', async () => {
    const sender = new CapturingSender();
    const link = { url: 'https://pay.example/inv/ok', amountDue: '1375.0000' };
    const paymentLinks: InvoicePaymentLinkProvider = { ensure: async () => link };
    const handler = storedInvoiceEmailHandler({ sender, paymentLinks });
    const event = {
      id: '01900000-0000-7000-8000-0000000390ff',
      tenantId: y.f.tenantId,
      companyId: y.f.companyId,
      topic: INVOICE_PDF_STORED,
      aggregateType: 'sales_invoice',
      aggregateId: y.invoiceId,
      payload: { partyId: y.partyId },
      createdAt: new Date(),
    };
    // Store y's PDF first (the render step), then email it with a link; the email never renders.
    const renderer = new Renderer();
    await inTenant(y, (trx) =>
      invoicePdfHandler({ renderer, outbox }).handle(trx, {
        ...event,
        id: '01900000-0000-7000-8000-0000000390fe',
        topic: INVOICE_PDF_REQUESTED,
      }),
    );
    const [ypdf] = await stored(y);
    expect(renderer.calls).toBe(1);
    renderer.failIfCalled = true;
    await inTenant(y, (trx) => handler.handle(trx, event));
    expect(renderer.calls).toBe(1);
    expect(sender.sent).toHaveLength(1);
    const m = sender.sent[0];
    expect(m?.text).toContain('Pay online: https://pay.example/inv/ok');
    expect(m?.html).toContain('https://pay.example/inv/ok');
    expect(sha(m?.attachments?.[0]?.content ?? new Uint8Array())).toBe(ypdf?.sha256);
  }, 60_000);
});

describe("SS-PLAT-412 a stored-PDF event cannot attach another tenant's or company's PDF [T-0390 security review L-2]", () => {
  it("SS-PLAT-412 an event in tenant A naming tenant B's invoice, or in company A2 naming company A's invoice, attaches nothing and sends nothing; the lookup sees no other tenant's or company's rendition", async () => {
    // Both invoices have a stored PDF (the render step), so a leak would have bytes to attach.
    for (const p of [x, y]) {
      if ((await stored(p)).length === 0) {
        await inTenant(p, (trx) =>
          invoicePdfHandler({ renderer: new Renderer(), outbox }).handle(trx, {
            id: randomUUID(),
            tenantId: p.f.tenantId,
            companyId: p.f.companyId,
            topic: INVOICE_PDF_REQUESTED,
            aggregateType: 'sales_invoice',
            aggregateId: p.invoiceId,
            payload: { partyId: p.partyId },
            createdAt: new Date(),
          }),
        );
      }
      expect(await stored(p)).toHaveLength(1);
    }
    // A second company in tenant A (x).
    const a2 = await inTenant(x, (trx) =>
      trx
        .insertInto('app.company')
        .values({ name: 'Harbour Two Pty Ltd', base_currency: 'AUD' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );

    // The lookup itself: tenant A cannot see B's rendition (RLS), company A2 cannot see A's.
    expect(
      await inTenant(x, (trx) =>
        findDocumentRendition(trx, y.f.companyId, CUSTOMER_INVOICE, y.invoiceId),
      ),
    ).toBeNull();
    expect(
      await inTenant(x, (trx) => findDocumentRendition(trx, a2.id, CUSTOMER_INVOICE, x.invoiceId)),
    ).toBeNull();
    expect(
      await inTenant(x, (trx) =>
        findDocumentRendition(trx, x.f.companyId, CUSTOMER_INVOICE, x.invoiceId),
      ),
    ).not.toBeNull();

    // The handler: both forged events are refused before anything is attached or sent. The party is
    // not visible in that tenant or company, so it stops at NO_RECIPIENT; the lookup above is the
    // second barrier.
    const sender = new CapturingSender();
    const handler = storedInvoiceEmailHandler({ sender });
    const forged = (companyId: string, p: PostedInvoiceFixture) => ({
      id: randomUUID(),
      tenantId: x.f.tenantId,
      companyId,
      topic: INVOICE_PDF_STORED,
      aggregateType: 'sales_invoice',
      aggregateId: p.invoiceId,
      payload: { partyId: p.partyId },
      createdAt: new Date(),
    });
    const crossTenant = await inTenant(x, (trx) =>
      handler.handle(trx, forged(x.f.companyId, y)),
    ).catch((e: unknown) => e);
    expect(crossTenant).toMatchObject({ name: 'EmailError', code: 'NO_RECIPIENT' });
    const crossCompany = await inTenant(x, (trx) => handler.handle(trx, forged(a2.id, x))).catch(
      (e: unknown) => e,
    );
    expect(crossCompany).toMatchObject({ name: 'EmailError', code: 'NO_RECIPIENT' });
    expect(sender.sent).toEqual([]);
  }, 60_000);
});

describe('SS-PLAT-413 an invoice over the size cap [T-0390]', () => {
  it('SS-PLAT-413 dead-letters at once as TOO_LARGE without rendering or emailing; the one-click retry returns to outbox.render', async () => {
    const z = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000039003', {
      tdb: x.f.tdb,
      prefix: 'ZINV-',
    });
    try {
      const renderer = new Renderer();
      const sender = new CapturingSender();
      const requestId = await withTenant(h.app, z.f.tenantId, (trx) =>
        enqueue(trx, publisher, {
          companyId: z.f.companyId,
          topic: INVOICE_PDF_REQUESTED,
          aggregateType: 'sales_invoice',
          aggregateId: z.invoiceId,
          payload: { partyId: z.partyId },
        }),
      );
      const r = await pass(
        chain(renderer, sender, { maxLines: 1 }),
        requestId,
        OUTBOX_RENDER_QUEUE,
      );
      expect(r.status).toBe('deadletter');
      expect(renderer.calls).toBe(0);
      expect(await stored(z)).toEqual([]);
      expect(await events(z, INVOICE_PDF_STORED)).toEqual([]);
      expect(sender.sent).toEqual([]);

      const issue = await deadLetterPass(requestId);
      expect(issue).toMatchObject({ handler: INVOICE_PDF_HANDLER, retryable: false });
      expect(issue.errorMessage).toMatch(/2 lines; at most 1/);

      // One-click retry: the new job goes back to the render queue, grouped by tenant.
      const user = await z.f.addUser('accountant');
      const retried = await withTenant(h.app, z.f.tenantId, (trx) =>
        retrySyncIssue(trx, bossRequeue(publisher), issue.id, user),
      );
      const rows = await jobRow(retried.retryJobId ?? '');
      expect(rows.map((j) => [j.name, j.group_id])).toEqual([[OUTBOX_RENDER_QUEUE, z.f.tenantId]]);
      // With the default cap the retry renders and stores the PDF.
      const ok = await pass(chain(renderer, sender), retried.retryJobId ?? '', OUTBOX_RENDER_QUEUE);
      expect(ok.status).toBe('completed');
      expect(renderer.calls).toBe(1);
      expect(await stored(z)).toHaveLength(1);
    } finally {
      await z.f.close();
    }
  }, 90_000);
});

describe('SS-PLAT-413 the legacy rendering invoice email cannot bypass the size cap [T-0390 security review L-1]', () => {
  it('SS-PLAT-413 invoiceEmailHandler refuses an invoice over the cap (TOO_LARGE) before rendering and a renderer result that is no PDF (NOT_A_PDF); nothing is sent', async () => {
    const v = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000039004', {
      tdb: x.f.tdb,
      prefix: 'VINV-',
    });
    try {
      const sender = new CapturingSender();
      const event = {
        id: '01900000-0000-7000-8000-0000000390fd',
        tenantId: v.f.tenantId,
        companyId: v.f.companyId,
        topic: INVOICE_POSTED,
        aggregateType: 'sales_invoice',
        aggregateId: v.invoiceId,
        payload: { partyId: v.partyId },
        createdAt: new Date(),
      };
      const renderer = new Renderer();
      const capped = invoiceEmailHandler({
        sender,
        renderer,
        limits: { maxLines: 1, maxHtmlBytes: 4 * 1024 * 1024 },
      });
      const tooLarge = await withTenant(h.app, v.f.tenantId, (trx) =>
        capped.handle(trx, event),
      ).catch((e: unknown) => e);
      expect(tooLarge).toBeInstanceOf(RenditionError);
      expect(tooLarge).toMatchObject({ code: 'TOO_LARGE', retryable: false });
      expect(renderer.calls).toBe(0);

      const notPdf = { render: async () => new TextEncoder().encode('<html>no pdf</html>') };
      const unchecked = await withTenant(h.app, v.f.tenantId, (trx) =>
        invoiceEmailHandler({ sender, renderer: notPdf }).handle(trx, event),
      ).catch((e: unknown) => e);
      expect(unchecked).toMatchObject({ code: 'NOT_A_PDF' });
      expect(sender.sent).toEqual([]);
    } finally {
      await v.f.close();
    }
  }, 90_000);
});
