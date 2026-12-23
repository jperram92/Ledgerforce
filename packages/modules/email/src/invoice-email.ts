/**
 * Document email (T-0042, design §5.7, ADR-0046, DL-0270).
 *
 * - invoiceEmailHandler: outbox handler for `ar.invoice.posted` (T-0040). Renders the tax invoice
 *   (T-0041 template + PDF), resolves To = Billing To, Cc = Billing CC at send time, sends one
 *   email with the PDF attached and records it in app.email_delivery (dedupe key invoice:<id>), so
 *   redelivery or a second event for the same invoice sends nothing more (at-least-once only
 *   across a crash between send and commit).
 *   With a payment-link provider (T-0073: Stripe), an invoice whose billing format offers online
 *   payment carries a "Pay online" link for the amount due in the PDF, the HTML and the text body.
 * - storedInvoiceEmailHandler (T-0390, RQ-0249 F1/F3, DL-1574): the worker's invoice email. It
 *   follows `documents.invoice_pdf.stored` and attaches the PDF stored in app.document_rendition
 *   byte for byte; it never renders. A payment link goes in the text and HTML body only (the stored
 *   PDF is the document of record). Without a stored rendition it fails retryably
 *   (`RenditionMissingError`) and sends nothing: no tax-invoice email without the invoice (DL-1514).
 *   A stored PDF whose printed remittance account is no longer in force, or unknown (stored before
 *   migration 0118), is never attached: the email sends nothing and asks the render job for a fresh
 *   version (`documents.invoice_pdf.requested`); the stored event of that reissue sends it, once.
 *   Without an outbox it fails retryably (`RenditionOutdatedError`). The check holds the remittance
 *   designation until the email transaction ends (T-0470, RQ-0256 F6, DL-1685).
 *   A stored event with `purpose: 'reissue_only'` (a reissue asked for by a download or the
 *   Salesforce link) is ignored: opening a PDF never emails the customer. A stored event without a
 *   purpose (queued before T-0470) is an invoice email. The email's own request is `invoice_email`.
 *   A PDF stored before 0118 that the records cannot prove printed no account is not reissued:
 *   the email fails permanently with REISSUE_NEEDS_REVIEW for a person (T-0470 security review M-1
 *   and M-2, DL-1694, DL-1695).
 * - sendRemittanceAdvice: one advice to the supplier's Remittance contact listing the bills paid
 *   (called by the payment-batch confirmation, T-0057).
 * Amounts are formatted from decimal strings (no floating point).
 */
import type { Database } from '@ledgerforce/db';
import {
  checkInvoiceRendition,
  checkRenderSize,
  formatDate,
  formatMoney,
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  loadInvoiceDocument,
  INVOICE_RENDER_LIMITS,
  lockRemittanceDesignation,
  PDF_PURPOSE_INVOICE_EMAIL,
  PDF_PURPOSE_REISSUE_ONLY,
  pdfRequestPurposeOf,
  renderCheckedPdf,
  RenditionError,
  renderInvoiceHtml,
  type InvoiceDocumentOptions,
  type InvoicePaymentLinkProvider,
  type PdfRenderPort,
  type RenderLimits,
} from '@ledgerforce/documents';
import type { OutboxEvent, OutboxHandler } from '@ledgerforce/outbox';
import type { Transaction } from 'kysely';
import { resolveRecipients, type EmailPurpose } from './recipients.ts';
import type { EmailMessage, EmailSender } from './sender.ts';

type Trx = Transaction<Database>;

export const INVOICE_POSTED_TOPIC = 'ar.invoice.posted';

export class EmailError extends Error {
  readonly code: 'NO_RECIPIENT' | 'INVALID_EVENT';
  constructor(code: 'NO_RECIPIENT' | 'INVALID_EVENT', message: string) {
    super(message);
    this.name = 'EmailError';
    this.code = code;
  }
}

