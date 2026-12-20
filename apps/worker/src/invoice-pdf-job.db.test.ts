/**
 * T-0119 (ADR-0136 rule 5, RQ-0234): the invoice PDF job. `documents.invoice_pdf` is an outbox
 * handler; its pg-boss job is the outbox delivery job, run by the real outbox worker as lf_app on a
 * runtime pg-boss instance whose time moves only through the harness clock. T-0390 (DL-1572): the
 * handler listens to `documents.invoice_pdf.requested`, which the outbox routes to the render queue
 * (`outbox.render`), so these scenarios now drive that event and queue; their assertions are as before.
 * The renderer is a fake here (the real render is in documents' invoice-rendition.db.test.ts).
 *
 * SS-PLAT-349 — the delivery stores the posted invoice's PDF once; a redelivery and a second event
 *   for the same invoice render and store nothing; the job carries no tenant data.
 * SS-PLAT-350 — a Chromium failure retries with the outbox backoff and nothing is stored; a
 *   permanent failure (not a PDF) dead-letters at once into a Sync issue, and the one-click retry
 *   stores the PDF and resolves the issue.
 */
import { withTenant, type Database } from '@ledgerforce/db';
import { INVOICE_PDF_REQUESTED, type PdfRenderPort } from '@ledgerforce/documents';
import {
  createPostedInvoiceFixture,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import {
  bossRequeue,
  deliver,
  enqueue,
  getSyncIssue,
  HandlerRegistry,
  OUTBOX_DEAD_LETTER_QUEUE,
  OUTBOX_QUEUE,
  OUTBOX_RENDER_QUEUE,
  OUTBOX_RENDER_WORK,
  retrySyncIssue,
  type DeliveryJob,
  type SyncIssue,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import type { Transaction } from 'kysely';
import type { JobResult, PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { INVOICE_PDF_HANDLER, invoicePdfHandler } from './invoice-pdf-job.ts';
import { startOutboxWorker } from './outbox-worker.ts';
import { startSyncIssueWorker } from './sync-issue-worker.ts';

let x: PostedInvoiceFixture;
let h: OutboxHarness;
const running: PgBoss[] = [];
const created: string[] = [];

/** A fake renderer whose next results are scripted (bytes or an error); default a tiny PDF. */
class ScriptedRenderer implements PdfRenderPort {
  calls = 0;
  readonly script: (Uint8Array | Error)[] = [];
  async render(): Promise<Uint8Array> {
    this.calls++;
    const next = this.script.shift();
    if (next instanceof Error) throw next;
    return next ?? new TextEncoder().encode(`%PDF-1.7\n${String(this.calls)}\n%%EOF`);
  }
}
let renderer = new ScriptedRenderer();
let publisher: PgBoss;
const outbox = {
  publish: async (trx: Transaction<Database>, e: Parameters<typeof enqueue>[2]) => {
    await enqueue(trx, publisher, e);
  },
};
const registry = () => new HandlerRegistry().register(invoicePdfHandler({ renderer, outbox }));

async function runtime(): Promise<PgBoss> {
  const b = await h.startRuntime();
  running.push(b);
  return b;
}

async function stop(b: PgBoss): Promise<void> {
  await b.stop({ graceful: true, timeout: 5_000 });
  running.splice(running.indexOf(b), 1);
}

const inApp = <R>(fn: (trx: Transaction<Database>) => Promise<R>) =>
  withTenant(h.app, x.f.tenantId, fn);

/** Publish the render request for the fixture's posted invoice as the request handler does. */
async function postedEvent(): Promise<string> {
  const boss = await runtime();
  const eventId = await inApp((trx) =>
    enqueue(trx, boss, {
      companyId: x.f.companyId,
      topic: INVOICE_PDF_REQUESTED,
      aggregateType: 'sales_invoice',
      aggregateId: x.invoiceId,
      payload: { partyId: x.partyId },
    }),
  );
  created.push(eventId);
  return eventId;
}

const job = (id: string) => h.owner.getJobById<DeliveryJob>(OUTBOX_RENDER_QUEUE, id);

async function outboxPass(jobId: string): Promise<JobResult> {
  const w = await runtime();
  let resolve: (r: JobResult) => void = () => {};
  const settled = new Promise<JobResult>((r) => {
    resolve = r;
  });
  await startOutboxWorker({
    boss: w,
    db: h.app,
    registry: registry(),
    queue: OUTBOX_RENDER_QUEUE,
    ...OUTBOX_RENDER_WORK,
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

const renditions = async () =>
  (
    await x.f.admin.query<{ file_name: string; source_event_id: string }>(
      `SELECT file_name, source_event_id FROM app.document_rendition
        WHERE tenant_id = $1 AND document_id = $2`,
      [x.f.tenantId, x.invoiceId],
    )
  ).rows;

beforeAll(async () => {
  x = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000011911');
  h = await createOutboxHarness(x.f.tdb);
  publisher = await h.startRuntime();
}, 120_000);

afterEach(async () => {
  for (const b of running.splice(0)) await b.stop({ graceful: false });
  for (const id of created.splice(0)) {
    const j = await job(id);
    if (j && (j.state === 'created' || j.state === 'retry')) {
      await h.owner.cancel(OUTBOX_RENDER_QUEUE, id);
    }
  }
  // The stored events the handler publishes (T-0390) wait on outbox.deliver; nothing consumes them.
  for (const j of await h.owner.findJobs(OUTBOX_QUEUE, { queued: true })) {
    await h.owner.cancel(OUTBOX_QUEUE, j.id);
  }
  for (const j of await h.owner.findJobs(OUTBOX_DEAD_LETTER_QUEUE, { queued: true })) {
    await h.owner.cancel(OUTBOX_DEAD_LETTER_QUEUE, j.id);
  }
  renderer = new ScriptedRenderer();
});

afterAll(async () => {
  await publisher?.stop({ graceful: false });
  await h?.close();
  await x?.f.close();
});

describe('SS-PLAT-350 invoice PDF job failures [T-0119]', () => {
  it('SS-PLAT-350 a Chromium failure retries with backoff and stores nothing; a permanent failure becomes a Sync issue whose retry stores the PDF', async () => {
    const eventId = await postedEvent();
    renderer.script.push(new Error('PDF render exceeded 30000 ms'));
    const first = await outboxPass(eventId);
    expect(first.status).toBe('failed'); // retryable: pg-boss retries it
    expect((await job(eventId))?.state).toBe('retry');
    expect(await renditions()).toEqual([]);

    // The retry renders something that is not a PDF: permanent, dead-lettered at once.
    const due = await job(eventId);
    await h.clock.setTime((due?.startAfter.getTime() ?? h.clock.now()) + 1_000);
    renderer.script.push(new TextEncoder().encode('<html>'));
    const second = await outboxPass(eventId);
    expect(second.status).toBe('deadletter');
    expect(renderer.calls).toBe(2);
    expect(await renditions()).toEqual([]);

    const issue = await deadLetterPass(eventId);
    expect(issue).toMatchObject({
      eventId,
      handler: INVOICE_PDF_HANDLER,
      status: 'open',
      attempts: 2,
      retryable: false,
    });
    expect(issue.errorMessage).toMatch(/no PDF/);

    // One-click retry re-queues the delivery; a good render stores the PDF and resolves the issue.
    const user = await x.f.addUser('accountant');
    const boss = await runtime();
    const retried = await inApp((trx) => retrySyncIssue(trx, bossRequeue(boss), issue.id, user));
    created.push(retried.retryJobId ?? '');
    expect((await outboxPass(retried.retryJobId ?? '')).status).toBe('completed');
    expect(await renditions()).toEqual([
      { file_name: `${x.invoiceNo}.pdf`, source_event_id: eventId },
    ]);
    expect((await x.f.inTenant((trx) => getSyncIssue(trx, issue.id)))?.status).toBe('resolved');
  }, 60_000);
});

describe('SS-PLAT-349 invoice PDF job [T-0119]', () => {
  it('SS-PLAT-349 the delivery stores the PDF once; redelivery and a second event for the invoice render nothing', async () => {
    // The failure test above may already have stored this invoice's PDF; this test checks "once".
    const before = (await renditions()).length;
    const eventId = await postedEvent();
    const data = (await job(eventId))?.data;
    expect(data).toEqual({ tenantId: x.f.tenantId, eventId }); // ids only, no tenant data
    expect((await outboxPass(eventId)).status).toBe('completed');
    const after = await renditions();
    expect(after).toHaveLength(1);
    expect(renderer.calls).toBe(before === 0 ? 1 : 0);

    // Redelivery of the same event: the inbox row skips the handler.
    const again = await deliver(h.app, registry(), { tenantId: x.f.tenantId, eventId });
    expect(again).toEqual({ handled: [], skipped: [INVOICE_PDF_HANDLER] });
    // A second event for the same invoice: handled, but the stored PDF is kept and nothing renders.
    const second = await postedEvent();
    expect((await outboxPass(second)).status).toBe('completed');
    expect(await renditions()).toEqual(after);
    expect(renderer.calls).toBe(before === 0 ? 1 : 0);
  }, 60_000);

  it('SS-PLAT-349 an event without a company is refused permanently (dead letter, no render)', async () => {
    const handler = invoicePdfHandler({ renderer, outbox });
    const err = await inApp((trx) =>
      handler.handle(trx, {
        id: '01900000-0000-7000-8000-0000000119ff',
        tenantId: x.f.tenantId,
        companyId: null,
        topic: INVOICE_PDF_REQUESTED,
        aggregateType: 'sales_invoice',
        aggregateId: x.invoiceId,
        payload: {},
        createdAt: new Date(),
      }),
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'RenditionError', retryable: false });
    expect(renderer.calls).toBe(0);
  });
});
