/**
 * Recorded Postmark inbound webhook POSTs for tests (T-0224, RQ-0242 S1–S4). No live provider.
 *
 * Shape: `application/json`, the `InboundWebhook` object of Postmark's own SDK (S1) — `From`,
 * `To`, `ToFull`, `OriginalRecipient`, `MessageID`, `RawEmail` (with "Include raw email content in
 * JSON payload" on), `Headers`, `Attachments`, … — authenticated only by HTTP Basic credentials
 * from the webhook URL (S2). The message is the byte-exact recorded
 * `fixtures/mailgun-inbound-bill.eml` (the transport does not change the message). Credentials are
 * made per run (no key-like literal, gate 7).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { MAILGUN_BILL_EML } from './mailgun-forward.ts';

/** A fresh `user:password` credential pair of the accepted strength (password 43 characters). */
export function postmarkCredential(user = 'postmark'): string {
  return `${user}:${randomBytes(32).toString('base64url')}`;
}

/** The `Authorization` header Postmark sends for a credential pair. */
export const postmarkAuthorization = (credential: string): string =>
  `Basic ${Buffer.from(credential, 'utf8').toString('base64')}`;

export interface PostmarkInboundOptions {
  readonly originalRecipient: string;
  readonly raw?: Buffer | null;
  readonly messageId?: string;
  /** Header `To` (sender-controlled; never used for routing). */
  readonly to?: string;
}

/** The JSON body Postmark posts for one inbound message. */
export function postmarkInbound(o: PostmarkInboundOptions): Buffer {
  const raw = o.raw === undefined ? MAILGUN_BILL_EML : o.raw;
  const to = o.to ?? o.originalRecipient;
  const body: Record<string, unknown> = {
    FromName: 'Supplier Accounts',
    MessageStream: 'inbound',
    From: 'accounts@supplier.example',
    FromFull: { Email: 'accounts@supplier.example', Name: 'Supplier Accounts', MailboxHash: '' },
    To: to,
    ToFull: [{ Email: to, Name: '', MailboxHash: '' }],
    Cc: '',
    CcFull: [],
    Bcc: '',
    BccFull: [],
    OriginalRecipient: o.originalRecipient,
    Subject: 'Invoice 2215',
    MessageID: o.messageId ?? randomUUID(),
    ReplyTo: '',
    MailboxHash: '',
    Date: 'Sun, 13 Dec 2026 01:02:03 +1100',
    TextBody: 'Please find our invoice attached.',
    HtmlBody: '',
    StrippedTextReply: '',
    Tag: '',
    Headers: [{ Name: 'X-Spam-Status', Value: 'No' }],
    Attachments: [],
  };
  if (raw !== null) body['RawEmail'] = raw.toString('utf8');
  return Buffer.from(JSON.stringify(body), 'utf8');
}
