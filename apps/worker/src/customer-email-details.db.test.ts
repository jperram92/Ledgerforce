/**
 * T-0489 (RQ-0260, DL-1733, DL-1734): customer emails say what the issued invoice says. Real
 * PostgreSQL as lf_app, the real PDF job, invoice email and reminder handlers, receipts posted
 * through the engine.
 *
 * SS-PLAT-523 — the overdue reminder names the seller as on the invoice the customer holds (the
 *   snapshot of the PDF version in force), also after the company is renamed. When LedgerForce never
 *   stored or sent a PDF of the invoice there is nothing to contradict: it names the seller from the
 *   company's current settings and does not say "the invoice we sent" (T-0489 review L2, DL-1770).
 *   Only a PDF whose seller is unknown (stored before snapshots, or an invoice email sent without a
 *   stored PDF) gets the nameless reminder, in the reviewer's wording. The reminder states what is
 *   owed when it is sent, under the open-item lock, and is not sent when nothing is (review L1).
 * T-0489 review L3, I2 (DL-1770): when something is owed and the invoice email can show no way to
 *   pay, it says to contact the business; it never mentions a card link that is switched off.
 * SS-PLAT-524 — the invoice email states the balance owing when it is sent (part paid: also the
 *   total and what was received; nothing owed: "Nothing is owed on this invoice", no payment link, in
 *   the text and the HTML — T-0489 security review M1, I3, DL-1756), and a payment link is
 *   offered only when Stripe is allowed by both the PDF's printed methods and the company's live
 *   accepted methods (none saved on either side = the billing format decides, as before).
 */
