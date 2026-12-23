/**
 * T-0470 security review M-2 and L-1 (RQ-0256 F6, DL-1695): a reissue requested by opening the PDF
 * (the API download or the Salesforce link) never leads to an email. The request carries
 * `purpose: 'reissue_only'`; the PDF job copies it onto `documents.invoice_pdf.stored`; the invoice
 * email ignores a stored event with that purpose. A stored event without a purpose (queued before
 * T-0470: every producer then was a first render) is emailed as before. A reissue-only request that
 * stores nothing new publishes no stored event. Real PostgreSQL as lf_app, the outbox's `deliver`,
 * the real PDF and email handlers.
 *
 * SS-PLAT-496 — a download-requested reissue of an invoice never emailed, one already emailed and one
 *   already paid stores the new version and sends no email; the held email's own request still
 *   sends once; an old stored event without a purpose still sends; a second reissue-only request
 *   stores nothing and publishes nothing.
 */
import { randomBytes } from 'node:crypto';
import { recordReceipt } from '@ledgerforce/ar';
import { withTenant, type Database } from '@ledgerforce/db';
import {
  findCurrentDocumentRendition,
  CUSTOMER_INVOICE,
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  requestInvoiceReissue,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import {
  addRemittanceAccounts,
  createPostedInvoiceFixture,
  designateRemittanceAccount,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import { storedInvoiceEmailHandler, type EmailMessage, type EmailSender } from '@ledgerforce/email';
import { deliver, enqueue, HandlerRegistry, type OutboxHandler } from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import type { Transaction } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { invoicePdfHandler, type InvoiceEventOutbox } from './invoice-pdf-job.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
let base: PostedInvoiceFixture;
let h: OutboxHarness;
let publisher: PgBoss;
const fixtures: PostedInvoiceFixture[] = [];
let seq = 0;

const renderer: PdfRenderPort = {
  render: async (html: string) => {
    const bsb = /06[23]-000/.exec(html)?.[0] ?? 'no-bsb';
    return new TextEncoder().encode(`%PDF-1.7\n${bsb}\n%%EOF`);
  },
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
      const id = await enqueue(trx, publisher, e);
      events.push({ id, topic: e.topic, payload: e.payload });
    },
  };
}

async function scenario() {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000004961${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  return { x, ...(await addRemittanceAccounts(x, kms)) };
}

const inApp = <R>(x: PostedInvoiceFixture, fn: (trx: Transaction<Database>) => Promise<R>) =>
  withTenant(h.app, x.f.tenantId, fn);

const event = (x: PostedInvoiceFixture, topic: string, payload: Record<string, unknown>) =>
  inApp(x, (trx) =>
    enqueue(trx, publisher, {
      companyId: x.f.companyId,
      topic,
      aggregateType: 'sales_invoice',
      aggregateId: x.invoiceId,
      payload,
    }),
  );

const run = (x: PostedInvoiceFixture, handler: OutboxHandler, eventId: string) =>
  deliver(h.app, new HandlerRegistry().register(handler), { tenantId: x.f.tenantId, eventId });

/** First render as the worker does it (posting → request → PDF job), then the first email. */
async function firstRenderAndEmail(
  x: PostedInvoiceFixture,
  outbox: ReturnType<typeof recordingOutbox>,
  sender: CapturingSender,
): Promise<void> {
  await run(
    x,
    invoicePdfHandler({ renderer, outbox, kms }),
    await event(x, INVOICE_PDF_REQUESTED, { partyId: x.partyId }),
  );
  const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
  await run(x, storedInvoiceEmailHandler({ sender, kms, outbox }), stored?.id ?? '');
}

/** What the download does, then the PDF job and the email on whatever the job published. */
async function downloadReissue(
  x: PostedInvoiceFixture,
  outbox: ReturnType<typeof recordingOutbox>,
  sender: CapturingSender,
): Promise<Published[]> {
  outbox.events.length = 0;
  expect(
    await inApp(x, (trx) =>
      requestInvoiceReissue(trx, outbox, { companyId: x.f.companyId, invoiceId: x.invoiceId }),
    ),
  ).toBe('requested');
  const request = outbox.events.at(-1);
  expect(request).toMatchObject({
    topic: INVOICE_PDF_REQUESTED,
    payload: { partyId: x.partyId, purpose: 'reissue_only' },
  });
  outbox.events.length = 0;
  await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
  const published = [...outbox.events];
  for (const e of published.filter((p) => p.topic === INVOICE_PDF_STORED)) {
    await run(x, storedInvoiceEmailHandler({ sender, kms, outbox }), e.id);
  }
  return published;
}

const version = async (x: PostedInvoiceFixture) =>
  (
    await inApp(x, (trx) =>
      findCurrentDocumentRendition(trx, x.f.companyId, CUSTOMER_INVOICE, x.invoiceId),
    )
  )?.version;

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000496100');
  h = await createOutboxHarness(base.f.tdb);
  publisher = await h.startRuntime();
}, 120_000);