/**
 * The stored PDF the email attaches is not there (yet): retried with the outbox backoff, never sent
 * without the invoice (T-0390 AC-3, DL-1574).
 */
export class RenditionMissingError extends Error {
  readonly retryable = true;
  constructor(message: string) {
    super(message);
    this.name = 'RenditionMissingError';
  }
}

/**
 * The stored PDF prints a remittance account that is no longer in force (or an unknown one) and no
 * outbox is wired to request a reissue: retried, never sent (T-0470, DL-1685).
 */
export class RenditionOutdatedError extends Error {
  readonly retryable = true;
  constructor(message: string) {
    super(message);
    this.name = 'RenditionOutdatedError';
  }
}

/** Publishes an outbox event in the handler's transaction (the worker wires `enqueue`). */
export interface InvoiceEmailOutbox {
  publish(
    trx: Trx,
    e: {
      companyId: string;
      topic: string;
      aggregateType: string;
      aggregateId: string;
      payload: Record<string, unknown>;
    },
  ): Promise<void>;
}

export async function alreadySent(trx: Trx, companyId: string, key: string): Promise<boolean> {
  const r = await trx
    .selectFrom('app.email_delivery')
    .select('id')
    .where('company_id', '=', companyId)
    .where('dedupe_key', '=', key)
    .executeTakeFirst();
  return r !== undefined;
}

/** Send once per dedupe key: skip if recorded, send, then record (same transaction). */
export async function sendOnce(
  trx: Trx,
  sender: EmailSender,
  c: { companyId: string; purpose: EmailPurpose; key: string; message: EmailMessage },
): Promise<boolean> {
  if (await alreadySent(trx, c.companyId, c.key)) return false;
  const messageId = await sender.send(c.message);
  await trx
    .insertInto('app.email_delivery')
    .values({
      company_id: c.companyId,
      purpose: c.purpose,
      dedupe_key: c.key,
      to_addrs: [...c.message.to],
      cc_addrs: [...(c.message.cc ?? [])],
      subject: c.message.subject,
      message_id: messageId.slice(0, 500),
    })
    .execute();
  return true;
}

interface InvoiceEmailDeps {
  sender: EmailSender;
  /** Optional online payment link (T-0073); without it invoices carry no link. */
  paymentLinks?: InvoicePaymentLinkProvider;
  /**
   * Optional KMS (T-0180, ADR-0079): with it, an invoice of a company that accepts bank transfer
   * prints its designated remittance account. The clear number exists only in the rendered email
   * and PDF; app.email_delivery records no body.
   */
  kms?: InvoiceDocumentOptions['kms'];
  /**
   * Stored email only (T-0470): where to request a reissue of an outdated stored PDF. Without it an
   * outdated PDF fails the email retryably.
   */
  outbox?: InvoiceEmailOutbox;
}

/**
 * Where the attached PDF comes from: rendered now, or the stored rendition. Null holds the email:
 * nothing is sent and the delivery succeeds (a later event sends it).
 */
type PdfSource = (
  trx: Trx,
  c: {
    companyId: string;
    invoiceId: string;
    partyId: string;
    aggregateType: string;
    html: string;
    lines: number;
  },
) => Promise<{ filename?: string; content: Uint8Array } | null>;

