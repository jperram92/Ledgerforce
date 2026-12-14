/**
 * Recorded AWS SES (S3 action) + SNS HTTP deliveries for tests (T-0224, RQ-0242 S5–S9, X2). No
 * live provider.
 *
 * Shapes: an SNS HTTP POST body is a JSON object (`Type`, `MessageId`, `TopicArn`, `Message`,
 * `Timestamp`, `SignatureVersion`, `Signature`, `SigningCertURL`, and `Subject` / `SubscribeURL` /
 * `Token` by type), sent as `text/plain; charset=UTF-8` with `x-amz-sns-message-type`. An SES
 * receiving notification for the S3 action is a JSON `Message` with `notificationType: Received`,
 * `mail`, and `receipt` whose `action` names the bucket and object key (RQ-0242 S7).
 *
 * Signing: SNS signs with RSA (SignatureVersion 1 = SHA1, 2 = SHA256) over `key\nvalue\n` of the
 * signable keys (AWS's validator, S5) with a certificate published at
 * `https://sns.<region>.amazonaws.com/SimpleNotificationService-<hex>.pem`. Tests make a fresh
 * RSA-2048 key per run and a self-signed X.509 certificate for it with the small DER writer below,
 * so no certificate or private key is committed (gate 7).
 */
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

export const SES_TEST_REGION = 'ap-southeast-2';
export const SES_TEST_TOPIC = `arn:aws:sns:${SES_TEST_REGION}:123456789012:lf-bills-inbound`;
export const SES_TEST_BUCKET = 'lf-bills-inbound-test';
export const SES_TEST_PREFIX = 'inbound/';
export const SES_TEST_CERT_URL = `https://sns.${SES_TEST_REGION}.amazonaws.com/SimpleNotificationService-0123456789abcdef0123456789abcdef.pem`;

// --- a minimal DER writer (X.690), enough for one self-signed certificate ---
const derLength = (n: number): Buffer =>
  n < 0x80
    ? Buffer.from([n])
    : n < 0x100
      ? Buffer.from([0x81, n])
      : n < 0x10000
        ? Buffer.from([0x82, n >> 8, n & 0xff])
        : Buffer.from([0x83, n >> 16, (n >> 8) & 0xff, n & 0xff]);
