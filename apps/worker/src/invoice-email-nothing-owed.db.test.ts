/**
 * T-0489 security review M1 (DL-1756), on the T-0487 code: the stored invoice email states what is
 * owed when it is sent, in the HTML that most mail programs show as well as in the text. When nothing
 * is owed (paid in full, or cleared by a credit note) neither part asks for money: no "How to pay",
 * no bank details, no payment link, and the email says nothing is owed — not "paid" when a credit
 * note cleared it. Part paid and unpaid keep the payment details. Real PostgreSQL as lf_app, the real
 * PDF job and stored email handler, a designated remittance account printed with a KMS, bank transfer
 * and Stripe accepted, and a payment-link provider that would hand out a link.
 *
 * T-0487 security review I4 (the T-0489 review, DL-1757): the open-item lock alone is observable. A
 * receipt allocated while the email is being sent waits until the email transaction ends, so the
 * amount the email states is still true when it goes; without that lock (the per-invoice email lock
 * does not cover allocations) the receipt commits mid-send.
 *
 * SS-PLAT-526 — nothing owed (paid; credited): text and HTML say nothing is owed and carry no payment
 *   instructions, bank details or link; part paid: balance, total and received with the payment
 *   details; unpaid: the amount due with the payment details. The attached PDF is the stored one in
 *   every case (the document of record is not changed by the email).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  approveCreditNote,
  CREDIT_NOTE_NUMBER_SERIES,
  createCreditNote,
  RECEIPT_NUMBER_SERIES,
  recordReceipt,
  setInvoiceSettings,
} from '@ledgerforce/ar';
import { withTenant, type Database } from '@ledgerforce/db';
import {
  formatMoney,
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  type InvoicePaymentLinkProvider,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import {
  addRemittanceAccounts,
  createPostedInvoiceFixture,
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
  render: async (html: string) => new TextEncoder().encode(`%PDF-1.7\n${html}\n%%EOF`),
};

class CapturingSender implements EmailSender {
  readonly sent: EmailMessage[] = [];
  /** While set, every send waits for it (holds the email transaction open mid-send). */
  gate: Promise<void> | null = null;
  /** Called once a message is handed over (before the gate). */
  onSend: () => void = () => {};
  async send(m: EmailMessage): Promise<string> {
    this.sent.push(m);
    this.onSend();
    if (this.gate) await this.gate;
    return `<${String(this.sent.length)}@sink.example>`;
  }
}

/** Would hand out a link for any invoice: the email must not show it when nothing is owed. */
const LINK = 'https://pay.example/link/t0489';
const links: InvoicePaymentLinkProvider = {
  ensure: async () => ({ url: LINK, amountDue: '1375.0000' }),
};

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

const inApp = <R>(x: PostedInvoiceFixture, fn: (trx: Transaction<Database>) => Promise<R>) =>
  withTenant(h.app, x.f.tenantId, fn);

