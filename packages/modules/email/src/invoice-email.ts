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
 *   and M-2, DL-1694, DL-1695). Once a person's review decided to issue it again, the email waits
 *   for that new PDF instead: retryable `NEW_PDF_PENDING` (T-0508 security re-review 3 M-3, DL-1850).
 *   Subject, text and HTML body are built from the attached version's snapshot (migration 0118)
 *   plus the remittance block in force and the payment link, so the email never shows another
 *   seller, ABN or customer than its PDF. A served PDF without a snapshot (stored before 0118,
 *   provably printing no account) gets a plain body naming no seller, ABN or customer: only the
 *   invoice number, amount due and due date. What stays live, and why: the recipients (the
 *   customer's current Billing contacts — where to send, not what the invoice says), the payment
 *   link and its amount due (the amount still owed today) and the remittance account (the one in
 *   force, which the check found is the one the PDF prints) (T-0470 re-review M-3, DL-1700).
 *   Amount due (T-0487 security review M-1, DL-1736; T-0489 AC-3): the balance owing when the email
 *   is sent, from the invoice's AR open item, held with the ledger's open-item lock until the email
 *   transaction ends. When it differs from the total, text and HTML (a note below the invoice, never
 *   inside it) also say "Invoice total X; payments and credits received Y". The PDF is unchanged.
 *   When nothing is owed (paid or credited), the email still goes out as the customer's copy of the
 *   invoice, saying so and giving no way to pay (DL-1756, DL-1760). Ways to pay shown: the printed
 *   methods still accepted, and bank details only when the attached PDF printed them; when none is
 *   shown, a contact line (T-0489, DL-1770, DL-1771).
 *   One email per invoice: deliveries of one invoice's email are serialised with a per-invoice
 *   advisory lock (`lf.invoice_email:<id>`) taken before the dedupe check, so parallel deliveries
 *   (a second worker) send one email (security review L-1).
 *   Payment link (T-0489, DL-1734): only when something is owed and Stripe is allowed by both the
 *   methods the attached document prints and the company's live accepted methods.
 * Rule for every customer email (T-0470 M-3, T-0489 DL-1733; applies to future statement and
 *   credit/adjustment-note emails, card T-0497): what the email says about the seller, buyer and
 *   amounts comes from the document the customer holds or receives — the attached version's
 *   snapshot (an adjustment note's own snapshot; a statement's as-at data) — never from live data
 *   that may have changed since. When the document was never stored or sent by LedgerForce there is
 *   nothing to contradict, so the seller comes from the current settings; only when what was printed
 *   is unknown (stored before snapshots, or sent without a stored copy) does the email name no
 *   seller and ask the customer to check by phone on a number they already know (DL-1770). Only the
 *   recipients, the amount still owed (stated as such) and the remittance account in force (shown
 *   only where the document printed one, DL-1771) are live.
 * - sendRemittanceAdvice: one advice to the supplier's Remittance contact listing the bills paid
 *   (called by the payment-batch confirmation, T-0057).
 * Amounts are formatted from decimal strings (no floating point).
 */
import type { Database } from '@ledgerforce/db';
import {
  amountIsOwed,
  checkInvoiceRendition,
  checkRenderSize,
  invoiceAmountOwed,
  type InvoiceAmounts,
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
  escapeHtml,
  invoiceDocumentFromSnapshot,
  remittanceFor,
  type InvoiceDocument,
  type InvoiceDocumentOptions,
  invoiceEmailPayload,
  invoiceEmailRouteOf,
  invoiceRecipientsDigest,
  type InvoiceEmailRoute,
  type InvoicePaymentLinkView,
  type InvoicePaymentMethod,
  type InvoicePaymentLinkProvider,
  type InvoicePaymentLinkStore,
  INVOICE_PAYMENT_LINK_REQUESTED,
  type PdfRenderPort,
  type RenderLimits,
} from '@ledgerforce/documents';
import type { OutboxEvent, OutboxHandler } from '@ledgerforce/outbox';
import { Money } from '@ledgerforce/shared/money';
import { sql, type Transaction } from 'kysely';
import { amountText } from './amount-text.ts';
import { maskEmailAddress } from './security-notice-retry.ts';
import { resolveRecipients, type EmailPurpose } from './recipients.ts';
import type { EmailMessage, EmailSender } from './sender.ts';

type Trx = Transaction<Database>;

export const INVOICE_POSTED_TOPIC = 'ar.invoice.posted';

export class EmailError extends Error {
  readonly code: 'NO_RECIPIENT' | 'INVALID_EVENT';
  /**
   * As the outbox records it (`describeFailure` reads `errorCode`): the PDF page offers a held
   * email that failed NO_RECIPIENT after a review (T-0508 security review 2 L-c, DL-1843).
   */
  readonly errorCode: 'NO_RECIPIENT' | 'INVALID_EVENT';
  constructor(code: 'NO_RECIPIENT' | 'INVALID_EVENT', message: string) {
    super(message);
    this.name = 'EmailError';
    this.code = code;
    this.errorCode = code;
  }
}

/**
 * The held invoice email a person's PDF review decided to send would go to other recipients than
 * the person approved (T-0508 R-3, DL-1801): the customer's Billing To or Billing CC contact changed
 * in between. Nothing is sent; permanent, so it becomes a Sync issue at once. Security review 1
 * (DL-1835): the message starts with the check reference, so the stored message (cut at 1000
 * characters) always keeps it (L-5); it names up to five recipients per list, masked, and how many
 * more there are; a retry of the issue only checks again, and a person with the PDF review
 * permission confirms the new recipients on the invoice's PDF page (L-4).
 *
 * Security review 2 (DL-1843, M-2): `not_approved` is the same wait for an invoice email event that
 * carries no approved recipients, of an invoice whose PDF a person reviewed and decided to issue
 * again (the first email still queued or failed during the review, the older held request, an
 * event queued by T-0487 code). It is never sent to recipients nobody approved after the review,
 * and never refused for good: the PDF page shows it and sends it once a person confirms.
 */
export class InvoiceRecipientChangedError extends Error {
  readonly code = 'RECIPIENT_CHANGED';
  /** As the outbox records it (`describeFailure` reads `errorCode`). */
  readonly errorCode = 'RECIPIENT_CHANGED';
  readonly retryable = false;
  constructor(
    invoiceId: string,
    to: readonly string[],
    cc: readonly string[],
    digest: string,
    reason: 'changed' | 'not_approved' = 'changed',
  ) {
    const list = (xs: readonly string[]) =>
      xs.slice(0, 5).map(maskEmailAddress).join(', ') +
      (xs.length > 5 ? ` and ${String(xs.length - 5)} more` : '');
    const what =
      reason === 'changed'
        ? `the customer's Billing contacts of invoice ${invoiceId} changed after the PDF review ` +
          `decided to send the held invoice email, so nothing was sent. It would now go to `
        : `a person reviewed the PDF of invoice ${invoiceId} and decided to issue it again; whom ` +
          `this invoice email goes to is not yet approved since, so nothing was sent. It would go to `;
    super(
      `check ${digest.slice(0, 16)}: ${what}${list(to)}` +
        (cc.length > 0 ? `, with a copy to ${list(cc)}` : '') +
        `. A person with the PDF review permission confirms the ` +
        (reason === 'changed' ? 'new ' : '') +
        `recipients on the invoice's PDF page; retrying this issue only checks again.`,
    );
    this.name = 'InvoiceRecipientChangedError';
  }
}

/** Whether a person's PDF review decided to issue this invoice again (T-0487). */
async function reviewedForReissue(trx: Trx, companyId: string, invoiceId: string) {
  const r = await trx
    .selectFrom('app.document_rendition_review')
    .select('id')
    .where('company_id', '=', companyId)
    .where('document_id', '=', invoiceId)
    .where('outcome', '=', 'reissue')
    .executeTakeFirst();
  return r !== undefined;
}

/**
 * A person's PDF review decided to issue the invoice again, but the PDF job has not stored the new
 * PDF yet (T-0508 security re-review 3 M-3, DL-1850): the stored PDF is still the one that needed
 * review. Retryable, so the outbox tries again and the email goes out once the new PDF is stored,
 * without a person; never "needs review" (a review is refused as not needed once the new PDF is
 * there). If the attempts run out, the Sync issue's message names the retry.
 */
export class NewPdfPendingError extends Error {
  readonly code = 'NEW_PDF_PENDING';
  /** As the outbox records it (`describeFailure` reads `errorCode`). */
  readonly errorCode = 'NEW_PDF_PENDING';
  readonly retryable = true;
  constructor(invoiceId: string) {
    super(
      `invoice ${invoiceId}: a person reviewed the PDF and decided to issue it again, and the new ` +
        'PDF is not ready yet, so nothing was sent. LedgerForce tries again by itself; if this ' +
        'issue stays open, retry this issue once the new PDF shows on the invoice’s PDF page.',
    );
    this.name = 'NewPdfPendingError';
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
  /**
   * Optional online payment link (T-0073) for in-process callers: `ensure` may call Stripe, so the
   * worker never passes it (T-0501, ADR-0147); it passes `paymentLinkStore`, which wins.
   */
  paymentLinks?: InvoicePaymentLinkProvider;
  /**
   * The worker's stored links (T-0501, ADR-0147 item 1): a database read under the email's locks.
   * With `outbox`, a missing link is requested (`stripe.payment_link.requested`) and the email
   * waits for it once; the follow-up event carries `paymentLink` and never requests again.
   */
  paymentLinkStore?: InvoicePaymentLinkStore;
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

/**
 * The stored rendition the worker's email attaches, with the snapshot of what it prints (migration
 * 0118), or null to hold the email.
 */
type StoredSource = (
  trx: Trx,
  c: {
    companyId: string;
    invoiceId: string;
    partyId: string;
    aggregateType: string;
    /** What a new PDF request carries forward, the checked recipients included (M-1 route b). */
    route: InvoiceEmailRoute;
  },
) => Promise<{
  filename: string;
  content: Uint8Array;
  snapshot: unknown;
  /** Whether the attached PDF printed a remittance account (T-0489 re-review N1). */
  printsAccount: boolean;
} | null>;

/** Subject, text and HTML of an invoice email. */
interface InvoiceEmailBody {
  readonly invoiceNo: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

/**
 * Said in place of any request for money when nothing is owed (T-0489 security review M1 and I3,
 * DL-1756): true whether the invoice was paid or cleared by a credit note, so it never says "paid".
 */
export const NOTHING_OWED_NOTE = 'Nothing is owed on this invoice, so there is nothing to pay.';

/**
 * What the email says is due (DL-1736): the balance owing, with the total and what was received
 * when they differ; NOTHING_OWED_NOTE when nothing is owed (DL-1756). Amounts are NUMERIC text (no
 * floats). `owed: false` tells the body to leave out every payment instruction.
 */
function amountLines(
  amounts: InvoiceAmounts,
  currency: string,
  due: string,
): { text: string; note: string | null; owed: boolean } {
  if (!amountIsOwed(amounts.owed)) {
    return { text: NOTHING_OWED_NOTE, note: NOTHING_OWED_NOTE, owed: false };
  }
  const line = `Amount due: ${amountText(amounts.owed, currency)}, due ${formatDate(due)}.`;
  if (amounts.owed === amounts.total) return { text: line, note: null, owed: true };
  const received = Money.fromNumeric(amounts.total, currency)
    .sub(Money.fromNumeric(amounts.owed, currency))
    .toNumericString();
  const note =
    `Invoice total ${amountText(amounts.total, currency)}; payments and credits received ` +
    `${amountText(received, currency)}.`;
  return { text: `${line}\n${note}`, note: `${line} ${note}`, owed: true };
}

/**
 * Said when something is owed but the email can show no way to pay (T-0489 security review L3,
 * DL-1770): no payment link and no bank-transfer or card block.
 */
export const CONTACT_TO_PAY_LINE = 'Contact us on a number you already know to arrange payment.';

/**
 * The methods the email may show: those the document prints that the company still accepts (a
 * method switched off since, such as the card link, is never mentioned; T-0489 review L3). `null`
 * printed = none saved when printed (the payment link alone, as before); `null` live = none saved
 * now (the printed ones stand).
 */
function methodsShown(
  printed: readonly InvoicePaymentMethod[] | null | undefined,
  live: readonly string[] | null,
): readonly InvoicePaymentMethod[] | null {
  if (!printed) return null;
  return live ? printed.filter((m) => live.includes(m)) : printed;
}

/**
 * Puts a note in the HTML body (the tax invoice itself is not changed): below the invoice, or above
 * it when nothing is owed, so it is read first (DL-1756). A replacement function, so no `$` in the
 * note is read as a pattern.
 */
const withNote = (html: string, note: string | null, above = false): string => {
  if (note === null) return html;
  const p = `<p class="due-note">${escapeHtml(note)}</p>`;
  return above
    ? html.replace(/<body[^>]*>/, (open) => `${open}\n${p}`)
    : html.replace(/<\/body><\/html>\s*$/, () => `${p}\n</body></html>`);
};

/**
 * The full body: the tax invoice as HTML, with subject and text naming the seller. When nothing is
 * owed the HTML has no payment section at all (no "How to pay", bank details or link; DL-1756);
 * `documentHtml` is the invoice as the PDF prints it, which the email never changes.
 */
function fullBody(
  doc: InvoiceDocument,
  link: InvoicePaymentLinkView | null,
  amounts: InvoiceAmounts,
  live: readonly string[] | null,
): InvoiceEmailBody & { documentHtml: string } {
  const due = amountLines(amounts, doc.currency, doc.dueDate);
  const offered = due.owed ? link : null;
  const withLink = offered ? { ...doc, paymentLink: offered } : doc;
  const methods = methodsShown(doc.acceptedPaymentMethods, live);
  // Nothing owed: no methods and no account → no payment section (DL-1756). Owed: only the methods
  // still accepted (L-3).
  const shown: InvoiceDocument = due.owed
    ? { ...withLink, acceptedPaymentMethods: methods }
    : { ...doc, acceptedPaymentMethods: [], bankTransfer: null };
  // A way to pay is a link or bank details shown; a card block without a link ("ask us for a
  // link") is not one, so the contact line is added then too (I6: no link is offered yet).
  const canPay =
    offered !== null || (methods?.includes('bank_transfer') === true && shown.bankTransfer != null);
  const noWayToPay = due.owed && !canPay;
  return {
    invoiceNo: doc.invoiceNo,
    subject: `Tax invoice ${doc.invoiceNo} from ${doc.supplier.legalName}`,
    text:
      `Please find attached tax invoice ${doc.invoiceNo} from ${doc.supplier.legalName}.\n` +
      `${due.text}\n` +
      (offered ? `Pay online: ${offered.url}\n` : '') +
      (noWayToPay ? `${CONTACT_TO_PAY_LINE}\n` : ''),
    html: withNote(
      renderInvoiceHtml(shown),
      noWayToPay ? `${due.note ?? due.text} ${CONTACT_TO_PAY_LINE}` : due.note,
      !due.owed,
    ),
    documentHtml: renderInvoiceHtml(withLink),
  };
}

/**
 * The line a plain invoice email carries in place of the seller's name (T-0470 re-review 3): the
 * customer checks who sent it the way the PDF's remittance block tells them to check bank details.
 */
export const PLAIN_INVOICE_EMAIL_SENDER_CHECK =
  'The attached invoice shows who it is from. If you are not expecting it, phone them on a number you already know.';

/**
 * The body for an attached PDF without a snapshot (stored before 0118, served because it provably
 * printed no account; T-0470 re-review M-3, DL-1700): it names no seller, ABN or customer, so it
 * cannot contradict a PDF whose printed details are not known. Only the invoice number, the amount
 * due and the due date of the posted invoice (which cannot change) and the payment link.
 */
function plainBody(
  facts: { invoiceNo: string; gross: string; dueDate: string; currency: string },
  link: InvoicePaymentLinkView | null,
  amounts: InvoiceAmounts,
): InvoiceEmailBody {
  const e = escapeHtml;
  const due = amountLines(amounts, facts.currency, facts.dueDate);
  const offered = due.owed ? link : null;
  // This body never shows bank details; without a link there is no way to pay in it (L-3).
  const contact = due.owed && !offered;
  return {
    invoiceNo: facts.invoiceNo,
    subject: `Invoice ${facts.invoiceNo}`,
    text:
      `Please find attached invoice ${facts.invoiceNo}.\n` +
      `${PLAIN_INVOICE_EMAIL_SENDER_CHECK}\n` +
      `${due.text}\n` +
      (offered ? `Pay online: ${offered.url}\n` : '') +
      (contact ? `${CONTACT_TO_PAY_LINE}\n` : ''),
    html:
      '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      `<title>Invoice ${e(facts.invoiceNo)}</title></head><body>` +
      `<p>Please find attached invoice ${e(facts.invoiceNo)}.</p>` +
      `<p>${e(PLAIN_INVOICE_EMAIL_SENDER_CHECK)}</p>` +
      `<p>${e(due.note ?? due.text)}</p>` +
      (offered ? `<p><a href="${e(offered.url)}">Pay online</a></p>` : '') +
      (contact ? `<p>${e(CONTACT_TO_PAY_LINE)}</p>` : '') +
      '</body></html>',
  };
}

/** The company's accepted payment methods now (null = none saved). */
async function liveMethods(trx: Trx, companyId: string): Promise<readonly string[] | null> {
  const live = await trx
    .selectFrom('app.ar_settings')
    .select('accepted_payment_methods')
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  return live?.accepted_payment_methods ?? null;
}

/**
 * The payment link (T-0165), only when something is owed and Stripe is allowed by both the methods
 * the document prints and the company's live accepted methods (T-0489, DL-1734): a link the PDF
 * does not offer, or one the company no longer accepts, is not offered. `null` on either side means
 * none saved, so the billing format decides, as before.
 */
async function linkFor(
  trx: Trx,
  deps: InvoiceEmailDeps,
  companyId: string,
  invoiceId: string,
  methods: readonly string[] | null | undefined,
  amounts: InvoiceAmounts,
  event: OutboxEvent,
): Promise<InvoicePaymentLinkView | null | typeof REQUEST_LINK> {
  if (!amountIsOwed(amounts.owed)) return null;
  if (methods && !methods.includes('stripe')) return null;
  const accepted = await liveMethods(trx, companyId);
  if (accepted && !accepted.includes('stripe')) return null;
  if (deps.paymentLinkStore) {
    // Only a link stored for exactly the amount owed now (T-0501): never for more, never another.
    const found = await deps.paymentLinkStore.lookup(trx, companyId, invoiceId, amounts.owed);
    if (found.kind === 'link') return found.link;
    // Asked once: the follow-up event says the link is ready or unavailable (ADR-0147 item 2).
    if (found.kind === 'missing' && deps.outbox && paymentLinkMarker(event) === null) {
      return REQUEST_LINK;
    }
    return null;
  }
  return (await deps.paymentLinks?.ensure(trx, companyId, invoiceId)) ?? null;
}

/** The email holds and asks for the link to be prepared outside its locks (T-0501). */
const REQUEST_LINK = 'request' as const;

/** `paymentLink` on the follow-up event of a link request, or null on the first event. */
function paymentLinkMarker(event: OutboxEvent): 'ready' | 'unavailable' | null {
  const m = event.payload['paymentLink'];
  return m === 'ready' || m === 'unavailable' ? m : null;
}

/**
 * Publishes the link request; the email is sent on the follow-up event. It carries the route with
 * the recipients just checked (T-0508 security review 1 M-1 route a).
 */
async function requestLink(
  trx: Trx,
  outbox: InvoiceEmailOutbox,
  event: OutboxEvent,
  companyId: string,
  route: InvoiceEmailRoute,
): Promise<void> {
  await outbox.publish(trx, {
    companyId,
    topic: INVOICE_PAYMENT_LINK_REQUESTED,
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    payload: invoiceEmailPayload(route),
  });
}

function invoiceEmail(
  name: string,
  topic: string,
  deps: InvoiceEmailDeps,
  source:
    | { kind: 'render'; pdfOf: PdfSource }
    | {
        kind: 'stored';
        attachmentOf: StoredSource;
        /** Runs before anything is read (the stored email locks the designation, T-0470). */
        beforeLoad: (trx: Trx, companyId: string) => Promise<void>;
      },
): OutboxHandler {
  return {
    name,
    topics: [topic],
    async handle(trx: Trx, event: OutboxEvent): Promise<void> {
      const companyId = event.companyId;
      const received = invoiceEmailRouteOf(event.payload);
      if (!companyId || !received) {
        throw new EmailError('INVALID_EVENT', `event ${event.id} has no company or party`);
      }
      const partyId = received.partyId;
      const invoiceId = event.aggregateId;
      const key = `invoice:${invoiceId}`;
      // One delivery of this invoice's email at a time (security review L-1): a parallel one waits
      // here, then finds the email sent.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`lf.invoice_email:${invoiceId}`}, 0))`.execute(
        trx,
      );
      if (await alreadySent(trx, companyId, key)) return;
      // Recipients are always the customer's current Billing contacts (where to send, not content).
      const recipients = await resolveRecipients(trx, companyId, partyId, 'invoice');
      if (recipients.to.length === 0) {
        throw new EmailError(
          'NO_RECIPIENT',
          `invoice ${invoiceId}: the customer has no Billing To contact`,
        );
      }
      // A held email a person's PDF review decided to send goes only to the recipients they
      // approved or confirmed on the PDF page (T-0508 R-3, DL-1801; security review 1, DL-1835).
      // An event without them, once a review decided to issue the invoice again, waits for a
      // person to confirm whom it goes to on the PDF page (security review 2 M-2, DL-1843).
      if (received.recipientsSha256 !== null) {
        const digest = invoiceRecipientsDigest(recipients);
        if (digest !== received.recipientsSha256) {
          throw new InvoiceRecipientChangedError(invoiceId, recipients.to, recipients.cc, digest);
        }
      } else if (await reviewedForReissue(trx, companyId, invoiceId)) {
        throw new InvoiceRecipientChangedError(
          invoiceId,
          recipients.to,
          recipients.cc,
          invoiceRecipientsDigest(recipients),
          'not_approved',
        );
      }
      // Every event this delivery publishes carries the recipients just checked (M-1).
      const route: InvoiceEmailRoute = received;
      let body: InvoiceEmailBody;
      let attachment: { filename?: string; content: Uint8Array };
      if (source.kind === 'render') {
        const loaded = await loadInvoiceDocument(trx, companyId, invoiceId, {
          kms: deps.kms ?? null,
        });
        const amounts = await invoiceAmountOwed(trx, companyId, invoiceId, { lock: true });
        const found = await linkFor(
          trx,
          deps,
          companyId,
          invoiceId,
          loaded.acceptedPaymentMethods,
          amounts,
          event,
        );
        if (found === REQUEST_LINK && deps.outbox) {
          await requestLink(trx, deps.outbox, event, companyId, route);
          return;
        }
        const link = found === REQUEST_LINK ? null : found;
        const full = fullBody(loaded, link, amounts, await liveMethods(trx, companyId));
        body = full;
        const pdf = await source.pdfOf(trx, {
          companyId,
          invoiceId,
          partyId,
          aggregateType: event.aggregateType,
          html: full.documentHtml,
          lines: loaded.lines.length,
        });
        if (!pdf) return;
        attachment = pdf;
      } else {
        await source.beforeLoad(trx, companyId);
        const stored = await source.attachmentOf(trx, {
          companyId,
          invoiceId,
          partyId,
          aggregateType: event.aggregateType,
          route,
        });
        if (!stored) return;
        attachment = stored;
        // Held open by the open-item lock until this transaction (and so the send) ends.
        const amounts = await invoiceAmountOwed(trx, companyId, invoiceId, { lock: true });
        // Nothing owed (paid or credited since): the email still goes out, as the customer's copy
        // of the invoice, saying so and giving no way to pay (DL-1756, DL-1760).
        if (stored.snapshot !== null && stored.snapshot !== undefined) {
          // The body is the attached PDF's document: its snapshot plus the account in force
          // (the check above found the PDF's account still in force) (T-0470 re-review M-3).
          // Only when the PDF printed an account: an account designated after a PDF that printed
          // none is never shown, so the email gives no account the PDF does not (T-0489 re-review
          // N1, DL-1771); the contact line then appears when nothing else is shown.
          const printed = invoiceDocumentFromSnapshot(stored.snapshot);
          const r = await remittanceFor(trx, companyId, {
            kms: deps.kms ?? null,
            currency: printed.currency,
            acceptedPaymentMethods: printed.acceptedPaymentMethods,
          });
          const doc = { ...printed, bankTransfer: stored.printsAccount ? r.bankTransfer : null };
          const link = await linkFor(
            trx,
            deps,
            companyId,
            invoiceId,
            printed.acceptedPaymentMethods,
            amounts,
            event,
          );
          if (link === REQUEST_LINK && deps.outbox) {
            await requestLink(trx, deps.outbox, event, companyId, route);
            return;
          }
          body = fullBody(
            doc,
            link === REQUEST_LINK ? null : link,
            amounts,
            await liveMethods(trx, companyId),
          );
        } else {
          const facts = await loadInvoiceDocument(trx, companyId, invoiceId, { kms: null });
          const link = await linkFor(
            trx,
            deps,
            companyId,
            invoiceId,
            facts.acceptedPaymentMethods,
            amounts,
            event,
          );
          if (link === REQUEST_LINK && deps.outbox) {
            await requestLink(trx, deps.outbox, event, companyId, route);
            return;
          }
          body = plainBody(facts, link === REQUEST_LINK ? null : link, amounts);
        }
      }
      await sendOnce(trx, deps.sender, {
        companyId,
        purpose: 'invoice',
        key,
        message: {
          to: recipients.to,
          cc: recipients.cc,
          subject: body.subject,
          text: body.text,
          html: body.html,
          attachments: [
            {
              filename: attachment.filename ?? `${body.invoiceNo}.pdf`,
              contentType: 'application/pdf',
              content: attachment.content,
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
  return invoiceEmail('email.invoice_posted', INVOICE_POSTED_TOPIC, deps, {
    kind: 'render',
    pdfOf: async (_trx, c) => {
      checkRenderSize(c.lines, c.html, deps.limits ?? INVOICE_RENDER_LIMITS);
      const { content } = await renderCheckedPdf(deps.renderer, c.html);
      return { content };
    },
  });
}

/**
 * The worker's invoice email (T-0390, DL-1574): on `documents.invoice_pdf.stored`, attaches the
 * current stored version (same bytes, same sha256, its stored file name) and never renders; an
 * outdated version holds the email and requests a reissue (T-0470, see the file comment). Same handler
 * name and dedupe key as the rendering one, so an invoice is emailed once whichever ran.
 */
export function storedInvoiceEmailHandler(deps: InvoiceEmailDeps): OutboxHandler {
  const email = invoiceEmail('email.invoice_posted', INVOICE_PDF_STORED, deps, {
    kind: 'stored',
    beforeLoad: lockRemittanceDesignation,
    attachmentOf: async (trx, c) => {
      // Locks the designation until this transaction (and so the send) ends (T-0470).
      const check = await checkInvoiceRendition(trx, c.companyId, c.invoiceId, { lock: true });
      if (check.status === 'missing') {
        throw new RenditionMissingError(`invoice ${c.invoiceId}: no stored PDF to attach yet`);
      }
      if (check.status === 'outdated') {
        if (check.reason === 'remittance_unknown') {
          // The review's new PDF is on its way: wait for it (M-3), never ask for a review again.
          if (await reviewedForReissue(trx, c.companyId, c.invoiceId)) {
            throw new NewPdfPendingError(c.invoiceId);
          }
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
          // The route with the recipients just checked (security review 1 M-1 route b).
          payload: invoiceEmailPayload({ ...c.route, purpose: PDF_PURPOSE_INVOICE_EMAIL }),
        });
        return null;
      }
      return {
        filename: check.rendition.fileName,
        content: check.rendition.content,
        snapshot: check.rendition.snapshot,
        printsAccount: check.rendition.printed.kind === 'account',
      };
    },
  });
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
  /** The last three characters of the account paid (T-0538, design §6.6); never more. */
  readonly accountLast3?: string;
  /**
   * Which attempt this is for the supplier and reference (T-0531): 1 keeps the original dedupe
   * key; a later attempt (sent again) has its own key, so it is emailed again.
   */
  readonly attempt?: number;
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
    .select(['name', 'legal_name', 'abn'])
    .where('id', '=', a.companyId)
    .executeTakeFirstOrThrow();
  const payer = company.legal_name ?? company.name;
  const abn = company.abn?.replace(/^(\d{2})(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3 $4');
  const last3 =
    a.accountLast3 && /^[0-9A-Za-z-]{1,3}$/.test(a.accountLast3) ? a.accountLast3 : null;
  const total = a.bills.reduce((s, b) => s + cents(b.amount), 0n);
  const lines = a.bills.map(
    (b) =>
      `  ${b.billNo.padEnd(20)} ${(b.reference ? `your ref ${b.reference}` : '').padEnd(32)} ` +
      formatMoney(b.amount),
  );
  return sendOnce(trx, deps.sender, {
    companyId: a.companyId,
    purpose: 'remittance',
    key:
      (a.attempt ?? 1) > 1
        ? `remittance:${a.partyId}:${a.paymentReference}:${String(a.attempt)}`
        : `remittance:${a.partyId}:${a.paymentReference}`,
    message: {
      to: recipients.to,
      cc: recipients.cc,
      subject: `Remittance advice ${a.paymentReference} from ${payer}`,
      text:
        `${payer} paid ${formatMoney(fromCents(total))} on ${formatDate(a.paymentDate)} ` +
        `(reference ${a.paymentReference}) for:\n${lines.join('\n')}\n` +
        `  ${'Total'.padEnd(20)} ${''.padEnd(32)} ${formatMoney(fromCents(total))}\n` +
        (last3 ? `\nPaid to your account ending ${last3}.\n` : '') +
        (abn ? `${payer} ABN ${abn}\n` : ''),
    },
  });
}
