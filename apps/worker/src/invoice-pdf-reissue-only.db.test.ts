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