import { createHash, randomUUID } from 'node:crypto';
import { RECEIPT_NUMBER_SERIES, recordReceipt } from '@ledgerforce/ar';
import { withTenant, type Database } from '@ledgerforce/db';
import {
  CUSTOMER_INVOICE,
  formatMoney,
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  type InvoicePaymentLinkProvider,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import {
  createPostedInvoiceFixture,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import {
  CONTACT_TO_PAY_LINE,
  NOTHING_OWED_NOTE,
  REMINDER_QUEUED_TOPIC,
  reminderEmailHandler,
  storedInvoiceEmailHandler,
  type EmailMessage,
  type EmailSender,
} from '@ledgerforce/email';
import { deliver, enqueue, HandlerRegistry, type OutboxHandler } from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import type { Transaction } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { invoicePdfHandler, type InvoiceEventOutbox } from './invoice-pdf-job.ts';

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

/** Holds every send open until released (the reminder's transaction stays open mid-send). */
class GatedSender extends CapturingSender {
  release: () => void = () => {};
  private readonly gate = new Promise<void>((r) => (this.release = r));
  private handed: () => void = () => {};
  readonly handedOver = new Promise<void>((r) => (this.handed = r));
  override async send(m: EmailMessage): Promise<string> {
    const id = await super.send(m);
    this.handed();
    await this.gate;
    return id;
  }
}

const stillPending = (p: Promise<unknown>, ms = 800) =>
  Promise.race([
    p.then(
      () => 'settled',
      () => 'settled',
    ),
    new Promise((r) => setTimeout(() => r('pending'), ms)),
  ]);

const outbox: InvoiceEventOutbox = {
  publish: async (trx, e) => {
    await enqueue(trx, publisher, e);
  },
};

async function fixture(baseCurrency?: string): Promise<PostedInvoiceFixture> {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000005231${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb, ...(baseCurrency ? { baseCurrency } : {}) },
  );
  fixtures.push(x);
  return x;
}

const inApp = <T>(x: PostedInvoiceFixture, fn: (trx: Transaction<Database>) => Promise<T>) =>
  withTenant(h.app, x.f.tenantId, fn);

const event = (x: PostedInvoiceFixture, topic: string, payload: Record<string, unknown> = {}) =>
  inApp(x, (trx) =>
    enqueue(trx, publisher, {
      companyId: x.f.companyId,
      topic,
      aggregateType: 'sales_invoice',
      aggregateId: x.invoiceId,
      payload: { partyId: x.partyId, ...payload },
    }),
  );

const run = (x: PostedInvoiceFixture, handler: OutboxHandler, eventId: string) =>
  deliver(h.app, new HandlerRegistry().register(handler), { tenantId: x.f.tenantId, eventId });

/** Stores the invoice's PDF (version 1, with its snapshot) through the real PDF job. */
const storePdf = async (x: PostedInvoiceFixture) =>
  run(x, invoicePdfHandler({ renderer, outbox }), await event(x, INVOICE_PDF_REQUESTED));

/** A PDF stored before snapshots (no snapshot, printed account unknown), as legacy rows are. */
const storeLegacyPdf = (x: PostedInvoiceFixture) => {
  const content = Buffer.from('%PDF-1.7\nlegacy\n%%EOF');
  return inApp(x, (trx) =>
    trx
      .insertInto('app.document_rendition')
      .values({
        company_id: x.f.companyId,
        document_type: CUSTOMER_INVOICE,
        document_id: x.invoiceId,
        file_name: `${x.invoiceNo}.pdf`,
        content_type: 'application/pdf',
        size_bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        content,
        source_event_id: null,
      })
      .execute(),
  );
};

/** The company's live accepted payment methods (null = none saved). */
async function acceptMethods(x: PostedInvoiceFixture, methods: string[] | null): Promise<void> {
  await base.f.admin.query(
    `INSERT INTO app.ar_settings (tenant_id, company_id, accepted_payment_methods)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, company_id) DO UPDATE SET accepted_payment_methods = $3`,
    [x.f.tenantId, x.f.companyId, methods],
  );
}

const sellerOf = async (x: PostedInvoiceFixture) =>
  (
    await base.f.admin.query<{ legal_name: string }>(
      `SELECT legal_name FROM app.company WHERE id = $1`,
      [x.f.companyId],
    )
  ).rows[0]?.legal_name ?? '';

const rename = (x: PostedInvoiceFixture) =>
  base.f.admin.query(
    `UPDATE app.company SET legal_name = 'Renamed Holdings Pty Ltd' WHERE id = $1`,
    [x.f.companyId],
  );

async function remind(x: PostedInvoiceFixture): Promise<EmailMessage | undefined> {
  const sender = new CapturingSender();
  const id = await event(x, REMINDER_QUEUED_TOPIC, {
    invoiceNo: x.invoiceNo,
    dueDate: '2026-11-15',
    amountDue: '1375.0000',
    step: 1,
  });
  await run(x, reminderEmailHandler({ sender }), id);
  expect(sender.sent).toHaveLength(1);
  return sender.sent[0];
}

/** The nameless reminder's words (T-0489 review answer 1). */
const NAMELESS = [
  'We have left our name out because we cannot confirm how it appears on your copy. Check that you have an invoice with this number and who it is from.',
  'This email contains no bank details or payment link. If anything looks wrong, phone the business on a number you already have, not one from an email.',
];
const CONTACT_LINE = 'Contact us on a number you already know to arrange payment.';

/** Runs a reminder; returns what was sent (possibly nothing). */
async function remindAll(x: PostedInvoiceFixture, sender = new CapturingSender()) {
  const id = await event(x, REMINDER_QUEUED_TOPIC, {
    invoiceNo: x.invoiceNo,
    dueDate: '2026-11-15',
    amountDue: '1375.0000',
    step: 1,
  });
  await run(x, reminderEmailHandler({ sender }), id);
  return sender.sent;
}

/** A provider that records whether a link was asked for. */
function links(): InvoicePaymentLinkProvider & { asked: number } {
  const p = {
    asked: 0,
    ensure: async () => {
      p.asked += 1;
      return { url: 'https://pay.example/inv/523', amountDue: '1375.0000' };
    },
  };
  return p;
}

async function emailWith(
  x: PostedInvoiceFixture,
  paymentLinks: InvoicePaymentLinkProvider,
): Promise<EmailMessage | undefined> {
  const sender = new CapturingSender();
  await run(
    x,
    storedInvoiceEmailHandler({ sender, paymentLinks, outbox }),
    await event(x, INVOICE_PDF_STORED),
  );
  expect(sender.sent).toHaveLength(1);
  return sender.sent[0];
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

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000523100');
  h = await createOutboxHarness(base.f.tdb);
  publisher = await h.startRuntime();
}, 120_000);