afterAll(async () => {
  await h?.close();
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-496 a reissue requested by opening the PDF never emails the customer [T-0470]', () => {
  it('SS-PLAT-496 an invoice never emailed: the reissue is stored and no email is sent', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    // Stored, but never emailed (no sender then).
    await run(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(x, INVOICE_PDF_REQUESTED, { partyId: x.partyId }),
    );
    await designateRemittanceAccount(x, aud2);
    const sender = new CapturingSender();
    const published = await downloadReissue(x, outbox, sender);
    expect(await version(x)).toBe(2);
    expect(published).toEqual([
      expect.objectContaining({
        topic: INVOICE_PDF_STORED,
        payload: expect.objectContaining({ purpose: 'reissue_only' }),
      }),
    ]);
    expect(sender.sent).toEqual([]);
    // No further request is made by the email for a reissue-only event.
    expect(outbox.events.filter((e) => e.topic === INVOICE_PDF_REQUESTED)).toEqual([]);
  }, 60_000);

  it('SS-PLAT-496 an invoice already emailed: the reissue is stored and nothing more is sent', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    const sender = new CapturingSender();
    await firstRenderAndEmail(x, outbox, sender);
    expect(sender.sent).toHaveLength(1);
    await designateRemittanceAccount(x, aud2);
    await downloadReissue(x, outbox, sender);
    expect(await version(x)).toBe(2);
    expect(sender.sent).toHaveLength(1);
  }, 60_000);

  it('SS-PLAT-496 an invoice already paid: the reissue is stored and no email is sent', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await run(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(x, INVOICE_PDF_REQUESTED, { partyId: x.partyId }),
    );
    await x.f.inTenant(async (trx) => {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: x.f.companyId, code: 'ar_receipt_document', prefix: 'RCT-' })
        .onConflict((oc) => oc.doNothing())
        .execute();
      await recordReceipt(trx, {
        companyId: x.f.companyId,
        partyId: x.partyId,
        receiptDate: '2026-11-20',
        amount: '1375.00',
        method: 'eft',
        depositTo: { accountId: x.f.acct['1010'] ?? '' },
        idempotencyKey: `paid-${x.invoiceId}`,
        allocations: [{ invoiceId: x.invoiceId, amount: '1375.00' }],
      });
    });
    await designateRemittanceAccount(x, aud2);
    const sender = new CapturingSender();
    await downloadReissue(x, outbox, sender);
    expect(await version(x)).toBe(2);
    expect(sender.sent).toEqual([]);
  }, 60_000);

  it('SS-PLAT-496 the held email still sends once after its own reissue; an old stored event without a purpose still sends', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await run(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(x, INVOICE_PDF_REQUESTED, { partyId: x.partyId }),
    );
    await designateRemittanceAccount(x, aud2);
    const sender = new CapturingSender();
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    outbox.events.length = 0;
    // A stored event queued before T-0470 has no purpose: it is an invoice email.
    await run(x, email, await event(x, INVOICE_PDF_STORED, { partyId: x.partyId }));
    expect(sender.sent).toEqual([]);
    const held = outbox.events.at(-1);
    expect(held).toMatchObject({
      topic: INVOICE_PDF_REQUESTED,
      payload: { partyId: x.partyId, purpose: 'invoice_email' },
    });
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), held?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    expect(stored?.payload).toMatchObject({ purpose: 'invoice_email' });
    await run(x, email, stored?.id ?? '');
    expect(sender.sent).toHaveLength(1);
  }, 60_000);

  it('SS-PLAT-496 a reissue-only request that finds the PDF in force stores and publishes nothing', async () => {
    const { x } = await scenario();
    const outbox = recordingOutbox();
    await run(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(x, INVOICE_PDF_REQUESTED, { partyId: x.partyId }),
    );
    outbox.events.length = 0;
    const id = await event(x, INVOICE_PDF_REQUESTED, {
      partyId: x.partyId,
      purpose: 'reissue_only',
    });
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), id);
    expect(outbox.events).toEqual([]);
    expect(await version(x)).toBe(1);
  }, 60_000);
});

