/**
 * The invoice PDF job (T-0119, ADR-0136 rule 5, RQ-0234), off the outbox consumer since T-0390
 * (RQ-0249, DL-1572..DL-1575, security review M-2). Each step is an outbox handler, so every step is
 * tenant-scoped (withTenant), exactly-once per (event, handler) by the inbox row, retried 1 min → 6 h
 * and dead-lettered into a Sync issue with one-click retry:
 *  1. `documents.invoice_pdf_request` on `ar.invoice.posted` (outbox.deliver): publishes
 *     `documents.invoice_pdf.requested`, which the outbox delivers through its render queue
 *     (outbox.render, grouped by tenant; the worker consumes it two at a time, one per tenant).
 *  2. `documents.invoice_pdf` on the request (outbox.render): loads the invoice and checks the size
 *     cap (TOO_LARGE is permanent) in one tenant transaction, renders with no transaction or
 *     connection held (the outbox's `prepare` phase; T-0438, RQ-0252, DL-1603), then stores the PDF
 *     once per invoice and publishes `documents.invoice_pdf.stored` in the inbox transaction.
 *  3. `email.invoice_posted` on the stored event (outbox.deliver): attaches the stored PDF; a PDF
 *     whose printed remittance account is no longer in force is not sent: the email publishes the
 *     request again, step 2 stores the next version and its stored event sends the email (T-0470).
 *
 * No image ships Chromium (T-0392, DL-1474, ADR-0136 amendment 1): steps 1-2 are registered only with
 * a configured renderer (LF_CHROMIUM_EXECUTABLE_PATH); without one nothing is requested, queued or
 * dead-lettered. The email (step 3) is registered whenever SMTP is configured: it fires only when a
 * PDF was stored, so no invoice email goes out without the invoice (DL-1514, revisited by DL-1575).
 */
import { INVOICE_POSTED } from '@ledgerforce/ar';
import {
  storedInvoicePaymentLinks,
  stripePaymentLinkCheckHandler,
  stripePaymentLinkPostedHandler,
  stripePaymentLinkPrepareHandler,
  stripePaymentLinkSwitchOffHandler,
  type PaymentLinkLog,
  type StripeClient,
} from '@ledgerforce/connector-stripe';
import type { PdfRenderer } from '@ledgerforce/documents';
import {
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  insertInvoiceRendition,
  invoiceEmailPayload,
  invoiceEmailRouteOf,
  loadInvoiceRenditionSource,
  pdfRendererFromEnv,
  pdfRendererOptionsFromEnv,
  PDF_PURPOSE_REISSUE_ONLY,
  pdfRequestPurposeOf,
  RenditionError,
  renderInvoiceRendition,
  storeInvoiceRendition,
  type InvoiceDocumentOptions,
  type PdfRenderPort,
  type RenderedInvoice,
  type RenderLimits,
} from '@ledgerforce/documents';
import type { Database } from '@ledgerforce/db';
import { storedInvoiceEmailHandler, type EmailSender } from '@ledgerforce/email';
import type { OutboxEvent, OutboxHandler } from '@ledgerforce/outbox';
import type { Transaction } from 'kysely';

/** Publishes an outbox event in the handler's transaction (main.ts wires `enqueue`). */
export interface InvoiceEventOutbox {
  publish(
    trx: Transaction<Database>,
    e: {
      companyId: string;
      topic: string;
      aggregateType: string;
      aggregateId: string;
      payload: Record<string, unknown>;
    },
  ): Promise<void>;
}

export const INVOICE_PDF_REQUEST_HANDLER = 'documents.invoice_pdf_request';

/** Step 1: a posted invoice asks for its PDF; nothing renders on outbox.deliver. */
export function invoicePdfRequestHandler(deps: { outbox: InvoiceEventOutbox }): OutboxHandler {
  return {
    name: INVOICE_PDF_REQUEST_HANDLER,
    topics: [INVOICE_POSTED],
    async handle(trx, event): Promise<void> {
      if (!event.companyId) {
        throw new RenditionError('NOT_FOUND', `event ${event.id} names no company`);
      }
      const partyId = event.payload['partyId'];
      await deps.outbox.publish(trx, {
        companyId: event.companyId,
        topic: INVOICE_PDF_REQUESTED,
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        payload: typeof partyId === 'string' ? { partyId } : {},
      });
    },
  };
}