afterAll(async () => {
  await h?.close();
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-523 the reminder names the seller as on the invoice the customer holds [T-0489]', () => {
  it('SS-PLAT-523 after the company is renamed, the reminder names the seller of the PDF in force', async () => {
    const x = await fixture();
    const printed = await sellerOf(x);
    await storePdf(x);
    await rename(x);
    const m = await remind(x);
    expect(m?.text).toContain(`from ${printed}`);
    expect(m?.text).not.toContain('Renamed Holdings');
    for (const l of NAMELESS) expect(m?.text).not.toContain(l);
  }, 60_000);

  it('SS-PLAT-523 LedgerForce never stored or sent a PDF: the reminder names the seller from the current settings and does not say "the invoice we sent" [review L2]', async () => {
    const x = await fixture();
    await rename(x);
    const m = await remind(x);
    expect(m?.text).toContain('from Renamed Holdings Pty Ltd');
    expect(m?.text).not.toContain('invoice we sent');
    for (const l of NAMELESS) expect(m?.text).not.toContain(l);
    expect(m?.text).toContain(x.invoiceNo);
  }, 60_000);

  it('SS-PLAT-523 a PDF stored before snapshots: no seller, in the reviewer’s wording [review L2]', async () => {
    const x = await fixture();
    const live = await sellerOf(x);
    const content = Buffer.from('%PDF-1.7\nlegacy\n%%EOF');
    await inApp(x, (trx) =>
      trx
        .insertInto('app.document_rendition')
        .values({
          company_id: x.f.companyId,
          document_type: CUSTOMER_INVOICE,
          document_id: x.invoiceId,
          file_name: `${x.invoiceNo}.pdf`,
          content_type: 'application/pdf',
          size_bytes: content.length,
          sha256: createHash('sha256').update(content).digest('hex'),
          content,
          source_event_id: null,
        })
        .execute(),
    );
    const m = await remind(x);
    expect(m?.text).not.toContain(live);
    expect(m?.text).not.toContain('invoice we sent');
    for (const l of NAMELESS) expect(m?.text).toContain(l);
    expect(m?.text).toContain(
      `This is a reminder about invoice ${x.invoiceNo}, due on 15 Nov 2026. $1,375.00 is still outstanding.`,
    );
  }, 60_000);

  it('SS-PLAT-523 an invoice email was sent but no PDF is stored (the seller it printed is unknown): no seller [review L2]', async () => {
    const x = await fixture();
    const live = await sellerOf(x);
    await base.f.admin.query(
      `INSERT INTO app.email_delivery (tenant_id, company_id, purpose, dedupe_key, to_addrs, subject)
       VALUES ($1, $2, 'invoice', $3, ARRAY['ap@acme.example'], 'Tax invoice')`,
      [x.f.tenantId, x.f.companyId, `invoice:${x.invoiceId}`],
    );
    const m = await remind(x);
    expect(m?.text).not.toContain(live);
    for (const l of NAMELESS) expect(m?.text).toContain(l);
  }, 60_000);

  it('SS-PLAT-523 the reminder states what is owed when it is sent; paid in full after it was queued, nothing is sent [review L1]', async () => {
    const part = await fixture();
    await pay(part, '375.00');
    const [m] = await remindAll(part);
    expect(m?.text).toContain(`${formatMoney('1000.0000')} is still outstanding`);
    expect(m?.text).not.toContain(formatMoney('1375.0000'));

    const paid = await fixture();
    await pay(paid, '1375.00');
    expect(await remindAll(paid)).toEqual([]);
    const logged = await base.f.admin.query(
      `SELECT 1 FROM app.email_delivery WHERE company_id = $1 AND purpose = 'reminder'`,
      [paid.f.companyId],
    );
    expect(logged.rows).toEqual([]);
  }, 60_000);

  it('SS-PLAT-523 a receipt allocated while the reminder is being sent waits for it (the open-item lock) [review L1]', async () => {
    const x = await fixture();
    const sender = new GatedSender();
    const sending = remindAll(x, sender);
    let paying: Promise<unknown> | undefined;
    try {
      await sender.handedOver;
      paying = pay(x, '1375.00');
      expect(await stillPending(paying)).toBe('pending');
    } finally {
      sender.release();
    }
    await sending;
    await paying;
    expect(sender.sent).toHaveLength(1);
  }, 60_000);
});

