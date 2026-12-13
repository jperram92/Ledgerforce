/**
 * Bills inbox SaaS transport: Postmark inbound webhook (T-0224, ADR-0139 rules 1, 3, 7; RQ-0242
 * F1–F3; DL-1490).
 *
 * Postmark POSTs `application/json` (the SDK's `InboundWebhook`): the raw message in `RawEmail`
 * (only with "Include raw email content in JSON payload" on), the envelope recipient in
 * `OriginalRecipient`, its id in `MessageID`. Postmark signs nothing: the only credential is HTTP
 * Basic from the webhook URL (RQ-0242 F2), so this transport is weaker than Mailgun/SendGrid
 * (ADR-0139 rule 7). Credentials (and the optional source allow-list) are checked before the JSON
 * is parsed; routing is by `OriginalRecipient` only (header recipients are sender-controlled);
 * the replay key is SHA-256(MessageID). Postmark stops retrying only on 403, so terminal refusals
 * answer 403 on this route (`postmarkStatus`). Errors carry fixed reason codes, never credentials
 * or content.
 */
import { BlockList, isIP } from 'node:net';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Database } from '@ledgerforce/db';
import type { Kysely } from 'kysely';
import { deliverOnce, routeRecipients } from './inbound-delivery.ts';
import { InboundWebhookError, type InboundOutcome } from './inbound-webhook.ts';

/** Shortest accepted password (≈ 190 bits from the alphabet below; RQ-0242 F2). */
export const POSTMARK_MIN_PASSWORD = 32;
const USER = /^[A-Za-z0-9._-]{1,64}$/;
const PASSWORD = new RegExp(`^[A-Za-z0-9._~-]{${POSTMARK_MIN_PASSWORD},256}$`);
const MESSAGE_ID = /^[A-Za-z0-9-]{1,128}$/;
/** Longest Authorization value read (a valid one is far shorter). */
const MAX_AUTHORIZATION = 1024;

const digest = (s: string | Buffer): Buffer => createHash('sha256').update(s).digest();

/**
 * Parses `LF_POSTMARK_INBOUND_CREDENTIALS`: one or more `user:password` pairs, comma-separated
 * during a roll. Throws an Error naming the rule, never a value.
 */
export function postmarkCredentials(text: string): string[] {
  const pairs = text.split(',').map((p) => p.trim());
  for (const p of pairs) {
    const i = p.indexOf(':');
    const user = i < 0 ? '' : p.slice(0, i);
    const pass = i < 0 ? '' : p.slice(i + 1);
    if (!USER.test(user) || !PASSWORD.test(pass)) {
      throw new Error(
        `Postmark inbound credentials: each must be user:password, user of letters, digits, . _ - and a password of at least ${POSTMARK_MIN_PASSWORD} characters from letters, digits, . _ ~ -`,
      );
    }
  }
  return pairs;
}

/**
 * Throws unless `header` is `Basic <base64 of one configured pair>`. Compared as SHA-256 digests
 * with timingSafeEqual (no length oracle); every pair is tried.
 */
export function checkPostmarkAuthorization(
  header: string | undefined,
  credentials: readonly string[],
): void {
  if (credentials.length === 0) throw new InboundWebhookError('not_configured');
  const m = header === undefined ? null : /^Basic[ ]+(\S*)$/i.exec(header.trim());
  if (!m) throw new InboundWebhookError('missing_credentials');
  const token = m[1] ?? '';
  const given =
    token.length > 0 && token.length <= MAX_AUTHORIZATION && /^[A-Za-z0-9+/]+={0,2}$/.test(token)
      ? digest(Buffer.from(token, 'base64'))
      : digest('');
  let matched = false;
  for (const c of credentials) {
    if (timingSafeEqual(given, digest(c))) matched = true;
  }
  if (!matched) throw new InboundWebhookError('bad_credentials');
}

/**
 * Parses `LF_POSTMARK_INBOUND_ALLOWED_IPS` (comma-separated IPv4/IPv6 addresses or CIDRs) into a
 * predicate over a client address. IPv4-mapped IPv6 addresses match their IPv4 entry.
 */
export function postmarkAllowList(text: string): (address: string) => boolean {
  const list = new BlockList();
  for (const raw of text.split(',').map((s) => s.trim())) {
    const [addr = '', bits, extra] = raw.split('/');
    const family = isIP(addr);
    const max = family === 4 ? 32 : 128;
    const prefix =
      bits === undefined ? max : /^\d{1,3}$/.test(bits) ? Number.parseInt(bits, 10) : -1;
    if (family === 0 || extra !== undefined || prefix < 0 || prefix > max) {
      throw new Error(
        'Postmark inbound allowed sources: each entry must be an IPv4 or IPv6 address or CIDR',
      );
    }
    list.addSubnet(addr, prefix, family === 4 ? 'ipv4' : 'ipv6');
  }
  return (address: string): boolean => {
    const a =
      address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
    const family = isIP(a);
    if (family === 0) return false;
    return list.check(a, family === 4 ? 'ipv4' : 'ipv6');
  };
}

export const postmarkReplayKey = (messageId: string): Buffer => digest(messageId);

/** The fields used from a Postmark inbound JSON body (RQ-0242 F1). */
export function postmarkPayload(body: Buffer): {
  messageId: string;
  originalRecipient: string;
  raw: Buffer;
} {
  let v: unknown;
  try {
    v = JSON.parse(body.toString('utf8'));
  } catch {
    throw new InboundWebhookError('malformed_payload');
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new InboundWebhookError('malformed_payload');
  }
  const o = v as Record<string, unknown>;
  const raw = o['RawEmail'];
  if (typeof raw !== 'string' || raw === '') throw new InboundWebhookError('misconfigured_route');
  const messageId = o['MessageID'];
  const originalRecipient = o['OriginalRecipient'];
  if (
    typeof messageId !== 'string' ||
    !MESSAGE_ID.test(messageId) ||
    typeof originalRecipient !== 'string'
  ) {
    throw new InboundWebhookError('malformed_payload');
  }
  return { messageId, originalRecipient, raw: Buffer.from(raw, 'utf8') };
}

/** The HTTP status on the Postmark route: terminal refusals answer 403 (RQ-0242 F3). */
export const postmarkStatus = (e: InboundWebhookError): number =>
  e.status === 406 ? 403 : e.status;

export interface PostmarkInboundOptions {
  readonly credentials: readonly string[];
  readonly inboundDomain: string;
  /** Source allow-list; absent = any source. */
  readonly allowSource?: ((address: string) => boolean) | undefined;
}

/**
 * Handle one Postmark inbound POST whose body (≤ INBOUND_BODY_LIMIT) has been read. Order: source
 * → credentials → JSON → route shape → routing → per company: receipt (repeat = duplicate) → ingest.
 */
export async function receivePostmarkInbound(
  db: Kysely<Database>,
  req: { body: Buffer; authorization?: string | undefined; clientAddress: string },
  opts: PostmarkInboundOptions,
): Promise<InboundOutcome> {
  if (opts.credentials.length === 0 || opts.inboundDomain === '') {
    throw new InboundWebhookError('not_configured');
  }
  if (opts.allowSource && !opts.allowSource(req.clientAddress)) {
    throw new InboundWebhookError('forbidden_source');
  }
  checkPostmarkAuthorization(req.authorization, opts.credentials);
  const p = postmarkPayload(req.body);
  const targets = await routeRecipients(db, [p.originalRecipient], opts.inboundDomain);
  return deliverOnce(db, targets, 'postmark', postmarkReplayKey(p.messageId), p.raw);
}
