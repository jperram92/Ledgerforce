/**
 * Bills inbox SaaS transport: AWS SES receiving with the S3 action and an SNS notification
 * (T-0224, ADR-0139 rules 1, 4, 7; RQ-0242 F4–F7; DL-1491).
 *
 * SNS POSTs a JSON message (as `text/plain`) signed with RSA — SignatureVersion 1 SHA1, 2 SHA256 —
 * over `key\nvalue\n` of the signable keys in byte order (AWS's validator, RQ-0242 S5), with a
 * certificate published at `SigningCertURL`. Stricter than AWS's validator: the TopicArn must be a
 * configured topic **before** anything is fetched, and the certificate URL must be exactly
 * `https://sns.<that topic's region>.amazonaws.com/SimpleNotificationService-<hex>.pem`. The
 * Timestamp may be up to 3,900 s old — SNS retries a signed message unchanged for at most 3,600 s
 * (S9) — and the permanent receipt is the replay guard. A SubscriptionConfirmation is confirmed by
 * GETting its SubscribeURL, which must be ConfirmSubscription of the same topic and region. A
 * `Received` notification names the S3 object SES stored (S7): it must be the configured bucket
 * and prefix and the message's topic; the object is fetched (signed, bounded) before any tenant
 * transaction; routing by `receipt.recipients`; replay key SHA-256(bucket/key). SES's verdicts are
 * never evidence of origin (ADR-0099 addendum rule 3). Fixed reason codes; nothing in logs.
 */
import { createHash, verify, X509Certificate } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import type { Database } from '@ledgerforce/db';
import type { Kysely } from 'kysely';
import { readBounded, type S3ObjectFetcher } from './aws-sigv4.ts';
import { deliveredBefore, deliverOnce, routeRecipients } from './inbound-delivery.ts';
import { InboundWebhookError, type InboundOutcome } from './inbound-webhook.ts';

/** SNS's longest HTTP/S retry policy (3,600 s) plus 300 s clock skew (RQ-0242 F6). */
export const SES_MAX_AGE_SECONDS = 3_900;
export const SES_MAX_AHEAD_SECONDS = 300;
/** Largest SNS request body read: SNS messages are at most 256 KiB, JSON-escaped in the envelope. */
export const SES_BODY_LIMIT = 1024 * 1024;
export const SNS_MESSAGE_TYPE_HEADER = 'x-amz-sns-message-type';
/** Most `receipt.recipients` read (SES accepts at most 50 per message). */
export const MAX_SES_RECIPIENTS = 50;

const TYPES = ['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation'] as const;
type SnsType = (typeof TYPES)[number];

export interface SnsMessage {
  readonly Type: SnsType;
  readonly MessageId: string;
  readonly TopicArn: string;
  readonly Message: string;
  readonly Timestamp: string;
  readonly SignatureVersion?: string;
  readonly Signature?: string;
  readonly SigningCertURL?: string;
  readonly Subject?: string;
  readonly SubscribeURL?: string;
  readonly Token?: string;
}

