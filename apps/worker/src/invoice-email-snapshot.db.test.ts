/**
 * T-0470 security re-review M-3 (DL-1700): the invoice email's subject, text and HTML body must not
 * show another seller, ABN or customer than the PDF it attaches. When the sent version has a snapshot
 * (migration 0118), all three are built from that snapshot plus the remittance block in force and
 * the payment link; only the recipients stay live. A PDF stored before 0118 that is still served (the
 * company never had a remittance account, so it printed none) has no snapshot: the email then names
 * no seller, ABN or customer at all — only the invoice number, amount due and due date of the posted
 * invoice, which cannot change — so it cannot contradict the PDF. Real PostgreSQL as lf_app, the
 * real PDF job and email handler.
 *
 * SS-PLAT-500 — after the seller's name and ABN and the customer's name change and the account is
 *   replaced, the held email's subject, text and body show the original seller, ABN and customer and
 *   the new account, like its PDF.
 * SS-PLAT-501 — a served legacy PDF's email names no seller, ABN or customer, old or new.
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

/** A fake renderer whose "PDF" carries the HTML it was given. */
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
}
function recordingOutbox(): InvoiceEventOutbox & { events: Published[] } {
  const events: Published[] = [];
  return {
    events,
    publish: async (trx, e) => {
      events.push({ id: await enqueue(trx, publisher, e), topic: e.topic });
    },
  };
}

async function fixture(): Promise<PostedInvoiceFixture> {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000005001${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  return x;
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

async function renameSellerAndBuyer(x: PostedInvoiceFixture): Promise<void> {
  await base.f.admin.query(
    `UPDATE app.company SET legal_name = 'Renamed Holdings Pty Ltd', abn = '33102417032' WHERE id = $1`,
    [x.f.companyId],
  );
  await base.f.admin.query(
    `UPDATE app.party SET legal_name = 'Other Buyer Pty Ltd' WHERE id = $1`,
    [x.partyId],
  );
}

const NEW_VALUES = ['Renamed Holdings', '33 102 417 032', '33102417032', 'Other Buyer'];

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000500100');
  h = await createOutboxHarness(base.f.tdb);
  publisher = await h.startRuntime();
}, 120_000);

afterAll(async () => {
  await h?.close();
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-500 the invoice email is built from the snapshot of the PDF it attaches [T-0470]', () => {
  it('SS-PLAT-500 after seller name, ABN and customer name change, subject, text and body show the originals with the new account', async () => {
    const x = await fixture();
    const { aud2 } = await addRemittanceAccounts(x, kms);
    const outbox = recordingOutbox();
    await run(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(x, INVOICE_PDF_REQUESTED),
    );
    await renameSellerAndBuyer(x);
    await designateRemittanceAccount(x, aud2);

    const sender = new CapturingSender();
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    outbox.events.length = 0;
    await run(x, email, await event(x, INVOICE_PDF_STORED)); // held: requests a reissue
    expect(sender.sent).toEqual([]);
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    await run(x, email, stored?.id ?? '');

    expect(sender.sent).toHaveLength(1);
    const m = sender.sent[0];
    const pdf = Buffer.from(m?.attachments?.[0]?.content ?? new Uint8Array()).toString('utf8');
    for (const [where, text] of [
      ['subject', m?.subject ?? ''],
      ['text', m?.text ?? ''],
      ['html', m?.html ?? ''],
      ['pdf', pdf],
    ] as const) {
      expect(text, where).toContain('Harbour Co Pty Ltd');
      for (const v of NEW_VALUES) expect(text, `${where} has ${v}`).not.toContain(v);
    }
    for (const text of [m?.html ?? '', pdf]) {
      expect(text).toContain('51 824 753 556');
      expect(text).toContain('Acme Pty Ltd');
      expect(text).toContain('063-000');
      expect(text).not.toContain('062-000');
    }
  }, 60_000);
});

describe('SS-PLAT-501 the email of a served PDF without a snapshot names no seller, ABN or customer [T-0470]', () => {
  it('SS-PLAT-501 a legacy PDF of a company that never had a remittance account: number, amount and due date only', async () => {
    const x = await fixture();
    const content = Buffer.from('%PDF-1.7\nlegacy, printed before the rename\n%%EOF');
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
    await renameSellerAndBuyer(x);
    const sender = new CapturingSender();
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox: recordingOutbox() }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(sender.sent).toHaveLength(1);
    const m = sender.sent[0];
    for (const [where, text] of [
      ['subject', m?.subject ?? ''],
      ['text', m?.text ?? ''],
      ['html', m?.html ?? ''],
    ] as const) {
      expect(text, where).toContain(x.invoiceNo);
      for (const v of [...NEW_VALUES, 'Harbour Co', '51 824 753 556', '51824753556', 'Acme Pty']) {
        expect(text, `${where} has ${v}`).not.toContain(v);
      }
    }
    expect(m?.text).toContain('1,375.00');
    // Re-review 3: with no seller named, the email says how to check who sent it.
    const check =
      'The attached invoice shows who it is from. If you are not expecting it, phone them on a number you already know.';
    expect(m?.text).toContain(check);
    expect(m?.html).toContain(check);
    expect(Buffer.from(m?.attachments?.[0]?.content ?? new Uint8Array()).equals(content)).toBe(
      true,
    );
  }, 60_000);
});
