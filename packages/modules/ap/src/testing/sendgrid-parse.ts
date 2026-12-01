/**
 * Recorded SendGrid Inbound Parse POSTs for tests (T-0223, RQ-0208 S5–S9). No live provider.
 *
 * Shape: `multipart/form-data` as SendGrid posts with "Post the raw, full MIME message"
 * (`send_raw`): the raw message in `email`, the SMTP envelope as JSON in `envelope`
 * (`{"to": [..], "from": ".."}`) and SendGrid's own verdict fields (RQ-0208 S6, S7, S9). The
 * message is the byte-exact recorded `fixtures/mailgun-inbound-bill.eml` (a supplier invoice PDF;
 * the transport does not change the message). The signature (security policy, RQ-0208 F1/F2) is
 * base64 DER ECDSA P-256/SHA-256 over timestamp ‖ raw body; tests sign at run time with a per-run
 * key pair because the timestamp must be fresh. SendGrid's own recorded vector is
 * `SENDGRID_VECTOR`.
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { encodeMultipart, MAILGUN_BILL_EML, type FormField } from './mailgun-forward.ts';

/**
 * SendGrid's recorded Event Webhook test vector (sendgrid-nodejs eventwebhook.spec.js, MIT;
 * RQ-0208 S5, reproduced in X1). A published test key, not a credential.
 */
export const SENDGRID_VECTOR = {
  publicKey:
    'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE83T4O/n84iotIvIW4mdBgQ/7dAfSmpqIM8kF9mN1flpVKS3GRqe62gw+2fNNRaINXvVpiglSI8eNEc6wEA3F+g==',
  signature:
    'MEUCIGHQVtGj+Y3LkG9fLcxf3qfI10QysgDWmMOVmxG0u6ZUAiEAyBiXDWzM+uOe5W0JuG+luQAbPIqHh89M15TluLtEZtM=',
  timestamp: '1600112502',
  payload: Buffer.from(
    `${JSON.stringify([
      {
        email: 'hello@world.com',
        event: 'dropped',
        reason: 'Bounced Address',
        sg_event_id: 'ZHJvcC0xMDk5NDkxOS1MUnpYbF9OSFN0T0doUTRrb2ZTbV9BLTA',
        sg_message_id: 'LRzXl_NHStOGhQ4kofSm_A.filterdrecv-p3mdw1-756b745b58-kmzbl-18-5F5FC76C-9.0',
        'smtp-id': '<LRzXl_NHStOGhQ4kofSm_A@ismtpd0039p1iad1.sendgrid.net>',
        timestamp: 1600112492,
      },
    ])}\r\n`,
  ),
} as const;

/** A fresh P-256 key pair; `publicKey` is base64 SPKI DER as SendGrid's security policy shows it. */
export function sendgridKeyPair(): { privateKey: KeyObject; publicKey: string } {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
}

export const sendgridSign = (privateKey: KeyObject, timestamp: string, body: Buffer): string =>
  sign('sha256', Buffer.concat([Buffer.from(timestamp), body]), {
    key: privateKey,
    dsaEncoding: 'der',
  }).toString('base64');

export interface SendgridParseOptions {
  readonly privateKey: KeyObject;
  /** Envelope `to` addresses. */
  readonly to: readonly string[];
  readonly email?: Buffer;
  readonly timestamp?: number;
  /** Replace the envelope field's value (malformed envelopes). */
  readonly envelope?: string;
  /** Replace the computed signature (forgeries); `null` omits the header. */
  readonly signature?: string | null;
  /** `null` omits the timestamp header. */
  readonly timestampHeader?: string | null;
  readonly extra?: readonly FormField[];
  readonly omit?: readonly string[];
}

export const SENDGRID_SIGNATURE_HEADER = 'x-twilio-email-event-webhook-signature';
export const SENDGRID_TIMESTAMP_HEADER = 'x-twilio-email-event-webhook-timestamp';

/** A signed SendGrid Inbound Parse (`send_raw`) POST: body, content type and headers. */
export function sendgridParse(o: SendgridParseOptions): {
  body: Buffer;
  contentType: string;
  headers: Record<string, string>;
  timestamp: string;
} {
  const timestamp = String(o.timestamp ?? Math.floor(Date.now() / 1000));
  const envelope =
    o.envelope ??
    JSON.stringify({ to: o.to, from: 'bounces+accounts=paperco.example@paperco.example' });
  const fields: FormField[] = [
    ['dkim', '{@paperco.example : pass}'],
    ['email', o.email ?? MAILGUN_BILL_EML],
    ['to', o.to.join(', ')],
    ['from', 'Paper Co Accounts <accounts@paperco.example>'],
    ['sender_ip', '192.0.2.40'],
    ['spam_report', 'Spam detection software has NOT identified this incoming email as spam.'],
    ['envelope', envelope],
    ['charsets', '{"to":"UTF-8","from":"UTF-8","subject":"UTF-8"}'],
    ['SPF', 'pass'],
    ['spam_score', '0.1'],
    ['subject', 'Invoice INV-2215'],
    ...(o.extra ?? []),
  ];
  const omit = new Set(o.omit ?? []);
  const form = encodeMultipart(
    fields.filter(([n]) => !omit.has(n)),
    'xYzZY',
  );
  const signature =
    o.signature === undefined ? sendgridSign(o.privateKey, timestamp, form.body) : o.signature;
  const tsHeader = o.timestampHeader === undefined ? timestamp : o.timestampHeader;
  const headers: Record<string, string> = {};
  if (signature !== null) headers[SENDGRID_SIGNATURE_HEADER] = signature;
  if (tsHeader !== null) headers[SENDGRID_TIMESTAMP_HEADER] = tsHeader;
  return { ...form, headers, timestamp };
}