/**
 * T-0470 security re-review L-1 and L-2 (DL-1701): the guards no earlier test caught, and a request
 * lost without a job or a Sync issue no longer blocks an invoice for good.
 * SS-PLAT-502 — a held email is sent even when a download's reissue stored the new version first
 *   (the held email's own request then stores nothing); two concurrent download requests with none
 *   pending queue one event (the advisory lock); a request older than the age limit with no recorded
 *   failure no longer counts as pending, one with a failure still does, and the new request is
 *   reissue-only (no second email).
 */
describe('SS-PLAT-502 reissue request guards [T-0470]', () => {
  it('SS-PLAT-502 a held email is not lost when its own request finds the reissue already stored', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await run(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(x, INVOICE_PDF_REQUESTED, { partyId: x.partyId }),
    );
    const firstStored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    await designateRemittanceAccount(x, aud2);
    // A download asks for a reissue first (reissue-only, not run yet).
    outbox.events.length = 0;
    expect(
      await inApp(x, (trx) =>
        requestInvoiceReissue(trx, outbox, { companyId: x.f.companyId, invoiceId: x.invoiceId }),
      ),
    ).toBe('requested');
    const download = outbox.events.at(-1);
    // Then the email is delivered: held, it publishes its own invoice_email request.
    const sender = new CapturingSender();
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    outbox.events.length = 0;
    await run(x, email, firstStored?.id ?? '');
    const held = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    expect(held?.payload).toMatchObject({ purpose: 'invoice_email' });
    // The download's job stores version 2 (its stored event is reissue-only: no email).
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), download?.id ?? '');
    expect(await version(x)).toBe(2);
    for (const e of outbox.events.filter((p) => p.topic === INVOICE_PDF_STORED)) {
      await run(x, email, e.id);
    }
    expect(sender.sent).toEqual([]);
    // The held email's own request now stores nothing, but must still announce the PDF.
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), held?.id ?? '');
    expect(await version(x)).toBe(2);
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    expect(stored?.payload).toMatchObject({ purpose: 'invoice_email' });
    await run(x, email, stored?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    expect(
      Buffer.from(sender.sent[0]?.attachments?.[0]?.content ?? []).toString('latin1'),
    ).toContain('063-000');
  }, 60_000);

  it('SS-PLAT-502 two concurrent requests with none pending queue one event (advisory lock)', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await run(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(x, INVOICE_PDF_REQUESTED, { partyId: x.partyId }),
    );
    await designateRemittanceAccount(x, aud2);
    outbox.events.length = 0;
    const target = { companyId: x.f.companyId, invoiceId: x.invoiceId };
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let firstAsked: () => void = () => {};
    const asked = new Promise<void>((r) => {
      firstAsked = r;
    });
    const first = inApp(x, async (trx) => {
      const r = await requestInvoiceReissue(trx, outbox, target);
      firstAsked();
      await gate; // keep the first request uncommitted while the second runs
      return r;
    });
    await asked;
    let secondDone = false;
    const second = inApp(x, (trx) => requestInvoiceReissue(trx, outbox, target)).then((r) => {
      secondDone = true;
      return r;
    });
    // Let the second either finish (no lock) or wait on the first's lock.
    for (let i = 0; i < 100 && !secondDone; i++) {
      const { rows } = await base.f.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`,
      );
      if ((rows[0]?.n ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    release();
    expect([await first, await second].sort()).toEqual(['pending', 'requested']);
    const { rows } = await base.f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.outbox_event
        WHERE tenant_id = $1 AND aggregate_id = $2 AND topic = $3 AND payload->>'purpose' = 'reissue_only'`,
      [x.f.tenantId, x.invoiceId, INVOICE_PDF_REQUESTED],
    );
    expect(rows[0]?.n).toBe(1);
  }, 60_000);

  it('SS-PLAT-502 a request lost for longer than the age limit without a failure no longer blocks; one with a failure still does', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await run(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(x, INVOICE_PDF_REQUESTED, { partyId: x.partyId }),
    );
    await designateRemittanceAccount(x, aud2);
    // A reissue-only request whose job was lost 7 hours ago: no inbox row, no failure.
    const lost = await base.f.admin.query<{ id: string }>(
      `INSERT INTO app.outbox_event (tenant_id, company_id, topic, aggregate_type, aggregate_id, payload, created_at)
       VALUES ($1, $2, $3, 'sales_invoice', $4, $5::jsonb, clock_timestamp() - interval '7 hours')
       RETURNING id`,
      [
        x.f.tenantId,
        x.f.companyId,
        INVOICE_PDF_REQUESTED,
        x.invoiceId,
        JSON.stringify({ partyId: x.partyId, purpose: 'reissue_only' }),
      ],
    );
    const target = { companyId: x.f.companyId, invoiceId: x.invoiceId };
    outbox.events.length = 0;
    expect(await inApp(x, (trx) => requestInvoiceReissue(trx, outbox, target))).toBe('requested');
    expect(outbox.events.at(-1)?.payload).toMatchObject({ purpose: 'reissue_only' });
    // The new request is pending now (it is fresh).
    expect(await inApp(x, (trx) => requestInvoiceReissue(trx, outbox, target))).toBe('pending');

    // Another invoice: an old request with a recorded failure (a Sync issue) still blocks.
    const y = await scenario();
    await run(
      y.x,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(y.x, INVOICE_PDF_REQUESTED, { partyId: y.x.partyId }),
    );
    await designateRemittanceAccount(y.x, y.aud2);
    const failed = await base.f.admin.query<{ id: string }>(
      `INSERT INTO app.outbox_event (tenant_id, company_id, topic, aggregate_type, aggregate_id, payload, created_at)
       VALUES ($1, $2, $3, 'sales_invoice', $4, $5::jsonb, clock_timestamp() - interval '7 hours')
       RETURNING id`,
      [
        y.x.f.tenantId,
        y.x.f.companyId,
        INVOICE_PDF_REQUESTED,
        y.x.invoiceId,
        JSON.stringify({ partyId: y.x.partyId, purpose: 'reissue_only' }),
      ],
    );
    await base.f.admin.query(
      `INSERT INTO app.outbox_delivery_failure
         (tenant_id, event_id, handler, attempt, error_name, retryable, error_message)
       VALUES ($1, $2, 'documents.invoice_pdf', 1, 'Error', false, 'renderer unavailable')`,
      [y.x.f.tenantId, failed.rows[0]?.id],
    );
    expect(
      await inApp(y.x, (trx) =>
        requestInvoiceReissue(trx, outbox, {
          companyId: y.x.f.companyId,
          invoiceId: y.x.invoiceId,
        }),
      ),
    ).toBe('pending');
    expect(lost.rows[0]?.id).toBeDefined();
  }, 60_000);
});