describe('SS-PLAT-524 the invoice email states what is owed and offers a link only when both settings allow Stripe [T-0489]', () => {
  it('SS-PLAT-524 Stripe printed but no longer accepted: no link', async () => {
    const x = await fixture();
    await acceptMethods(x, ['stripe']);
    await storePdf(x);
    await acceptMethods(x, ['bank_transfer']);
    const p = links();
    const m = await emailWith(x, p);
    expect(m?.text).not.toContain('Pay online');
    expect(p.asked).toBe(0);
  }, 60_000);

  it('SS-PLAT-524 Stripe accepted now but not printed on the PDF: no link', async () => {
    const x = await fixture();
    await acceptMethods(x, ['bank_transfer']);
    await storePdf(x);
    await acceptMethods(x, ['stripe']);
    const p = links();
    const m = await emailWith(x, p);
    expect(m?.text).not.toContain('Pay online');
    expect(p.asked).toBe(0);
  }, 60_000);

  it('SS-PLAT-524 Stripe on both sides, or nothing saved on either: the link is offered', async () => {
    for (const methods of [['stripe'], null]) {
      const x = await fixture();
      await acceptMethods(x, methods);
      await storePdf(x);
      const p = links();
      const m = await emailWith(x, p);
      expect(m?.text, String(methods)).toContain('Pay online: https://pay.example/inv/523');
      expect(p.asked).toBe(1);
    }
  }, 90_000);

  it('SS-PLAT-524 part paid: the balance owing, the total and what was received; paid: "nothing is owed" and no link, text and HTML', async () => {
    const part = await fixture();
    await storePdf(part);
    await pay(part, '375.00');
    const m = await emailWith(part, links());
    expect(m?.text).toContain(`Amount due: ${formatMoney('1000.0000')}`);
    expect(m?.text).toContain(`Invoice total ${formatMoney('1375.0000')}`);
    expect(m?.text).toContain(`payments and credits received ${formatMoney('375.0000')}`);
    expect(m?.html).toContain(`Amount due: ${formatMoney('1000.0000')}`);

    const paid = await fixture();
    await storePdf(paid);
    await pay(paid, '1375.00');
    const p = links();
    const n = await emailWith(paid, p);
    for (const body of [n?.text ?? '', n?.html ?? '']) {
      expect(body).toContain(NOTHING_OWED_NOTE);
      expect(body).not.toContain('Amount due');
      expect(body).not.toContain('Pay online');
      expect(body).not.toContain('How to pay');
    }
    expect(p.asked).toBe(0);
  }, 90_000);

  it('SS-PLAT-524 Stripe printed, live bank transfer only, no link: no mention of the card link and a contact line in text and HTML [review L3]', async () => {
    const x = await fixture();
    await acceptMethods(x, ['stripe']);
    await storePdf(x);
    await acceptMethods(x, ['bank_transfer']);
    const m = await emailWith(x, links());
    for (const body of [m?.text ?? '', m?.html ?? '']) {
      expect(body).not.toContain('secure payment link');
      expect(body).not.toContain('Pay online by card');
      expect(body).toContain(CONTACT_LINE);
    }
  }, 60_000);

  it('SS-PLAT-524 nothing saved when printed, live bank transfer only: a contact line [review L3]', async () => {
    const x = await fixture();
    await storePdf(x);
    await acceptMethods(x, ['bank_transfer']);
    const m = await emailWith(x, links());
    for (const body of [m?.text ?? '', m?.html ?? '']) expect(body).toContain(CONTACT_LINE);
  }, 60_000);

  it('SS-PLAT-524 a way to pay is shown (the payment link): no contact line [review L3]', async () => {
    const x = await fixture();
    await storePdf(x);
    const m = await emailWith(x, links());
    expect(m?.text).toContain('Pay online');
    for (const body of [m?.text ?? '', m?.html ?? '']) expect(body).not.toContain(CONTACT_LINE);
  }, 60_000);
});

describe('SS-PLAT-524 an invoice in a currency other than AUD names it in the email and the reminder [T-0489 review I2]', () => {
  it('SS-PLAT-524 a company whose base currency is NZD issues an NZD invoice: "1,375.00 NZD", never "$", in the invoice email (text and HTML) and the reminder', async () => {
    const x = await fixture('NZD');
    const cur = await base.f.admin.query<{ currency: string }>(
      `SELECT currency FROM app.sales_invoice WHERE id = $1`,
      [x.invoiceId],
    );
    expect(cur.rows[0]?.currency).toBe('NZD');
    await storePdf(x);
    await pay(x, '375.00');
    const m = await emailWith(x, links());
    for (const body of [m?.text ?? '', m?.html ?? '']) {
      expect(body).toContain('Amount due: 1,000.00 NZD');
      expect(body).toContain('Invoice total 1,375.00 NZD');
      expect(body).toContain('payments and credits received 375.00 NZD');
    }
    expect(m?.text).not.toContain('$');
    const [r] = await remindAll(x);
    expect(r?.text).toContain('1,000.00 NZD is still outstanding');
    expect(r?.text).not.toContain('$');
  }, 90_000);
});

describe('SS-PLAT-523 SS-PLAT-524 the plain body and the reminder lock [T-0489 re-review N3]', () => {
  it('SS-PLAT-524 a PDF stored before snapshots (plain body), something owed and no link: the contact line in text and HTML', async () => {
    const x = await fixture();
    await storeLegacyPdf(x);
    const sender = new CapturingSender();
    await run(x, storedInvoiceEmailHandler({ sender, outbox }), await event(x, INVOICE_PDF_STORED));
    expect(sender.sent).toHaveLength(1);
    const m = sender.sent[0];
    expect(m?.subject).toBe(`Invoice ${x.invoiceNo}`);
    for (const body of [m?.text ?? '', m?.html ?? '']) expect(body).toContain(CONTACT_TO_PAY_LINE);
  }, 60_000);

  it('SS-PLAT-523 the reminder waits for an invoice email of the same invoice being sent (the invoice-email lock)', async () => {
    const x = await fixture();
    const c = await base.f.admin.connect();
    let sending: Promise<unknown> | undefined;
    try {
      await c.query('BEGIN');
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `lf.invoice_email:${x.invoiceId}`,
      ]);
      sending = remindAll(x);
      expect(await stillPending(sending)).toBe('pending');
    } finally {
      await c.query('COMMIT');
      c.release();
    }
    expect(await sending).toHaveLength(1);
  }, 60_000);
});
