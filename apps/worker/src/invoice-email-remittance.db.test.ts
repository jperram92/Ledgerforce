/**
 * T-0470 AC-2 and AC-3 (T-0461 security review L-3; RQ-0256 F6, DL-1685): the invoice email never
 * attaches a stored PDF whose printed remittance account is no longer in force. It sends nothing,
 * asks the render job for a fresh version, and the email that follows the reissue is the one that
 * goes — once, with the PDF and the body naming the same account. Real PostgreSQL as lf_app, the
 * outbox's own `deliver`, a fake renderer whose PDF carries the BSB its HTML prints, a capturing
 * sender.
 *
 * SS-PLAT-489 — the reviewer's steps (store with account A, approve A → B, deliver the stored event)
 *   send no email and request a reissue; the reissue's stored event sends one email whose PDF and
 *   body print B; an unchanged account and a PDF that prints none send as today; a legacy rendition
 *   (account unknown) is held, never treated as "none printed"; without an outbox the email fails
 *   retryably; the check holds the remittance designation until the email transaction ends.
 */
import { createHash, randomBytes } from 'node:crypto';
import { withTenant, type Database } from '@ledgerforce/db';
import {
  CUSTOMER_INVOICE,
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import {
  addRemittanceAccounts,
  archiveRemittanceAccount,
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
  readonly during: (() => Promise<void>) | undefined;
  constructor(during?: () => Promise<void>) {
    this.during = during;
  }
  async send(m: EmailMessage): Promise<string> {
    await this.during?.();
    this.sent.push(m);
    return `<${String(this.sent.length)}@sink.example>`;
  }
}

/** An outbox that enqueues for real and records what was published. */
function recordingOutbox(): InvoiceEventOutbox & { events: { id: string; topic: string }[] } {
  const events: { id: string; topic: string }[] = [];
  return {
    events,
    publish: async (trx, e) => {
      const id = await enqueue(trx, publisher, e);
      events.push({ id, topic: e.topic });
    },
  };
}

async function scenario() {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000004702${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  return { x, ...(await addRemittanceAccounts(x, kms)) };
}

const event = (x: PostedInvoiceFixture, topic: string) =>
  withTenant(h.app, x.f.tenantId, (trx: Transaction<Database>) =>
    enqueue(trx, publisher, {
      companyId: x.f.companyId,
      topic,
      aggregateType: 'sales_invoice',
      aggregateId: x.invoiceId,
      payload: { partyId: x.partyId },
    }),
  );

const run = (x: PostedInvoiceFixture, handler: OutboxHandler, eventId: string) =>
  deliver(h.app, new HandlerRegistry().register(handler), { tenantId: x.f.tenantId, eventId });

/** Store the invoice's PDF the way the worker does (request event → PDF handler). */
async function storePdf(x: PostedInvoiceFixture, outbox: InvoiceEventOutbox): Promise<void> {
  await run(x, invoicePdfHandler({ renderer, outbox, kms }), await event(x, INVOICE_PDF_REQUESTED));
}

const pdfText = (m: EmailMessage | undefined) =>
  Buffer.from(m?.attachments?.[0]?.content ?? new Uint8Array()).toString('latin1');

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000470200');
  h = await createOutboxHarness(base.f.tdb);
  publisher = await h.startRuntime();
}, 120_000);

afterAll(async () => {
  await h?.close();
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-489 the invoice email holds a stored PDF whose remittance account was replaced [T-0470]', () => {
  it('SS-PLAT-489 reviewer L-3: store with A, approve A → B, deliver the stored event — no email, a reissue is requested; the reissue sends one email printing B', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    await designateRemittanceAccount(x, aud2);

    const sender = new CapturingSender();
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    outbox.events.length = 0;
    await run(x, email, await event(x, INVOICE_PDF_STORED));
    expect(sender.sent).toEqual([]);
    expect(outbox.events.map((e) => e.topic)).toEqual([INVOICE_PDF_REQUESTED]);

    // The render job reissues, and its stored event drives the email.
    const request = outbox.events[0]?.id ?? '';
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request);
    expect(outbox.events.map((e) => e.topic)).toEqual([INVOICE_PDF_STORED]);
    await run(x, email, outbox.events[0]?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    const m = sender.sent[0];
    expect(pdfText(m)).toContain('063-000');
    expect(pdfText(m)).not.toContain('062-000');
    expect(m?.html).toContain('063-000');
    expect(m?.html).not.toContain('062-000');
  }, 60_000);

  it('SS-PLAT-489 with the account unchanged the stored PDF is sent as today and nothing is requested', async () => {
    const { x } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    outbox.events.length = 0;
    const sender = new CapturingSender();
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(sender.sent).toHaveLength(1);
    expect(pdfText(sender.sent[0])).toContain('062-000');
    expect(outbox.events).toEqual([]);
  }, 60_000);

  it('SS-PLAT-489 a PDF that prints no account ("none") is sent even after an account is designated', async () => {
    const { x, aud, aud2 } = await scenario();
    await archiveRemittanceAccount(x, aud);
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    await designateRemittanceAccount(x, aud2);
    outbox.events.length = 0;
    const sender = new CapturingSender();
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(sender.sent).toHaveLength(1);
    expect(pdfText(sender.sent[0])).toContain('no-bsb');
    expect(outbox.events).toEqual([]);
  }, 60_000);

  it('SS-PLAT-489 a legacy rendition (printed account unknown) is held and a reissue requested, never sent as "none printed"', async () => {
    const { x } = await scenario();
    const content = Buffer.from('%PDF-1.7\nlegacy 062-000\n%%EOF');
    await x.f.inTenant((trx) =>
      trx
        .insertInto('app.document_rendition')
        .values({
          company_id: x.f.companyId,
          document_type: CUSTOMER_INVOICE,
          document_id: x.invoiceId,
          file_name: 'legacy.pdf',
          content_type: 'application/pdf',
          size_bytes: content.length,
          sha256: createHash('sha256').update(content).digest('hex'),
          content,
          source_event_id: null,
        })
        .execute(),
    );
    const outbox = recordingOutbox();
    const sender = new CapturingSender();
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(sender.sent).toEqual([]);
    expect(outbox.events.map((e) => e.topic)).toEqual([INVOICE_PDF_REQUESTED]);
  }, 60_000);

  it('SS-PLAT-489 without an outbox to request a reissue the email fails retryably and sends nothing', async () => {
    const { x, aud2 } = await scenario();
    await storePdf(x, recordingOutbox());
    await designateRemittanceAccount(x, aud2);
    const sender = new CapturingSender();
    const err = await run(
      x,
      storedInvoiceEmailHandler({ sender, kms }),
      await event(x, INVOICE_PDF_STORED),
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'RenditionOutdatedError', retryable: true });
    expect(sender.sent).toEqual([]);
  }, 60_000);

  it('SS-PLAT-489 a change of the designation cannot commit while the email is being sent', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    let blocked: unknown = null;
    const sender = new CapturingSender(async () => {
      const c = await base.f.admin.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL lock_timeout = '300ms'`);
        blocked = await c
          .query(
            `UPDATE app.ar_settings SET remittance_bank_account_id = $1 WHERE company_id = $2`,
            [aud2, x.f.companyId],
          )
          .then(
            () => 'not blocked',
            (e: unknown) => e,
          );
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(sender.sent).toHaveLength(1);
    expect(blocked).toMatchObject({ code: '55P03' });
  }, 60_000);
});