export const INVOICE_PDF_HANDLER = 'documents.invoice_pdf';

/** What the PDF handler's `prepare` hands to its `handle` (T-0438). */
type PreparedRendition =
  { kind: 'stored'; renditionId: string } | { kind: 'rendered'; rendered: RenderedInvoice };

function isPreparedRendition(p: unknown): p is PreparedRendition {
  const k = (p as { kind?: unknown } | null | undefined)?.kind;
  return k === 'stored' || k === 'rendered';
}

/**
 * Step 2 (outbox.render): render once, store, and announce the stored PDF. `prepare` loads the
 * invoice in its own tenant transaction and renders with none open; `handle` stores the PDF and
 * publishes the stored event with the inbox row (T-0438, DL-1603). Called directly without a
 * prepared value, `handle` loads, renders and stores in its transaction (storeInvoiceRendition).
 */
export function invoicePdfHandler(deps: {
  renderer: PdfRenderPort;
  outbox: InvoiceEventOutbox;
  /** The KMS of the render path: the PDF prints the designated remittance account (ADR-0079). */
  kms?: InvoiceDocumentOptions['kms'];
  /** Size cap before Chromium; default INVOICE_RENDER_LIMITS (T-0390, DL-1573). */
  limits?: RenderLimits;
}): OutboxHandler {
  const companyOf = (event: OutboxEvent): string => {
    if (!event.companyId) {
      throw new RenditionError('NOT_FOUND', `event ${event.id} names no company`);
    }
    return event.companyId;
  };
  const limits = deps.limits ? { limits: deps.limits } : {};
  return {
    name: INVOICE_PDF_HANDLER,
    topics: [INVOICE_PDF_REQUESTED],
    async prepare(ctx, event): Promise<PreparedRendition> {
      const companyId = companyOf(event);
      const source = await ctx.read((trx) =>
        loadInvoiceRenditionSource(trx, {
          companyId,
          invoiceId: event.aggregateId,
          kms: deps.kms ?? null,
          ...limits,
        }),
      );
      if (source.kind === 'stored') return source;
      // Chromium runs here, with no transaction or pooled connection held (RQ-0252 F2).
      return { kind: 'rendered', rendered: await renderInvoiceRendition(deps.renderer, source) };
    },
    async handle(trx, event, prepared): Promise<void> {
      const companyId = companyOf(event);
      let renditionId: string;
      let stored = false;
      if (!isPreparedRendition(prepared)) {
        ({ renditionId, stored } = await storeInvoiceRendition(trx, {
          companyId,
          invoiceId: event.aggregateId,
          renderer: deps.renderer,
          sourceEventId: event.id,
          kms: deps.kms ?? null,
          ...limits,
        }));
      } else if (prepared.kind === 'stored') {
        renditionId = prepared.renditionId; // append-only row: the id stays valid
      } else {
        const { rendered } = prepared;
        if (rendered.companyId !== companyId || rendered.invoiceId !== event.aggregateId) {
          throw new RenditionError('NOT_FOUND', `event ${event.id}: render of another invoice`);
        }
        // Stores only a checked render, re-checks the invoice and the printed remittance account;
        // a changed account is retryable and the retry renders again (T-0461, DL-1648, DL-1650).
        ({ renditionId, stored } = await insertInvoiceRendition(trx, rendered, {
          sourceEventId: event.id,
        }));
      }
      // A reissue-only request (download, Salesforce link) announces only a new version, and its
      // stored event never emails (T-0470 security review M-2 and L-1, DL-1695, DL-1696).
      const purpose = pdfRequestPurposeOf(event.payload);
      if (purpose === PDF_PURPOSE_REISSUE_ONLY && !stored) return;
      // A review's request (T-0487) carries the review and whom its person approved the held email
      // going to; the email handler checks the recipients at the send (T-0508 R-3, DL-1801). The
      // route builder carries them forward (security review 1 M-1, DL-1835).
      const received = invoiceEmailRouteOf(event.payload);
      // A review's request queued by T-0487 code carries no approved recipients: the email event
      // goes on without the review, and the email handler holds it for a person to confirm whom it
      // goes to (security review 2 L-b, DL-1843). The builder still refuses a review without them.
      const route =
        received &&
        received.reviewId !== null &&
        received.recipientsSha256 === null &&
        purpose !== PDF_PURPOSE_REISSUE_ONLY
          ? { ...received, reviewId: null }
          : received;
      await deps.outbox.publish(trx, {
        companyId,
        topic: INVOICE_PDF_STORED,
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        payload: route
          ? invoiceEmailPayload({ ...route, purpose }, { renditionId })
          : { renditionId, purpose },
      });
    },
  };
}

