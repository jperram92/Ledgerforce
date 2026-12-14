/**
 * Bills inbox SaaS transport: SendGrid Inbound Parse with a signed security policy (T-0223,
 * ADR-0126, RQ-0208).
 *
 * SendGrid POSTs `multipart/form-data` with the raw message in `email` ("Post the raw, full MIME
 * message") and the SMTP envelope as JSON in `envelope`. With a security policy attached, the
 * request carries `X-Twilio-Email-Event-Webhook-Timestamp` and `X-Twilio-Email-Event-Webhook-
 * Signature` = base64 DER ECDSA P-256/SHA-256 over timestamp ‖ raw body (RQ-0208 F1/F2). The
 * whole body — message and envelope — is signed, so it is verified over the raw bytes before the
 * form is parsed, and only an identical request can repeat: the replay key is SHA-256 of the
 * signed message, recorded per company in `app.inbound_delivery_receipt` before the message is
 * parsed (a repeat is `duplicate`; SendGrid retries every non-2xx, RQ-0208 F4). Routing reuses
 * ADR-0099: every envelope recipient `bills-<token>@<inbound domain>` resolved through
 * `app.bill_inbox_route()`. Errors carry the fixed ADR-0099 reason codes, never keys or content.
 */
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { Database } from '@ledgerforce/db';
import type { Kysely } from 'kysely';
import { deliverOnce, routeRecipients } from './inbound-delivery.ts';
import {
  InboundWebhookError,
  parseMultipartForm,
  type FormPart,
  type InboundOutcome,
} from './inbound-webhook.ts';

export const SENDGRID_TOLERANCE_SECONDS = 300;
export const SENDGRID_SIGNATURE_HEADER = 'x-twilio-email-event-webhook-signature';
export const SENDGRID_TIMESTAMP_HEADER = 'x-twilio-email-event-webhook-timestamp';
/** Most envelope recipients read (a larger envelope is malformed). */
export const MAX_ENVELOPE_RECIPIENTS = 50;

const TIMESTAMP = /^\d{1,12}$/;
// A DER P-256 signature is at most 72 bytes = 96 base64 characters.
const BASE64_SIGNATURE = /^(?=.{8,96}$)[A-Za-z0-9+/]+={0,2}$/;

/**
 * A SendGrid security-policy public key: base64 SPKI DER as SendGrid shows it, or PEM. Only an
 * EC P-256 public key is accepted (anything else throws, naming no key material).
 */
export function sendgridPublicKey(text: string): KeyObject {
  const t = text.trim();
  let key: KeyObject;
  try {
    key = t.startsWith('-----BEGIN')
      ? createPublicKey({ key: t, format: 'pem' })
      : /^[A-Za-z0-9+/]+={0,2}$/.test(t)
        ? createPublicKey({ key: Buffer.from(t, 'base64'), format: 'der', type: 'spki' })
        : (() => {
            throw new Error('not base64');
          })();
  } catch {
    throw new Error('SendGrid inbound key: not a public key (base64 SPKI DER or PEM)');
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('SendGrid inbound key: must be an EC P-256 public key');
  }
  return key;
}

/** SHA-256 of the signed message (timestamp ‖ body): the replay key (ADR-0126 rule 5). */
export const sendgridReplayKey = (timestamp: string, body: Buffer): Buffer =>
  createHash('sha256').update(timestamp).update(body).digest();

/**
 * Throws InboundWebhookError unless `signature` is a SendGrid security-policy signature over
 * timestamp ‖ body by one of `keys`, and the timestamp is within the window. A forgery is
 * `bad_signature` whatever its age (the window is checked only for a valid signature).
 */
export function verifySendgridSignature(
  h: { timestamp?: string | undefined; signature?: string | undefined },
  body: Buffer,
  keys: readonly KeyObject[],
  nowSeconds: number,
  toleranceSeconds: number = SENDGRID_TOLERANCE_SECONDS,
): void {
  if (keys.length === 0) throw new InboundWebhookError('not_configured');
  if (!h.timestamp || !h.signature) throw new InboundWebhookError('missing_signature');
  if (!TIMESTAMP.test(h.timestamp) || !BASE64_SIGNATURE.test(h.signature)) {
    throw new InboundWebhookError('bad_signature');
  }
  const signed = Buffer.concat([Buffer.from(h.timestamp), body]);
  const sig = Buffer.from(h.signature, 'base64');
  let matched = false;
  for (const key of keys) {
    // Every key is tried; a malformed DER signature verifies as false or throws (both refused).
    try {
      if (verify('sha256', signed, { key, dsaEncoding: 'der' }, sig)) matched = true;
    } catch {
      // not a valid DER signature for this key
    }
  }
  if (!matched) throw new InboundWebhookError('bad_signature');
  const age = BigInt(Math.trunc(nowSeconds)) - BigInt(h.timestamp);
  const tolerance = BigInt(Math.trunc(toleranceSeconds));
  if (age > tolerance || age < -tolerance) throw new InboundWebhookError('stale_timestamp');
}

/** The `to` addresses of a SendGrid `envelope` field; anything else is malformed_form. */
export function envelopeRecipients(raw: string): string[] {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new InboundWebhookError('malformed_form');
  }
  const to =
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as { to?: unknown }).to
      : undefined;
  if (
    !Array.isArray(to) ||
    to.length === 0 ||
    to.length > MAX_ENVELOPE_RECIPIENTS ||
    !to.every((r): r is string => typeof r === 'string')
  ) {
    throw new InboundWebhookError('malformed_form');
  }
  return to;
}

export interface SendgridInboundOptions {
  /** Security-policy public keys (several during a roll), as configured. */
  readonly publicKeys: readonly string[];
  readonly inboundDomain: string;
  readonly nowSeconds?: number;
}

const only = (parts: readonly FormPart[], name: string): FormPart | null => {
  const found = parts.filter((p) => p.name === name);
  return found.length === 1 ? (found[0] ?? null) : null;
};

/**
 * Handle one SendGrid Inbound Parse POST whose body (≤ INBOUND_BODY_LIMIT) has been read. Order:
 * signature → timestamp → form → route shape → envelope → routing → per company: receipt (repeat
 * = duplicate, nothing parsed) → ingest.
 */
export async function receiveSendgridInbound(
  db: Kysely<Database>,
  req: {
    body: Buffer;
    contentType: string;
    timestamp?: string | undefined;
    signature?: string | undefined;
  },
  opts: SendgridInboundOptions,
): Promise<InboundOutcome> {
  if (opts.publicKeys.length === 0 || opts.inboundDomain === '') {
    throw new InboundWebhookError('not_configured');
  }
  const keys = opts.publicKeys.map(sendgridPublicKey);
  verifySendgridSignature(
    { timestamp: req.timestamp, signature: req.signature },
    req.body,
    keys,
    opts.nowSeconds ?? Math.floor(Date.now() / 1000),
  );
  const timestamp = req.timestamp ?? '';
  // The Content-Type is not signed; the parser requires the body to start with the boundary it
  // names, so it can only name the one the signed first line fixes (RQ-0208 F2).
  const parts = parseMultipartForm(req.body, req.contentType);
  const email = only(parts, 'email');
  const envelope = only(parts, 'envelope');
  if (!email || !envelope) throw new InboundWebhookError('misconfigured_route');
  const recipients = envelopeRecipients(envelope.data.toString('utf8'));

  const targets = await routeRecipients(db, recipients, opts.inboundDomain);
  return deliverOnce(db, targets, 'sendgrid', sendgridReplayKey(timestamp, req.body), email.data);
}
