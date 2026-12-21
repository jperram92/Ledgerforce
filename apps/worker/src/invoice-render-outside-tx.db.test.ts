/**
 * T-0438 (RQ-0252, DL-1603..DL-1605, ADR-0136 amendment 5): the invoice PDF renders outside its outbox
 * delivery transaction. Real PostgreSQL as lf_app through a pool this test can observe (its own
 * application_name), the real `deliver` and PDF handler, and a renderer that blocks until the test
 * releases it. Each scenario uses a fresh tenant with one posted invoice.
 *
 * SS-PLAT-425 — while Chromium renders, the delivery holds no pooled connection and no backend of the
 *   pool is in a transaction; afterwards the PDF, the stored event and the inbox row are committed.
 * SS-PLAT-426 — exactly-once with the split: a redelivery loads and renders nothing; two concurrent
 *   deliveries of one request render side by side but store one PDF and publish one stored event; a
 *   crash between render and store commits nothing and the next attempt stores once.
 * SS-PLAT-427 — the worker's pool (WORKER_DB_POOL_SIZE, back to the pre-T-0390 4) still serves that
 *   many simultaneous transactions while both render slots are rendering.
 */
import { createPool, withTenant, type Database } from '@ledgerforce/db';
import {
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import {
  createPostedInvoiceFixture,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import {
  deliver,
  enqueue,
  HandlerRegistry,
  OUTBOX_QUEUE,
  OUTBOX_RENDER_QUEUE,
  type OutboxHandler,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { Kysely, PostgresDialect, type Transaction } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { INVOICE_PDF_HANDLER, invoicePdfHandler } from './invoice-pdf-job.ts';
import { WORKER_DB_POOL_SIZE } from './pool-size.ts';

const APP_NAME = 'lf_t0438_render_probe';
const PDF = () => new TextEncoder().encode('%PDF-1.7\nT-0438\n%%EOF');

/** Blocks every render until `release()`; `entered(n)` resolves once n renders have started. */
class GateRenderer implements PdfRenderPort {
  calls = 0;
  #open = false;
  #waiters: (() => void)[] = [];
  #entries: { n: number; resolve: () => void }[] = [];
  async render(): Promise<Uint8Array> {
    this.calls++;
    for (const e of this.#entries.filter((x) => x.n <= this.calls)) e.resolve();
    if (!this.#open) await new Promise<void>((r) => this.#waiters.push(r));
    return PDF();
  }
  /** Resolves true once n renders have started, false after `ms` without them. */
  entered(n: number, ms = 10_000): Promise<boolean> {
    if (this.calls >= n) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), ms);
      this.#entries.push({
        n,
        resolve: () => {
          clearTimeout(t);
          resolve(true);
        },
      });
    });
  }
  release(): void {
    this.#open = true;
    for (const w of this.#waiters.splice(0)) w();
  }
}

let base: PostedInvoiceFixture;
let h: OutboxHarness;
let publisher: PgBoss;
let pool: ReturnType<typeof createPool>;
let db: Kysely<Database>;
const fixtures: PostedInvoiceFixture[] = [];
let seq = 0;