const SIGNABLE: Record<SnsType, readonly (keyof SnsMessage)[]> = {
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
const REQUIRED: Record<SnsType, readonly (keyof SnsMessage)[]> = {
  Notification: ['Message', 'MessageId', 'Timestamp', 'TopicArn'],
  SubscriptionConfirmation: [
    'Message',
    'MessageId',
    'SubscribeURL',
    'Timestamp',
    'Token',
    'TopicArn',
  ],
  UnsubscribeConfirmation: [
    'Message',
    'MessageId',
    'SubscribeURL',
    'Timestamp',
    'Token',
    'TopicArn',
  ],
};

/** Parses an SNS HTTP body; every field must be a string and the type known (and match the header). */
export function parseSnsMessage(body: Buffer, typeHeader?: string): SnsMessage {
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
  if (!Object.values(o).every((x) => typeof x === 'string')) {
    throw new InboundWebhookError('malformed_payload');
  }
  const type = o['Type'];
  if (!TYPES.includes(type as SnsType)) throw new InboundWebhookError('malformed_payload');
  if (typeHeader !== undefined && typeHeader !== type) {
    throw new InboundWebhookError('malformed_payload');
  }
  for (const k of REQUIRED[type as SnsType]) {
    if (typeof o[k] !== 'string') throw new InboundWebhookError('malformed_payload');
  }
  return o as unknown as SnsMessage;
}

/** The SNS string to sign (RQ-0242 F4). */
export function snsStringToSign(m: SnsMessage): string {
  let s = '';
  for (const k of SIGNABLE[m.Type]) {
    const v = m[k];
    if (v !== undefined) s += `${k}\n${v}\n`;
  }
  return s;
}

const TOPIC_ARN = /^arn:aws:sns:([a-z]{2}(?:-[a-z]+)+-\d):\d{12}:[A-Za-z0-9_-]{1,256}$/;

/** The region of a topic ARN, or null when it is not one. */
export const snsTopicRegion = (arn: string): string | null => TOPIC_ARN.exec(arn)?.[1] ?? null;

/** The pinned certificate URL for `m` (its topic must be configured); otherwise bad_signature. */
function certificateUrl(m: SnsMessage, topicArns: readonly string[]): string {
  if (!topicArns.includes(m.TopicArn)) throw new InboundWebhookError('bad_signature');
  const region = snsTopicRegion(m.TopicArn);
  const raw = m.SigningCertURL ?? '';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new InboundWebhookError('bad_signature');
  }
  if (
    region === null ||
    u.protocol !== 'https:' ||
    u.username !== '' ||
    u.password !== '' ||
    u.port !== '' ||
    u.search !== '' ||
    u.hash !== '' ||
    u.hostname !== `sns.${region}.amazonaws.com` ||
    !/^\/SimpleNotificationService-[0-9a-f]{16,64}\.pem$/.test(u.pathname) ||
    raw !== u.href
  ) {
    throw new InboundWebhookError('bad_signature');
  }
  return u.href;
}

/**
 * Gets the certificate at a pinned URL. `client` is the request's client address (the rate
 * limiter's key): new URLs are budgeted per client (T-0417).
 */
export type SnsCertificateSource = (
  url: string,
  context?: { readonly client?: string | undefined },
) => Promise<X509Certificate>;

export interface VerifySnsOptions {
  readonly topicArns: readonly string[];
  readonly certificate: SnsCertificateSource;
  readonly nowSeconds?: number;
  /**
   * Lowest SignatureVersion accepted (T-0416 L-3; `LF_SES_INBOUND_MIN_SIGNATURE_VERSION`). 2
   * refuses SHA-1 messages before any certificate is fetched; default 1 (SNS's default).
   */
  readonly minSignatureVersion?: 1 | 2 | undefined;
  /** The client address of the request, for the certificate source's per-client budget. */
  readonly client?: string | undefined;
}

/**
 * Throws unless `m` is signed by SNS for a configured topic and fresh. A forgery is
 * `bad_signature` whatever its age (the window is checked only for a valid signature).
 */
export async function verifySnsMessage(m: SnsMessage, o: VerifySnsOptions): Promise<void> {
  const url = certificateUrl(m, o.topicArns);
  const version = m.SignatureVersion;
  if (version !== '1' && version !== '2') throw new InboundWebhookError('bad_signature');
  if (version === '1' && o.minSignatureVersion === 2) {
    throw new InboundWebhookError('bad_signature');
  }
  const sig = m.Signature ?? '';
  if (!/^[A-Za-z0-9+/]{16,2048}={0,2}$/.test(sig)) throw new InboundWebhookError('bad_signature');
  for (const k of SIGNABLE[m.Type]) {
    const v = m[k];
    if (k !== 'Message' && k !== 'Subject' && v !== undefined && /[\r\n]/.test(v)) {
      throw new InboundWebhookError('bad_signature');
    }
  }
  const now = o.nowSeconds ?? Math.floor(Date.now() / 1000);
  const cert = await o.certificate(url, { client: o.client });
  const from = Date.parse(cert.validFrom) / 1000;
  const to = Date.parse(cert.validTo) / 1000;
  if (!(now >= from && now <= to) || cert.publicKey.asymmetricKeyType !== 'rsa') {
    throw new InboundWebhookError('bad_signature');
  }
  let ok: boolean;
  try {
    ok = verify(
      version === '1' ? 'RSA-SHA1' : 'RSA-SHA256',
      Buffer.from(snsStringToSign(m), 'utf8'),
      cert.publicKey,
      Buffer.from(sig, 'base64'),
    );
  } catch {
    ok = false;
  }
  if (!ok) throw new InboundWebhookError('bad_signature');
  const at = Date.parse(m.Timestamp);
  if (!Number.isFinite(at)) throw new InboundWebhookError('stale_timestamp');
  const age = now - Math.floor(at / 1000);
  if (age > SES_MAX_AGE_SECONDS || age < -SES_MAX_AHEAD_SECONDS) {
    throw new InboundWebhookError('stale_timestamp');
  }
}

