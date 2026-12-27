/**
 * The events on the way to the invoice email, and what they carry (T-0508 security review 1 M-1,
 * DL-1835). Four events lead to the email: the review's PDF request, the stored PDF, the payment
 * link request and the event after the link was prepared. The email handler can also publish a new
 * PDF request (the stored PDF is outdated) or a link request. Each event carries forward the
 * customer, the purpose, the review and the recipients a person approved for this send. All of them
 * are built here, so a new step cannot drop the recipients: `recipientsSha256` is a required field
 * of the route, and a reviewed email event without it cannot be built.
 */
import { invoiceRecipientsDigest } from './invoice-amounts.ts';
import { PDF_PURPOSE_INVOICE_EMAIL, type PdfRequestPurpose } from './invoice-reissue.ts';

/**
 * The digest of "no recipients" (`invoiceRecipientsDigest` of two empty lists). A review that
 * decided while the customer had no Billing To contact carries it, so the first contact added
 * later is asked about, never sent to unasked (security review 1 M-1 route c).
 */
export const NO_RECIPIENTS_DIGEST = invoiceRecipientsDigest({ to: [], cc: [] });

const DIGEST_RE = /^[0-9a-f]{64}$/;

/** What every event on the way to the invoice email carries forward. */
export interface InvoiceEmailRoute {
  readonly partyId: string;
  /** As on the event; null when absent (queued before T-0470, read as `invoice_email`). */
  readonly purpose: PdfRequestPurpose | null;
  /** The PDF review that decided this send (T-0487), or null. */
  readonly reviewId: string | null;
  /**
   * The digest of the recipients a person approved or confirmed for this send, checked by the
   * email handler before it sends (T-0508 R-3); null when no person's review decided it.
   */
  readonly recipientsSha256: string | null;
}

/** The route an event carries, or null when it names no customer. */
export function invoiceEmailRouteOf(payload: Record<string, unknown>): InvoiceEmailRoute | null {
  const partyId = payload['partyId'];
  if (typeof partyId !== 'string') return null;
  const purpose = payload['purpose'];
  const reviewId = payload['reviewId'];
  const digest = payload['recipientsSha256'];
  return {
    partyId,
    purpose: purpose === 'invoice_email' || purpose === 'reissue_only' ? purpose : null,
    reviewId: typeof reviewId === 'string' ? reviewId : null,
    recipientsSha256: typeof digest === 'string' && DIGEST_RE.test(digest) ? digest : null,
  };
}

/** What a step adds to the route: the stored version, or what became of the payment link. */
export interface InvoiceEmailEventExtras {
  readonly renditionId?: string;
  readonly paymentLink?: 'ready' | 'unavailable';
  /** The Idempotency-Key of a confirmation on the PDF page (`confirmHeldEmailRecipients`). */
  readonly confirmationKey?: string;
}

/** The payload of the next event on the way to the invoice email (see the file comment). */
export function invoiceEmailPayload(
  route: InvoiceEmailRoute,
  extras: InvoiceEmailEventExtras = {},
): Record<string, unknown> {
  if (
    route.reviewId !== null &&
    (route.purpose ?? PDF_PURPOSE_INVOICE_EMAIL) === PDF_PURPOSE_INVOICE_EMAIL &&
    route.recipientsSha256 === null
  ) {
    throw new Error(
      `review ${route.reviewId}: an invoice email a review decided to send must carry the approved recipients`,
    );
  }
  return {
    partyId: route.partyId,
    ...(route.purpose !== null ? { purpose: route.purpose } : {}),
    ...(route.reviewId !== null ? { reviewId: route.reviewId } : {}),
    ...(route.recipientsSha256 !== null ? { recipientsSha256: route.recipientsSha256 } : {}),
    ...(extras.renditionId !== undefined ? { renditionId: extras.renditionId } : {}),
    ...(extras.paymentLink !== undefined ? { paymentLink: extras.paymentLink } : {}),
    ...(extras.confirmationKey !== undefined ? { confirmationKey: extras.confirmationKey } : {}),
  };
}