/** A fresh tenant with one posted invoice in the shared test database. */
async function tenant(): Promise<PostedInvoiceFixture> {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000004380${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  return x;
}

const outbox = (fail?: { next: boolean }) => ({
  publish: async (trx: Transaction<Database>, e: Parameters<typeof enqueue>[2]) => {
    if (fail?.next) {
      fail.next = false;
      throw new Error('worker killed between render and store');
    }
    await enqueue(trx, publisher, e);
  },
});

/** How often the PDF handler's load-and-render phase (`prepare`) ran. */
let prepares = 0;
const registry = (renderer: PdfRenderPort, fail?: { next: boolean }) => {
  const inner = invoicePdfHandler({ renderer, outbox: outbox(fail) });
  const counted: OutboxHandler = {
    ...inner,
    prepare: async (ctx, event) => {
      prepares++;
      return inner.prepare?.(ctx, event);
    },
  };
  return new HandlerRegistry().register(counted);
};

async function requestEvent(x: PostedInvoiceFixture): Promise<string> {
  return withTenant(db, x.f.tenantId, (trx) =>
    enqueue(trx, publisher, {
      companyId: x.f.companyId,
      topic: INVOICE_PDF_REQUESTED,
      aggregateType: 'sales_invoice',
      aggregateId: x.invoiceId,
      payload: { partyId: x.partyId },
    }),
  );
}

/** Backends of the observed pool that are inside a transaction (probe runs as the admin). */
async function poolBackendsInTransaction(): Promise<number> {
  const { rows } = await base.f.admin.query<{ n: string }>(
    `SELECT count(*) AS n FROM pg_stat_activity
      WHERE application_name = $1 AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`,
    [APP_NAME],
  );
  return Number(rows[0]?.n ?? 0);
}

const checkedOut = () => pool.totalCount - pool.idleCount;

async function stored(x: PostedInvoiceFixture) {
  const r = await base.f.admin.query<{ renditions: string; stored_events: string; inbox: string }>(
    `SELECT (SELECT count(*) FROM app.document_rendition
              WHERE tenant_id = $1 AND document_id = $2) AS renditions,
            (SELECT count(*) FROM app.outbox_event
              WHERE tenant_id = $1 AND aggregate_id = $2 AND topic = $3) AS stored_events,
            (SELECT count(*) FROM app.outbox_inbox i JOIN app.outbox_event e ON e.id = i.event_id
              WHERE e.tenant_id = $1 AND e.aggregate_id = $2 AND i.handler = $4) AS inbox`,
    [x.f.tenantId, x.invoiceId, INVOICE_PDF_STORED, INVOICE_PDF_HANDLER],
  );
  const row = r.rows[0];
  return {
    renditions: Number(row?.renditions),
    storedEvents: Number(row?.stored_events),
    inbox: Number(row?.inbox),
  };
}

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000438000');
  h = await createOutboxHarness(base.f.tdb);
  publisher = await h.startRuntime();
  pool = createPool(
    {
      connectionString: base.f.tdb.url('lf_app'),
      max: WORKER_DB_POOL_SIZE,
      application_name: APP_NAME,
    },
    { connectionErrors: 'log' },
  );
  db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}, 120_000);

afterEach(async () => {
  // Jobs of the events published here wait on the outbox queues; nothing consumes them.
  for (const q of [OUTBOX_RENDER_QUEUE, OUTBOX_QUEUE]) {
    for (const j of await h.owner.findJobs(q, { queued: true })) await h.owner.cancel(q, j.id);
  }
});

afterAll(async () => {
  await db?.destroy();
  await publisher?.stop({ graceful: false });
  await h?.close();
  for (const x of fixtures.splice(0)) await x.f.close();
  await base?.f.close();
});

describe('SS-PLAT-425 the render holds no connection or transaction [T-0438]', () => {
  it('SS-PLAT-425 while Chromium renders no pooled connection is checked out and no pool backend is in a transaction; the store then commits PDF, stored event and inbox row', async () => {
    const x = await tenant();
    const eventId = await requestEvent(x);
    const renderer = new GateRenderer();
    const delivery = deliver(db, registry(renderer), { tenantId: x.f.tenantId, eventId });
    expect(await renderer.entered(1)).toBe(true);

    const during = { checkedOut: checkedOut(), inTransaction: await poolBackendsInTransaction() };
    renderer.release();
    const result = await delivery;

    expect(during).toEqual({ checkedOut: 0, inTransaction: 0 });
    expect(result).toEqual({ handled: [INVOICE_PDF_HANDLER], skipped: [] });
    expect(await stored(x)).toEqual({ renditions: 1, storedEvents: 1, inbox: 1 });
  }, 60_000);
});