/** The SubscribeURL to confirm: ConfirmSubscription of the same topic and region, else bad_signature. */
export function snsSubscribeUrl(m: SnsMessage): string {
  const region = snsTopicRegion(m.TopicArn);
  let u: URL;
  try {
    u = new URL(m.SubscribeURL ?? '');
  } catch {
    throw new InboundWebhookError('bad_signature');
  }
  if (
    region === null ||
    u.protocol !== 'https:' ||
    u.username !== '' ||
    u.password !== '' ||
    u.port !== '' ||
    u.hash !== '' ||
    u.hostname !== `sns.${region}.amazonaws.com` ||
    u.pathname !== '/' ||
    u.searchParams.get('Action') !== 'ConfirmSubscription' ||
    u.searchParams.get('TopicArn') !== m.TopicArn ||
    !u.searchParams.get('Token')
  ) {
    throw new InboundWebhookError('bad_signature');
  }
  return u.href;
}

export interface SnsCertificateFetcherOptions {
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  /** URLs cached (oldest dropped first). */
  readonly maxEntries?: number;
  /**
   * How long a definitely failed URL (403/404, or a body that is not a certificate) answers its
   * failure without a new request (T-0416 L-4, T-0417 N-2).
   */
  readonly failureTtlMs?: number;
  /** The same for a transient failure (network, timeout, other status): at most 5 s (N-2). */
  readonly transientFailureTtlMs?: number;
  /**
   * Global backstop: distinct uncached URLs requested per rolling minute across all clients;
   * beyond: upstream_unavailable (T-0417 N-1).
   */
  readonly maxNewFetchesPerMinute?: number;
  /**
   * Distinct uncached URLs requested per rolling minute for one client (T-0417 N-1): one IPv4
   * address, or one IPv6 /64 (T-0418 N-3, `certificateBudgetKey`).
   */
  readonly maxNewFetchesPerClientPerMinute?: number;
  /**
   * Part of `maxNewFetchesPerMinute` that only a URL asked for by at least 2 distinct clients
   * within the minute may use (T-0418 N-3); default a third (10 of 30). SNS's real URL arrives from several
   * addresses on its retries; forged names do not repeat.
   */
  readonly sharedReservePerMinute?: number;
  /** Clock in ms (tests). */
  readonly now?: () => number;
}

const MAX_CERTIFICATE_BYTES = 64 * 1024;

/** Failed certificate URLs remembered at most (oldest dropped first). */
const MAX_FAILED_URLS = 64;
/** Client addresses whose new-URL budget is tracked at most (oldest dropped first). */
const MAX_TRACKED_CLIENTS = 1024;
/** Uncached URLs whose askers are remembered at most (least recently asked dropped first). */
const MAX_TRACKED_URLS = 512;
/** Most recent distinct askers remembered per uncached URL (T-0422 N-5); "shared" needs 2. */
const MAX_ASKERS_PER_URL = 4;
const MINUTE_MS = 60_000;

/** A failure of one certificate fetch; `definite` when retrying the same URL cannot help. */
class CertificateFetchFailure extends Error {
  readonly reason: 'upstream_unavailable' | 'bad_signature';
  readonly definite: boolean;
  constructor(reason: 'upstream_unavailable' | 'bad_signature', definite: boolean) {
    super(reason);
    this.reason = reason;
    this.definite = definite;
  }
}

/** Drops timestamps older than a minute from the front of `times`. */
const prune = (times: number[], t: number): void => {
  while (times.length > 0 && (times[0] ?? 0) <= t - MINUTE_MS) times.shift();
};

