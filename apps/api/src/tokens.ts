/** Injection token for the Kysely instance (lf_app pool). */
export const DB = Symbol('DB');
/** Injection token for the request clock (sessions' clock; tests inject one). */
export const CLOCK = Symbol('CLOCK');
/** Injection token for the MFA policy (ADR-0025: which acr values mean MFA). */
export const MFA_POLICY = Symbol('MFA_POLICY');
/** Injection token for the key service sealing bank details (ADR-0018); null when not configured. */
export const KMS = Symbol('KMS');
/** Injection token for the outbox re-queue of the Sync issues retry (T-0071); null without a queue. */
export const SYNC_REQUEUE = Symbol('SYNC_REQUEUE');
/** Transactional posting outbox; null makes manual posting unavailable. */
export const POSTING_OUTBOX = Symbol('POSTING_OUTBOX');
/** Stripe webhook signing configuration (ADR-0049); null makes POST /webhooks/stripe answer 503. */
export const STRIPE_WEBHOOK = Symbol('STRIPE_WEBHOOK');
/** Document event outbox (write-back snapshots); null makes routes that publish one answer 503. */
export const DOCUMENT_OUTBOX = Symbol('DOCUMENT_OUTBOX');
/** Stripe refunds (ADR-0083): the Stripe client; null makes `method: stripe` unavailable. */
export const STRIPE_REFUNDS = Symbol('STRIPE_REFUNDS');
/** Mailgun inbound webhook (ADR-0099); null makes POST /webhooks/mailgun/messages.mime answer 503. */
export const MAILGUN_INBOUND = Symbol('MAILGUN_INBOUND');
/** SendGrid Inbound Parse (ADR-0126); null makes POST /webhooks/sendgrid/inbound answer 503. */
export const SENDGRID_INBOUND = Symbol('SENDGRID_INBOUND');
/** Postmark inbound (ADR-0139); null makes POST /webhooks/postmark/inbound answer 503. */
export const POSTMARK_INBOUND = Symbol('POSTMARK_INBOUND');
/** SES via S3 + SNS (ADR-0139); null makes POST /webhooks/ses/inbound answer 503. */
export const SES_INBOUND = Symbol('SES_INBOUND');
/** Bills mailbox OAuth (ADR-0105): install client configuration; null makes the connect routes answer 503. */
export const MAILBOX_OAUTH = Symbol('MAILBOX_OAUTH');
/** Bills mailbox connection options (ADR-0111 rule 2): install switch and test hooks; may be null. */
export const BILLS_MAILBOX = Symbol('BILLS_MAILBOX');
/** Salesforce token endpoint client (T-0518, ADR-0151); tests inject the local fake endpoint. */
export const SALESFORCE_TOKEN_HTTP = Symbol('SALESFORCE_TOKEN_HTTP');