/**
 * The PDF handler when a renderer is configured (LF_CHROMIUM_EXECUTABLE_PATH set; a malformed
 * path throws, as PdfRenderer's options do), else null (T-0392, DL-1474).
 */
export function invoicePdfHandlerFromEnv(
  env: NodeJS.ProcessEnv,
  deps: Parameters<typeof invoicePdfHandler>[0],
): OutboxHandler | null {
  if (pdfRendererOptionsFromEnv(env).executablePath === undefined) return null;
  return invoicePdfHandler(deps);
}

/**
 * The invoice handlers of the worker (T-0408, T-0390). With LF_CHROMIUM_EXECUTABLE_PATH set: one
 * renderer, the PDF request and the PDF job. With SMTP: the invoice email, which attaches the
 * stored PDF, with or without a renderer here (it fires only on a stored PDF; DL-1575). Order:
 * request, PDF job, email. Unset renderer: no renderer, nothing requested or rendered, so no PDF is
 * stored and no invoice email is sent; nothing fails into Sync issues. A malformed or writable path
 * throws at start.
 */
export function invoiceHandlersFromEnv(
  env: NodeJS.ProcessEnv,
  deps: {
    sender: EmailSender | null;
    outbox: InvoiceEventOutbox;
    kms?: InvoiceDocumentOptions['kms'];
    /**
     * T-0501 (ADR-0147): the Stripe client for payment links, with the short link deadline
     * (PAYMENT_LINK_TIMEOUT_MS). The email reads stored links only and asks the prepare handler for
     * a missing one; stale links are switched off one by one. The link handlers are registered
     * with or without it (security review M3): without it the prepare handler answers
     * `unavailable` (the email shows the other ways to pay or the contact line) and a switch-off
     * fails permanently into a Sync issue.
     */
    stripe?: StripeClient | null;
    /** Log lines of the link handlers (ids, outcomes and codes only). */
    log?: PaymentLinkLog;
  },
): { renderer: PdfRenderer | null; handlers: OutboxHandler[] } {
  const renderer = pdfRendererFromEnv(env);
  const kms = deps.kms === undefined ? {} : { kms: deps.kms };
  const handlers: OutboxHandler[] = renderer
    ? [
        invoicePdfRequestHandler({ outbox: deps.outbox }),
        invoicePdfHandler({ renderer, outbox: deps.outbox, ...kms }),
      ]
    : [];
  // The email requests a reissue of an outdated stored PDF through the outbox (T-0470, DL-1685).
  const stripe = deps.stripe ?? null;
  const log = deps.log === undefined ? {} : { log: deps.log };
  if (deps.sender) {
    handlers.push(
      storedInvoiceEmailHandler({
        sender: deps.sender,
        outbox: deps.outbox,
        ...kms,
        paymentLinkStore: storedInvoicePaymentLinks(),
      }),
    );
  }
  handlers.push(
    stripePaymentLinkPrepareHandler({ client: stripe, outbox: deps.outbox, ...log }),
    stripePaymentLinkCheckHandler({ outbox: deps.outbox, ...log }),
    stripePaymentLinkSwitchOffHandler({ client: stripe, ...log }),
    stripePaymentLinkPostedHandler({ outbox: deps.outbox }),
  );
  return { renderer, handlers };
}