const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};
const seq = (...p: Buffer[]): Buffer => tlv(0x30, ...p);
const set = (...p: Buffer[]): Buffer => tlv(0x31, ...p);
const integer = (b: Buffer): Buffer =>
  tlv(0x02, (b[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
const SHA256_WITH_RSA = seq(
  Buffer.from('06092a864886f70d01010b', 'hex'),
  Buffer.from('0500', 'hex'),
);
const commonName = (cn: string): Buffer =>
  seq(set(seq(Buffer.from('0603550403', 'hex'), tlv(0x0c, Buffer.from(cn, 'utf8')))));
const utcTime = (d: Date): Buffer => {
  const p = (n: number) => String(n).padStart(2, '0');
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(s, 'ascii'));
};

export interface SnsTestSigner {
  readonly privateKey: KeyObject;
  /** PEM of a self-signed certificate (CN sns.amazonaws.com) for the public key. */
  readonly certificatePem: string;
}

/** A fresh RSA-2048 key and a self-signed certificate valid from `notBefore` to `notAfter`. */
export function snsTestSigner(
  notBefore: Date = new Date('2026-01-01T00:00:00Z'),
  notAfter: Date = new Date('2036-01-01T00:00:00Z'),
): SnsTestSigner {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const name = commonName('sns.amazonaws.com');
  const tbs = seq(
    tlv(0xa0, integer(Buffer.from([2]))),
    integer(createHash('sha256').update(spki).digest().subarray(0, 8)),
    SHA256_WITH_RSA,
    name,
    seq(utcTime(notBefore), utcTime(notAfter)),
    name,
    spki,
  );
  const signature = sign('sha256', tbs, privateKey);
  const der = seq(tbs, SHA256_WITH_RSA, tlv(0x03, Buffer.from([0]), signature));
  const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n');
  const label = 'CERTIFICATE';
  return {
    privateKey,
    certificatePem: `-----BEGIN ${label}-----\n${b64.trim()}\n-----END ${label}-----\n`,
  };
}

const SIGNABLE: Record<string, readonly string[]> = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: [
    'Message',
    'MessageId',
    'SubscribeURL',
    'Timestamp',
    'Token',
    'TopicArn',
    'Type',
  ],
  UnsubscribeConfirmation: [
    'Message',
    'MessageId',
    'SubscribeURL',
    'Timestamp',
    'Token',
    'TopicArn',
    'Type',
  ],
};

/** Signs an SNS message as SNS does (RQ-0242 S5) and returns the full HTTP body object. */
export function snsSign(
  signer: SnsTestSigner,
  fields: Record<string, string>,
  opts: { version?: '1' | '2'; certUrl?: string } = {},
): Record<string, string> {
  const version = opts.version ?? '2';
  const keys = SIGNABLE[fields['Type'] ?? ''] ?? [];
  let text = '';
  for (const k of keys) {
    const v = fields[k];
    if (v !== undefined) text += `${k}\n${v}\n`;
  }
  const signature = sign(
    version === '1' ? 'RSA-SHA1' : 'RSA-SHA256',
    Buffer.from(text, 'utf8'),
    signer.privateKey,
  ).toString('base64');
  return {
    ...fields,
    SignatureVersion: version,
    Signature: signature,
    SigningCertURL: opts.certUrl ?? SES_TEST_CERT_URL,
  };
}

let counter = 0;
const snsMessageId = (): string => {
  counter += 1;
  const h = createHash('sha256')
    .update(`sns-${process.pid}-${counter}-${Date.now()}`)
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

export const snsTimestamp = (seconds: number): string =>
  new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, '.000Z');

/** The SES `Received` notification for an S3 action (RQ-0242 S7), as the SNS `Message` string. */
export function sesReceivedMessage(o: {
  recipients: readonly string[];
  objectKey: string;
  bucket?: string;
  topicArn?: string;
  messageId?: string;
}): string {
  const messageId = o.messageId ?? o.objectKey.split('/').pop() ?? 'm';
  return JSON.stringify({
    notificationType: 'Received',
    mail: {
      timestamp: '2026-12-13T01:02:03.000Z',
      source: 'accounts@supplier.example',
      messageId,
      destination: o.recipients,
      headersTruncated: false,
      headers: [{ name: 'Subject', value: 'Invoice 2215' }],
      commonHeaders: { subject: 'Invoice 2215' },
    },
    receipt: {
      timestamp: '2026-12-13T01:02:03.000Z',
      processingTimeMillis: 420,
      recipients: o.recipients,
      spamVerdict: { status: 'PASS' },
      virusVerdict: { status: 'PASS' },
      spfVerdict: { status: 'PASS' },
      dkimVerdict: { status: 'PASS' },
      dmarcVerdict: { status: 'PASS' },
      action: {
        type: 'S3',
        topicArn: o.topicArn ?? SES_TEST_TOPIC,
        bucketName: o.bucket ?? SES_TEST_BUCKET,
        objectKey: o.objectKey,
      },
    },
  });
}

/** A signed SNS Notification carrying `message`. */
export function snsNotification(
  signer: SnsTestSigner,
  message: string,
  o: {
    timestampSeconds?: number;
    topicArn?: string;
    version?: '1' | '2';
    certUrl?: string;
    subject?: string;
  } = {},
): Record<string, string> {
  const fields: Record<string, string> = {
    Type: 'Notification',
    MessageId: snsMessageId(),
    TopicArn: o.topicArn ?? SES_TEST_TOPIC,
    Message: message,
    Timestamp: snsTimestamp(o.timestampSeconds ?? Math.floor(Date.now() / 1000)),
    UnsubscribeURL: `https://sns.${SES_TEST_REGION}.amazonaws.com/?Action=Unsubscribe&SubscriptionArn=${o.topicArn ?? SES_TEST_TOPIC}:sub`,
  };
  if (o.subject !== undefined) fields['Subject'] = o.subject;
  const signOpts: { version?: '1' | '2'; certUrl?: string } = {};
  if (o.version) signOpts.version = o.version;
  if (o.certUrl) signOpts.certUrl = o.certUrl;
  return snsSign(signer, fields, signOpts);
}

/** A signed SubscriptionConfirmation (or UnsubscribeConfirmation) for `topicArn`. */
export function snsSubscriptionConfirmation(
  signer: SnsTestSigner,
  o: {
    timestampSeconds?: number;
    topicArn?: string;
    subscribeUrl?: string;
    type?: 'SubscriptionConfirmation' | 'UnsubscribeConfirmation';
  } = {},
): Record<string, string> {
  const topic = o.topicArn ?? SES_TEST_TOPIC;
  const token = createHash('sha256').update(snsMessageId()).digest('hex');
  return snsSign(signer, {
    Type: o.type ?? 'SubscriptionConfirmation',
    MessageId: snsMessageId(),
    Token: token,
    TopicArn: topic,
    Message: `You have chosen to subscribe to the topic ${topic}.`,
    SubscribeURL:
      o.subscribeUrl ??
      `https://sns.${SES_TEST_REGION}.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(topic)}&Token=${token}`,
    Timestamp: snsTimestamp(o.timestampSeconds ?? Math.floor(Date.now() / 1000)),
  });
}

/** The HTTP body SNS posts for a message object. */
export const snsBody = (m: Record<string, string>): Buffer =>
  Buffer.from(JSON.stringify(m), 'utf8');