describe('SS-PLAT-426 exactly-once with the split transaction [T-0438]', () => {
  it('SS-PLAT-426 a redelivery skips without loading or rendering', async () => {
    const x = await tenant();
    const eventId = await requestEvent(x);
    const renderer = new GateRenderer();
    renderer.release();
    prepares = 0;
    await deliver(db, registry(renderer), { tenantId: x.f.tenantId, eventId });
    expect({ renders: renderer.calls, prepares }).toEqual({ renders: 1, prepares: 1 });

    const again = await deliver(db, registry(renderer), { tenantId: x.f.tenantId, eventId });
    expect(again).toEqual({ handled: [], skipped: [INVOICE_PDF_HANDLER] });
    // The inbox check skips before the invoice is loaded.
    expect({ renders: renderer.calls, prepares }).toEqual({ renders: 1, prepares: 1 });
    expect(await stored(x)).toEqual({ renditions: 1, storedEvents: 1, inbox: 1 });
  }, 60_000);

  it('SS-PLAT-426 two concurrent deliveries of one request render side by side but store one PDF and publish one stored event', async () => {
    const x = await tenant();
    const eventId = await requestEvent(x);
    const renderer = new GateRenderer();
    const job = { tenantId: x.f.tenantId, eventId };
    const both = Promise.all([
      deliver(db, registry(renderer), job),
      deliver(db, registry(renderer), job),
    ]);
    // Neither render waits on the other's transaction: both start before either is released.
    const sideBySide = await renderer.entered(2, 5_000);
    renderer.release();
    const results = await both;

    expect(sideBySide).toBe(true);
    expect(results.map((r) => r.handled.length).sort()).toEqual([0, 1]);
    expect(results.flatMap((r) => r.skipped)).toEqual([INVOICE_PDF_HANDLER]);
    expect(await stored(x)).toEqual({ renditions: 1, storedEvents: 1, inbox: 1 });
  }, 60_000);

  it('SS-PLAT-426 a crash between render and store commits nothing; the next attempt stores once', async () => {
    const x = await tenant();
    const eventId = await requestEvent(x);
    const renderer = new GateRenderer();
    renderer.release();
    const fail = { next: true };
    const job = { tenantId: x.f.tenantId, eventId };
    const errors: string[] = [];

    const crashed = await deliver(db, registry(renderer, fail), job, {
      onHandlerError: (handler) => errors.push(handler),
    }).catch((e: unknown) => e);
    expect(crashed).toMatchObject({ message: 'worker killed between render and store' });
    expect(errors).toEqual([INVOICE_PDF_HANDLER]);
    expect(await stored(x)).toEqual({ renditions: 0, storedEvents: 0, inbox: 0 });

    const retried = await deliver(db, registry(renderer, fail), job);
    expect(retried).toEqual({ handled: [INVOICE_PDF_HANDLER], skipped: [] });
    expect(renderer.calls).toBe(2);
    expect(await stored(x)).toEqual({ renditions: 1, storedEvents: 1, inbox: 1 });
  }, 60_000);
});

describe('SS-PLAT-427 the worker pool size [T-0438]', () => {
  it('SS-PLAT-427 with both render slots rendering, the worker pool still serves WORKER_DB_POOL_SIZE simultaneous transactions (pool back to the pre-T-0390 4)', async () => {
    const a = await tenant();
    const b = await tenant();
    const renderer = new GateRenderer();
    const renders = Promise.all(
      [a, b].map(async (x) =>
        deliver(db, registry(renderer), { tenantId: x.f.tenantId, eventId: await requestEvent(x) }),
      ),
    );
    expect(await renderer.entered(2)).toBe(true);

    // Every transaction waits until all of them hold a connection at once (or gives up after 5 s).
    let holding = 0;
    let allHeld: () => void = () => {};
    const barrier = new Promise<void>((r) => {
      allHeld = r;
    });
    const timedOut = Symbol('timeout');
    const others = Array.from({ length: WORKER_DB_POOL_SIZE }, () =>
      withTenant(db, a.f.tenantId, async (trx) => {
        await trx.selectNoFrom((eb) => eb.lit(1).as('one')).execute();
        holding++;
        if (holding === WORKER_DB_POOL_SIZE) allHeld();
        return Promise.race([barrier.then(() => true), new Promise((r) => setTimeout(r, 5_000))]);
      }),
    );
    const outcome = await Promise.race([
      Promise.all(others),
      new Promise((r) => setTimeout(() => r(timedOut), 6_000)),
    ]);
    const maxHeld = holding;
    renderer.release();
    await Promise.all(others);
    await renders;

    expect({ outcome, maxHeld }).toEqual({
      outcome: Array.from({ length: WORKER_DB_POOL_SIZE }, () => true),
      maxHeld: WORKER_DB_POOL_SIZE,
    });
    expect(WORKER_DB_POOL_SIZE).toBeLessThanOrEqual(4);
  }, 60_000);
});