/**
 * The certificate budget's client key (T-0418, T-0417 re-review N-3): an IPv4 address as is
 * (`::ffff:`-mapped IPv4 folded to it), an IPv6 address as its /64 — one subscriber holds at
 * least a /64 (RFC 4291, RFC 6177; RQ-0242 F14), so its 2^64 addresses share one budget. Brackets
 * and a zone id are ignored. Anything that is not an address is used as given.
 */
export function certificateBudgetKey(client: string): string {
  let a = client.trim().toLowerCase();
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  if (isIPv4(a)) return a;
  if (!isIPv6(a)) return client;
  if (a.startsWith('::ffff:') && isIPv4(a.slice(7))) return a.slice(7);
  // A trailing dotted IPv4 (e.g. 64:ff9b::198.51.100.7) only touches the low 32 bits.
  const lastColon = a.lastIndexOf(':');
  if (a.includes('.', lastColon)) a = `${a.slice(0, lastColon + 1)}0:0`;
  const halves = a.split('::');
  const head = (halves[0] ?? '') === '' ? [] : (halves[0] ?? '').split(':');
  const tail = halves.length < 2 || (halves[1] ?? '') === '' ? [] : (halves[1] ?? '').split(':');
  const groups =
    halves.length < 2
      ? head
      : [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  const prefix = groups.slice(0, 4).map((g) => Number.parseInt(g, 16).toString(16));
  return `${prefix.join(':')}::/64`;
}

/** An entry of a bounded tracking map: refreshed (moved to the end) whenever it is touched. */
interface Tracked<T> {
  touched: number;
  readonly value: T;
}

/**
 * Gets `key` from a least-recently-touched map capped at `max`, creating it with `make` (T-0422
 * N-5). Entries untouched for a minute are dropped from the front and, when still full, the
 * oldest one: each entry is dropped at most once per insertion, so the cost per call is O(1)
 * amortised — never a scan of the whole map.
 */
function touch<T>(
  map: Map<string, Tracked<T>>,
  key: string,
  t: number,
  max: number,
  make: () => T,
): T {
  const hit = map.get(key);
  if (hit) {
    map.delete(key);
    hit.touched = t;
    map.set(key, hit);
    return hit.value;
  }
  for (const [k, v] of map) {
    if (v.touched > t - MINUTE_MS) break;
    map.delete(k);
  }
  if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  const value = make();
  map.set(key, { touched: t, value });
  return value;
}

export interface CertificateBudgetOptions {
  /** Global backstop of new URLs per rolling minute (default 30). */
  readonly maxNewFetchesPerMinute?: number | undefined;
  /** Per client (IPv4 address or IPv6 /64) per rolling minute (default 2). */
  readonly maxNewFetchesPerClientPerMinute?: number | undefined;
  /** Part of the backstop only for URLs asked for by 2+ distinct clients (default a third). */
  readonly sharedReservePerMinute?: number | undefined;
}

export interface CertificateBudget {
  /** Takes one new-URL request from the client's and the global budget, or throws 502. */
  spend(url: string, address: string | undefined, t: number): void;
  /** Distinct askers remembered for `url` (tests; at most 4). */
  askersOf(url: string): number;
  /** URLs whose askers are remembered (tests; at most 512). */
  trackedUrls(): number;
  /** Clients whose budget is tracked (tests; at most 1,024). */
  trackedClients(): number;
}

/**
 * The new-certificate-URL budget of `snsCertificateFetcher` (T-0417 N-1, T-0418 N-3, T-0422 N-5).
 * State is bounded in size and in cost per call: at most 1,024 clients, each with at most
 * `maxNewFetchesPerClientPerMinute` timestamps; at most 512 URLs, each with its 4 most recent
 * distinct askers; both maps least-recently-touched, pruned from the front, never scanned whole.
 */
export function certificateBudget(o: CertificateBudgetOptions = {}): CertificateBudget {
  const maxNew = o.maxNewFetchesPerMinute ?? 30;
  const maxNewPerClient = o.maxNewFetchesPerClientPerMinute ?? 2;
  const reserve = Math.min(Math.max(o.sharedReservePerMinute ?? Math.floor(maxNew / 3), 0), maxNew);
  const recent: number[] = [];
  const perClient = new Map<string, Tracked<number[]>>();
  /** Per uncached URL: its most recent distinct askers and when they asked, oldest first. */
  const askers = new Map<string, Tracked<{ client: string; at: number }[]>>();
  /** Records that `client` asked for `url`; true when 2+ distinct clients did within the minute. */
  const askAndShared = (url: string, client: string, t: number): boolean => {
    const who = touch(askers, url, t, MAX_TRACKED_URLS, () => []);
    const kept = who.filter((a) => a.client !== client && a.at > t - MINUTE_MS);
    kept.push({ client, at: t });
    while (kept.length > MAX_ASKERS_PER_URL) kept.shift();
    who.splice(0, who.length, ...kept);
    return who.length >= 2;
  };
  return {
    spend(url, address, t) {
      prune(recent, t);
      let shared = false;
      if (address !== undefined) {
        const client = certificateBudgetKey(address);
        const mine = touch(perClient, client, t, MAX_TRACKED_CLIENTS, () => []);
        prune(mine, t);
        if (mine.length >= maxNewPerClient) throw new InboundWebhookError('upstream_unavailable');
        mine.push(t);
        shared = askAndShared(url, client, t);
      }
      const limit = shared ? maxNew : maxNew - reserve;
      if (recent.length >= limit) throw new InboundWebhookError('upstream_unavailable');
      recent.push(t);
    },
    askersOf: (url) => askers.get(url)?.value.length ?? 0,
    trackedUrls: () => askers.size,
    trackedClients: () => perClient.size,
  };
}

/**
 * Fetches and caches SNS signing certificates (≤ 64 KiB, 10 s, AWS's validator limits, S5). Only
 * ever called with a URL `certificateUrl` pinned. Network failure / non-200 / oversize:
 * `upstream_unavailable` (SNS retries); not a certificate: `bad_signature`.
 *
 * T-0416 L-4 as corrected by T-0417 (security re-review N-1, N-2):
 * - Uncached URLs are budgeted **per client** (an IPv4 address or an IPv6 /64, T-0418): at most
 *   `maxNewFetchesPerClientPerMinute` (2) attempts per rolling minute, under a global backstop of
 *   `maxNewFetchesPerMinute` (30). One client flooding forged certificate names spends only its
 *   own budget, so SNS — which posts from its own addresses and needs one new URL per process
 *   start or certificate rotation — still gets its certificate fetched. A cached certificate is
 *   always served, whatever the budgets say.
 * - `sharedReservePerMinute` (10) of the backstop is kept for URLs that at least 2 distinct
 *   clients asked for within the minute (T-0418 N-3): many /64s flooding made-up names fill only
 *   the other 20, and SNS's retry from another of its addresses gets the real URL fetched. An
 *   attempt that passes the client's own check is charged to it even when the backstop refuses,
 *   so each client records at most 2 asks a minute. The budget's state is bounded in size and in
 *   cost per request (`certificateBudget`, T-0422 N-5).
 * - A definite failure (HTTP 403/404, or a body that is not a certificate) answers again for
 *   `failureTtlMs` (60 s) without a request; a transient one (network error, timeout, any other
 *   status) for `transientFailureTtlMs` (5 s), shorter than SNS's 20 s retry spacing, so a blip
 *   never costs a delivery its retries.
 * Over a budget: 502 `upstream_unavailable` without a request (SNS retries).
 */
export function snsCertificateFetcher(o: SnsCertificateFetcherOptions = {}): SnsCertificateSource {
  const fetchFn = o.fetchFn ?? fetch;
  const timeoutMs = o.timeoutMs ?? 10_000;
  const maxEntries = o.maxEntries ?? 16;
  const failureTtlMs = o.failureTtlMs ?? 60_000;
  const transientTtlMs = Math.min(o.transientFailureTtlMs ?? 5_000, 5_000);
  const budget = certificateBudget(o);
  const now = o.now ?? Date.now;
  const cache = new Map<string, X509Certificate>();
  const failed = new Map<
    string,
    { until: number; reason: 'upstream_unavailable' | 'bad_signature' }
  >();
  const remember = (url: string, f: CertificateFetchFailure): never => {
    if (failed.size >= MAX_FAILED_URLS) {
      const oldest = failed.keys().next().value;
      if (oldest !== undefined) failed.delete(oldest);
    }
    failed.set(url, {
      until: now() + (f.definite ? failureTtlMs : transientTtlMs),
      reason: f.reason,
    });
    throw new InboundWebhookError(f.reason);
  };
  return async (url, context) => {
    const hit = cache.get(url);
    if (hit) return hit;
    const miss = failed.get(url);
    if (miss && now() < miss.until) throw new InboundWebhookError(miss.reason);
    if (miss) failed.delete(url);
    budget.spend(url, context?.client, now());
    try {
      return await fetchCertificate(url);
    } catch (e) {
      if (e instanceof CertificateFetchFailure) return remember(url, e);
      throw e;
    }
  };

  async function fetchCertificate(url: string): Promise<X509Certificate> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let pem: string;
    try {
      let res: Response;
      try {
        res = await fetchFn(url, { redirect: 'error', signal: controller.signal });
      } catch {
        throw new CertificateFetchFailure('upstream_unavailable', false);
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        // 403/404: no such certificate (S3-style answers for a made-up name); anything else may pass.
        throw new CertificateFetchFailure(
          'upstream_unavailable',
          res.status === 403 || res.status === 404,
        );
      }
      try {
        pem = (await readBounded(res, MAX_CERTIFICATE_BYTES)).toString('utf8');
      } catch (e) {
        // Larger than any certificate is definite; a read that broke off is not.
        const oversize = e instanceof InboundWebhookError && e.reason === 'message_refused';
        throw new CertificateFetchFailure('upstream_unavailable', oversize);
      }
    } finally {
      clearTimeout(timer);
    }
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(pem);
    } catch {
      throw new CertificateFetchFailure('bad_signature', true);
    }
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(url, cert);
    return cert;
  }
}