const event = (x: PostedInvoiceFixture, topic: string) =>
  inApp(x, (trx) =>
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

/** A posted invoice with its stored PDF (bank details printed, bank transfer and Stripe accepted). */
async function storedInvoice(): Promise<PostedInvoiceFixture> {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000005262${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  await addRemittanceAccounts(x, kms);
  await x.f.inTenant((trx) =>
    setInvoiceSettings(trx, x.f.companyId, { acceptedPaymentMethods: ['bank_transfer', 'stripe'] }),
  );
  await run(
    x,
    invoicePdfHandler({ renderer, outbox: recordingOutbox(), kms }),
    await event(x, INVOICE_PDF_REQUESTED),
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

/** A credit note for the whole invoice (1,000.00 + 250.00 net, 1,375.00 with GST). */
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

/** Sends the invoice email for the stored PDF; returns the one message. */
async function email(x: PostedInvoiceFixture): Promise<EmailMessage> {
  const sender = new CapturingSender();
  await run(
    x,
    storedInvoiceEmailHandler({ sender, kms, outbox: recordingOutbox(), paymentLinks: links }),
    await event(x, INVOICE_PDF_STORED),
  );
  expect(sender.sent).toHaveLength(1);
  const m = sender.sent[0];
  if (!m) throw new Error('no email');
  return m;
}

const parts = (m: EmailMessage) =>
  [
    ['text', m.text],
    ['html', m.html ?? ''],
  ] as const;

/** Anything that asks for or tells how to pay. */
const PAYMENT = [
  'How to pay',
  'Pay by bank transfer',
  '062-000',
  '10203040',
  'Pay online',
  LINK,
  'secure payment link',
  'Amount due:',
];
const NOTHING_OWED = 'Nothing is owed on this invoice, so there is nothing to pay.';

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000526200');
  h = await createOutboxHarness(base.f.tdb);
  publisher = await h.startRuntime();
}, 120_000);

afterAll(async () => {
  await h?.close();
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-526 the invoice email asks for money only when money is owed, in the HTML and the text [T-0487, T-0489 review M1]', () => {
  it('SS-PLAT-526 paid in full before the email: both parts say nothing is owed, with no payment instructions, bank details or link', async () => {
    const x = await storedInvoice();
    await pay(x, '1375.00');
    const m = await email(x);
    for (const [where, body] of parts(m)) {
      expect(body, where).toContain(NOTHING_OWED);
      for (const p of PAYMENT) expect(body, `${where} has ${p}`).not.toContain(p);
    }
    // The stored PDF is attached unchanged: it is the document of record.
    const pdf = Buffer.from(m.attachments?.[0]?.content ?? new Uint8Array()).toString('utf8');
    expect(pdf).toContain('How to pay');
  }, 60_000);

  it('SS-PLAT-526 cleared by a credit note: nothing is owed, never "paid", and no payment details', async () => {
    const x = await storedInvoice();
    await creditInFull(x);
    const m = await email(x);
    for (const [where, body] of parts(m)) {
      expect(body, where).toContain(NOTHING_OWED);
      expect(body.toLowerCase(), where).not.toContain('paid in full');
      for (const p of PAYMENT) expect(body, `${where} has ${p}`).not.toContain(p);
    }
  }, 60_000);

  it('SS-PLAT-526 part paid: both parts give the balance, total and received, with the payment details', async () => {
    const x = await storedInvoice();
    await pay(x, '375.00');
    const m = await email(x);
    for (const [where, body] of parts(m)) {
      expect(body, where).toContain(`Amount due: ${formatMoney('1000.0000')}`);
      expect(body, where).toContain(`payments and credits received ${formatMoney('375.0000')}`);
      expect(body, where).not.toContain(NOTHING_OWED);
    }
    expect(m.html).toContain('How to pay');
    expect(m.html).toContain('062-000');
  }, 60_000);

  it('SS-PLAT-526 unpaid: the amount due with the payment details', async () => {
    const x = await storedInvoice();
    const m = await email(x);
    expect(m.text).toContain(`Amount due: ${formatMoney('1375.0000')}`);
    for (const [where, body] of parts(m)) expect(body, where).not.toContain(NOTHING_OWED);
    expect(m.html).toContain('How to pay');
    expect(m.html).toContain('062-000');
    expect(m.html).toContain(LINK);
  }, 60_000);
});

/** Resolves after `ms` with 'pending' unless `p` settled first. */
const stillPending = (p: Promise<unknown>, ms = 800) =>
  Promise.race([
    p.then(
      () => 'settled',
      () => 'settled',
    ),
    new Promise((r) => setTimeout(() => r('pending'), ms)),
  ]);

describe('SS-PLAT-526 the amount the email states cannot change while it is sent: the open-item lock [T-0487 review I4]', () => {
  it('SS-PLAT-526 a receipt allocated to the invoice mid-send waits for the email to finish, then commits', async () => {
    const x = await storedInvoice();
    const sender = new CapturingSender();
    let release = (): void => undefined;
    sender.gate = new Promise<void>((r) => (release = r));
    let handedOver = (): void => undefined;
    const sending = new Promise<void>((r) => (handedOver = r));
    sender.onSend = () => handedOver();
    const emailing = run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox: recordingOutbox(), paymentLinks: links }),
      await event(x, INVOICE_PDF_STORED),
    );
    let paying: Promise<unknown> | undefined;
    try {
      await sending;
      paying = pay(x, '1375.00');
      expect(await stillPending(paying)).toBe('pending');
    } finally {
      release();
    }
    await emailing;
    await paying;
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]?.text).toContain(`Amount due: ${formatMoney('1375.0000')}`);
  }, 60_000);
});