function invoiceEmail(
  name: string,
  topic: string,
  deps: InvoiceEmailDeps,
  pdfOf: PdfSource,
  /** Runs before the invoice is loaded (the stored email locks the designation, T-0470). */
  beforeLoad?: (trx: Trx, companyId: string) => Promise<void>,
): OutboxHandler {
  return {
    name,
    topics: [topic],
    async handle(trx: Trx, event: OutboxEvent): Promise<void> {
      const companyId = event.companyId;
      const partyId = event.payload['partyId'];
      if (!companyId || typeof partyId !== 'string') {
        throw new EmailError('INVALID_EVENT', `event ${event.id} has no company or party`);
      }
      const key = `invoice:${event.aggregateId}`;
      if (await alreadySent(trx, companyId, key)) return;
      const recipients = await resolveRecipients(trx, companyId, partyId, 'invoice');
      if (recipients.to.length === 0) {
        throw new EmailError(
          'NO_RECIPIENT',
          `invoice ${event.aggregateId}: the customer has no Billing To contact`,
        );
      }
      await beforeLoad?.(trx, companyId);
      const loaded = await loadInvoiceDocument(trx, companyId, event.aggregateId, {
        kms: deps.kms ?? null,
      });
      // A company that has saved its accepted methods without Stripe gets no link (T-0165).
      const methods = loaded.acceptedPaymentMethods;
      const link =
        !methods || methods.includes('stripe')
          ? await deps.paymentLinks?.ensure(trx, companyId, event.aggregateId)
          : null;
      const doc = link ? { ...loaded, paymentLink: link } : loaded;
      const html = renderInvoiceHtml(doc);
      const pdf = await pdfOf(trx, {
        companyId,
        invoiceId: event.aggregateId,
        partyId,
        aggregateType: event.aggregateType,
        html,
        lines: doc.lines.length,
      });
      if (!pdf) return;
      await sendOnce(trx, deps.sender, {
        companyId,
        purpose: 'invoice',
        key,
        message: {
          to: recipients.to,
          cc: recipients.cc,
          subject: `Tax invoice ${doc.invoiceNo} from ${doc.supplier.legalName}`,
          text:
            `Please find attached tax invoice ${doc.invoiceNo} from ${doc.supplier.legalName}.\n` +
            `Amount due: ${formatMoney(link ? link.amountDue : doc.gross)}, due ${formatDate(doc.dueDate)}.\n` +
            (link ? `Pay online: ${link.url}\n` : ''),
          html,
          attachments: [
            {
              filename: pdf.filename ?? `${doc.invoiceNo}.pdf`,
              contentType: 'application/pdf',
              content: pdf.content,
            },
          ],
        },
      });
    },
  };
}

/**
 * The invoice email that renders its own PDF on `ar.invoice.posted` (T-0042). The worker uses
 * `storedInvoiceEmailHandler` instead (T-0390); this one remains for in-process callers and tests.
 * It renders through the same guards as the render job (security review L-1, DL-1583): the size
 * cap first (`TOO_LARGE`, permanent, before the renderer is called), then the PDF check
 * (`NOT_A_PDF`, `TOO_LARGE` over 10 MB), so no caller can bypass the cap.
 */
export function invoiceEmailHandler(
  deps: InvoiceEmailDeps & { renderer: PdfRenderPort; limits?: RenderLimits },
): OutboxHandler {
  return invoiceEmail('email.invoice_posted', INVOICE_POSTED_TOPIC, deps, async (_trx, c) => {
    checkRenderSize(c.lines, c.html, deps.limits ?? INVOICE_RENDER_LIMITS);
    const { content } = await renderCheckedPdf(deps.renderer, c.html);
    return { content };
  });
}

/**
 * The worker's invoice email (T-0390, DL-1574): on `documents.invoice_pdf.stored`, attaches the
 * current stored version (same bytes, same sha256, its stored file name) and never renders; an
 * outdated version holds the email and requests a reissue (T-0470, see the file comment). Same handler
 * name and dedupe key as the rendering one, so an invoice is emailed once whichever ran.
 */