/**
 * T-0470 security re-review 3 L-1 (DL-1703): a request with a recorded failure blocks new requests
 * only while an unresolved Sync issue (open or retried) exists for it or its last failure is recent.
 * SS-PLAT-502 — the reviewer's case, a 30-day-old request whose job is gone with a 30-day-old failure
 *   and no Sync issue, no longer blocks; the same with an open Sync issue still does; running both the
 *   lost and the new request stores one new version and sends no email.
 */
describe('SS-PLAT-502 a failed request blocks only while its Sync issue is unresolved or its failure is recent [T-0470]', () => {
  async function oldFailedRequest(x: PostedInvoiceFixture): Promise<string> {
    const ev = await base.f.admin.query<{ id: string }>(
      `INSERT INTO app.outbox_event (tenant_id, company_id, topic, aggregate_type, aggregate_id, payload, created_at)
       VALUES ($1, $2, $3, 'sales_invoice', $4, $5::jsonb, clock_timestamp() - interval '30 days')
       RETURNING id`,
      [
        x.f.tenantId,
        x.f.companyId,
        INVOICE_PDF_REQUESTED,
        x.invoiceId,
        JSON.stringify({ partyId: x.partyId, purpose: 'reissue_only' }),
      ],
    );
    const id = ev.rows[0]?.id ?? '';
    await base.f.admin.query(
      `INSERT INTO app.outbox_delivery_failure
         (tenant_id, event_id, handler, attempt, error_name, retryable, error_message, failed_at)
       VALUES ($1, $2, 'documents.invoice_pdf', 1, 'Error', true, 'renderer unavailable',
               clock_timestamp() - interval '30 days')`,
      [x.f.tenantId, id],
    );
    return id;
  }

  it('SS-PLAT-502 the reviewer case: 30 days old, failure 30 days old, no Sync issue — a new request is queued; no second version or email follows', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await run(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(x, INVOICE_PDF_REQUESTED, { partyId: x.partyId }),
    );
    const firstStored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    const sender = new CapturingSender();
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    await run(x, email, firstStored?.id ?? ''); // the invoice email, sent once with A
    expect(sender.sent).toHaveLength(1);
    await designateRemittanceAccount(x, aud2);
    const lost = await oldFailedRequest(x);
    const target = { companyId: x.f.companyId, invoiceId: x.invoiceId };
    outbox.events.length = 0;
    expect(await inApp(x, (trx) => requestInvoiceReissue(trx, outbox, target))).toBe('requested');
    const fresh = outbox.events.at(-1);
    expect(fresh?.payload).toMatchObject({ purpose: 'reissue_only' });
    // Both the new and (late) the lost request run: one new version, no email.
    for (const id of [fresh?.id ?? '', lost]) {
      outbox.events.length = 0;
      await run(x, invoicePdfHandler({ renderer, outbox, kms }), id);
      for (const e of outbox.events.filter((p) => p.topic === INVOICE_PDF_STORED)) {
        await run(x, email, e.id);
      }
    }
    expect(await version(x)).toBe(2);
    expect(sender.sent).toHaveLength(1);
  }, 60_000);

  it('SS-PLAT-502 the same request with an open Sync issue still blocks', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await run(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(x, INVOICE_PDF_REQUESTED, { partyId: x.partyId }),
    );
    await designateRemittanceAccount(x, aud2);
    const id = await oldFailedRequest(x);
    await base.f.admin.query(
      `INSERT INTO app.sync_issue
         (tenant_id, company_id, event_id, handler, connector, status, attempts, error_name,
          retryable, error_message, dead_letter_job_id, first_failed_at, last_failed_at)
       VALUES ($1, $2, $3, 'documents.invoice_pdf', 'documents', 'open', 1, 'Error', true,
               'renderer unavailable', gen_random_uuid(),
               clock_timestamp() - interval '30 days', clock_timestamp() - interval '30 days')`,
      [x.f.tenantId, x.f.companyId, id],
    );
    expect(
      await inApp(x, (trx) =>
        requestInvoiceReissue(trx, outbox, { companyId: x.f.companyId, invoiceId: x.invoiceId }),
      ),
    ).toBe('pending');
  }, 60_000);
});