/** S3 object keys accepted: S3's safe characters, no `.`/`..` segment, at most 1,024 bytes. */
const SAFE_KEY = /^[A-Za-z0-9!_.*'()/+=-]{1,1024}$/;

export type SesReceipt =
  | { readonly kind: 'ignored' }
  | {
      readonly kind: 'received';
      readonly bucket: string;
      readonly key: string;
      readonly recipients: readonly string[];
    };

/** Reads the SES notification in an SNS `Message` (RQ-0242 F5). */
export function sesReceipt(
  message: string,
  o: { topicArn: string; bucket: string; prefix: string },
): SesReceipt {
  let v: unknown;
  try {
    v = JSON.parse(message);
  } catch {
    throw new InboundWebhookError('malformed_payload');
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new InboundWebhookError('malformed_payload');
  }
  const n = v as { notificationType?: unknown; receipt?: unknown };
  if (n.notificationType === 'AMAZON_SES_SETUP_NOTIFICATION') return { kind: 'ignored' };
  if (n.notificationType !== 'Received' || n.receipt === null || typeof n.receipt !== 'object') {
    throw new InboundWebhookError('misconfigured_route');
  }
  const receipt = n.receipt as { action?: unknown; recipients?: unknown };
  const a = (receipt.action ?? {}) as Record<string, unknown>;
  const key = a['objectKey'];
  if (
    a['type'] !== 'S3' ||
    a['topicArn'] !== o.topicArn ||
    a['bucketName'] !== o.bucket ||
    typeof key !== 'string' ||
    !key.startsWith(o.prefix) ||
    key.length === o.prefix.length ||
    // T-0416 L-5: a prefix matches on a `/` boundary (`inbound` never covers `inbound-other/`).
    (o.prefix !== '' &&
      !o.prefix.endsWith('/') &&
      (key[o.prefix.length] !== '/' || key.length === o.prefix.length + 1)) ||
    !SAFE_KEY.test(key) ||
    key.split('/').some((s) => s === '.' || s === '..')
  ) {
    throw new InboundWebhookError('misconfigured_route');
  }
  const r = receipt.recipients;
  if (
    !Array.isArray(r) ||
    r.length === 0 ||
    r.length > MAX_SES_RECIPIENTS ||
    !r.every((x): x is string => typeof x === 'string')
  ) {
    throw new InboundWebhookError('malformed_payload');
  }
  return { kind: 'received', bucket: o.bucket, key, recipients: r };
}

export const sesReplayKey = (bucket: string, key: string): Buffer =>
  createHash('sha256').update(`${bucket}/${key}`).digest();

export interface SesInboundOptions {
  readonly topicArns: readonly string[];
  readonly bucket: string;
  readonly prefix: string;
  readonly inboundDomain: string;
  readonly certificate: SnsCertificateSource;
  readonly fetchObject: S3ObjectFetcher;
  /** GETs a pinned SubscribeURL; throws on failure. */
  readonly confirmSubscription: (url: string) => Promise<void>;
  readonly nowSeconds?: number;
  /** Lowest SignatureVersion accepted (T-0416 L-3); default 1. */
  readonly minSignatureVersion?: 1 | 2 | undefined;
}

export type SesOutcome = InboundOutcome | { outcome: 'subscription_confirmed' | 'ignored' };

/**
 * Handle one SNS POST whose body (≤ SES_BODY_LIMIT) has been read. Order: parse → topic and
 * certificate URL → signature version → signature → window → by type; Notification: SES shape →
 * routing → already delivered to every company? (duplicate, no S3 request, T-0416 L-1) → S3 fetch
 * (its bytes reserved through `req.reserve`, T-0416 L-2) → per company: receipt (repeat =
 * duplicate) → ingest.
 */
export async function receiveSesInbound(
  db: Kysely<Database>,
  req: {
    body: Buffer;
    messageType?: string | undefined;
    reserve?: ((bytes: number) => boolean) | undefined;
    /** The client address (the rate limiter's key): the certificate budget is per client. */
    clientAddress?: string | undefined;
  },
  opts: SesInboundOptions,
): Promise<SesOutcome> {
  if (opts.topicArns.length === 0 || opts.bucket === '' || opts.inboundDomain === '') {
    throw new InboundWebhookError('not_configured');
  }
  const m = parseSnsMessage(req.body, req.messageType);
  const verifyOpts: VerifySnsOptions = {
    topicArns: opts.topicArns,
    certificate: opts.certificate,
    minSignatureVersion: opts.minSignatureVersion,
    client: req.clientAddress,
    ...(opts.nowSeconds === undefined ? {} : { nowSeconds: opts.nowSeconds }),
  };
  await verifySnsMessage(m, verifyOpts);
  if (m.Type === 'UnsubscribeConfirmation') return { outcome: 'ignored' };
  if (m.Type === 'SubscriptionConfirmation') {
    const url = snsSubscribeUrl(m);
    try {
      await opts.confirmSubscription(url);
    } catch {
      throw new InboundWebhookError('upstream_unavailable');
    }
    return { outcome: 'subscription_confirmed' };
  }
  const r = sesReceipt(m.Message, {
    topicArn: m.TopicArn,
    bucket: opts.bucket,
    prefix: opts.prefix,
  });
  if (r.kind === 'ignored') return { outcome: 'ignored' };
  const targets = await routeRecipients(db, r.recipients, opts.inboundDomain);
  const replayKey = sesReplayKey(r.bucket, r.key);
  // A retry or replay of a delivered notification costs no S3 request (T-0416 L-1); the receipt
  // inserted before parsing stays the authoritative once-only guard.
  if (await deliveredBefore(db, targets, 'ses', replayKey)) return { outcome: 'duplicate' };
  // Fetched before any tenant transaction opens: no transaction waits on the network.
  const raw = await opts.fetchObject(r.bucket, r.key, { reserve: req.reserve });
  return deliverOnce(db, targets, 'ses', replayKey, raw);
}

/** GETs a pinned SubscribeURL (10 s); a non-2xx answer throws. */
export function snsSubscriptionConfirmer(
  fetchFn: typeof fetch = fetch,
  timeoutMs = 10_000,
): (url: string) => Promise<void> {
  return async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, { redirect: 'error', signal: controller.signal });
      await res.body?.cancel().catch(() => undefined);
      if (res.status < 200 || res.status > 299) throw new Error('confirmation refused');
    } finally {
      clearTimeout(timer);
    }
  };
}