export function storedInvoiceEmailHandler(deps: InvoiceEmailDeps): OutboxHandler {
  const email = invoiceEmail(
    'email.invoice_posted',
    INVOICE_PDF_STORED,
    deps,
    async (trx, c) => {
      // Locks the designation until this transaction (and so the send) ends (T-0470).
      const check = await checkInvoiceRendition(trx, c.companyId, c.invoiceId, { lock: true });
      if (check.status === 'missing') {
        throw new RenditionMissingError(`invoice ${c.invoiceId}: no stored PDF to attach yet`);
      }
      if (check.status === 'outdated') {
        if (check.reason === 'remittance_unknown') {
          throw new RenditionError(
            'REISSUE_NEEDS_REVIEW',
            `invoice ${c.invoiceId}: the stored PDF was stored before LedgerForce recorded what it ` +
              'prints and may show a replaced bank account; it is not sent. Check the invoice and ' +
              'issue it again by hand (T-0487).',
          );
        }
        if (!deps.outbox) {
          throw new RenditionOutdatedError(
            `invoice ${c.invoiceId}: the stored PDF is outdated (${check.reason}); a new one is needed`,
          );
        }
        await deps.outbox.publish(trx, {
          companyId: c.companyId,
          topic: INVOICE_PDF_REQUESTED,
          aggregateType: c.aggregateType,
          aggregateId: c.invoiceId,
          payload: { partyId: c.partyId, purpose: PDF_PURPOSE_INVOICE_EMAIL },
        });
        return null;
      }
      return { filename: check.rendition.fileName, content: check.rendition.content };
    },
    lockRemittanceDesignation,
  );
  return {
    ...email,
    async handle(trx, event, prepared): Promise<void> {
      // A reissue asked for by a download or the Salesforce link never emails (T-0470 review M-2).
      if (pdfRequestPurposeOf(event.payload) === PDF_PURPOSE_REISSUE_ONLY) return;
      await email.handle(trx, event, prepared);
    },
  };
}

export interface RemittanceAdvice {
  readonly companyId: string;
  readonly partyId: string;
  /** The payment's reference (batch line or payment number); one advice per reference. */
  readonly paymentReference: string;
  readonly paymentDate: string;
  /**
   * Bills paid: number and amount as decimal strings, and the supplier's own invoice number
   * (`reference`), which is what the supplier matches the payment against (T-0057).
   */
  readonly bills: readonly {
    readonly billNo: string;
    readonly amount: string;
    readonly reference?: string;
  }[];
}

/** "2750.00" → 275000n cents (amounts are cents; extra decimals are not expected here). */
const cents = (v: string): bigint => {
  const [i = '0', f = ''] = v.split('.');
  return BigInt(i) * 100n + BigInt((f + '00').slice(0, 2));
};
const fromCents = (c: bigint) =>
  `${(c / 100n).toString()}.${(c % 100n).toString().padStart(2, '0')}`;

export async function sendRemittanceAdvice(
  trx: Trx,
  a: RemittanceAdvice,
  deps: { sender: EmailSender },
): Promise<boolean> {
  const recipients = await resolveRecipients(trx, a.companyId, a.partyId, 'remittance');
  if (recipients.to.length === 0) {
    throw new EmailError('NO_RECIPIENT', `party ${a.partyId} has no Remittance contact`);
  }
  const company = await trx
    .selectFrom('app.company')
    .select(['name', 'legal_name'])
    .where('id', '=', a.companyId)
    .executeTakeFirstOrThrow();
  const payer = company.legal_name ?? company.name;
  const total = a.bills.reduce((s, b) => s + cents(b.amount), 0n);
  const lines = a.bills.map(
    (b) =>
      `  ${b.billNo.padEnd(20)} ${(b.reference ? `your ref ${b.reference}` : '').padEnd(32)} ` +
      formatMoney(b.amount),
  );
  return sendOnce(trx, deps.sender, {
    companyId: a.companyId,
    purpose: 'remittance',
    key: `remittance:${a.partyId}:${a.paymentReference}`,
    message: {
      to: recipients.to,
      cc: recipients.cc,
      subject: `Remittance advice ${a.paymentReference} from ${payer}`,
      text:
        `${payer} paid ${formatMoney(fromCents(total))} on ${formatDate(a.paymentDate)} ` +
        `(reference ${a.paymentReference}) for:\n${lines.join('\n')}\n` +
        `  ${'Total'.padEnd(20)} ${''.padEnd(32)} ${formatMoney(fromCents(total))}\n`,
    },
  });
}
