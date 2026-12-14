/**
 * AWS Signature Version 4 for one request type: S3 GetObject of the message SES stored (T-0224,
 * ADR-0139 rule 4, RQ-0242 Q7, DL-1492). `node:crypto` and the built-in `fetch` only — no AWS SDK.
 * Verified against AWS's published S3 GET Object example (aws-sigv4.test.ts).
 *
 * The IAM principal behind the credentials should hold exactly `s3:GetObject` on
 * `arn:aws:s3:::<bucket>/<prefix>*` (RQ-0242 F7). The fetcher bounds time and size and maps every
 * failure to a fixed reason, so nothing about the bucket, key or answer reaches a log or a client.
 */
import { createHash, createHmac } from 'node:crypto';
import { INBOUND_BODY_LIMIT, InboundWebhookError } from './inbound-webhook.ts';

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');
const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const hmac = (key: Buffer | string, s: string): Buffer =>
  createHmac('sha256', key).update(s, 'utf8').digest();

/** RFC 3986 encoding as SigV4 requires: unreserved characters kept, everything else %XX. */
const uriEncode = (s: string): string =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** The canonical (and request) path of an S3 object key: each segment encoded, slashes kept. */
export const s3KeyPath = (key: string): string => `/${key.split('/').map(uriEncode).join('/')}`;

export interface SigV4Request {
  readonly method: string;
  readonly host: string;
  /** Already-encoded canonical path. */
  readonly path: string;
  /** Extra headers to sign (lower-case names); host, x-amz-date and x-amz-content-sha256 are added. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly region: string;
  readonly service: string;
  readonly credentials: AwsCredentials;
  /** `YYYYMMDDTHHMMSSZ`. */
  readonly amzDate: string;
  readonly payloadHash: string;
}

/** The SigV4 `Authorization` header for a request without a query string. */
export function sigv4Authorization(r: SigV4Request): {
  authorization: string;
  signedHeaders: string;
  canonicalRequestHash: string;
} {
  const headers: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v.trim()]),
    ),
    host: r.host,
    'x-amz-content-sha256': r.payloadHash,
    'x-amz-date': r.amzDate,
  };
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    r.method,
    r.path,
    '',
    ...names.map((n) => `${n}:${headers[n] ?? ''}`),
    '',
    signedHeaders,
    r.payloadHash,
  ].join('\n');
  const canonicalRequestHash = sha256Hex(canonicalRequest);
  const date = r.amzDate.slice(0, 8);
  const scope = `${date}/${r.region}/${r.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', r.amzDate, scope, canonicalRequestHash].join('\n');
  let key = hmac(`AWS4${r.credentials.secretAccessKey}`, date);
  key = hmac(key, r.region);
  key = hmac(key, r.service);
  key = hmac(key, 'aws4_request');
  const signature = createHmac('sha256', key).update(stringToSign, 'utf8').digest('hex');
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${r.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    signedHeaders,
    canonicalRequestHash,
  };
}

const amzDateOf = (d: Date): string =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

export interface S3FetcherOptions {
  readonly region: string;
  readonly credentials: AwsCredentials;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  /** Largest object read (default: the 26 MiB inbound ceiling); larger is `message_refused`. */
  readonly maxBytes?: number;
  readonly now?: () => Date;
}

/**
 * Per-fetch options. `reserve(n)` takes `n` more bytes from the caller's shared byte budget
 * (the inbound reader's, T-0416 L-2) and answers false when there is no room; the reservation is
 * the caller's to release.
 */
export interface S3FetchOptions {
  readonly reserve?: ((bytes: number) => boolean) | undefined;
}

export type S3ObjectFetcher = (
  bucket: string,
  key: string,
  options?: S3FetchOptions,
) => Promise<Buffer>;

/**
 * A signed, bounded S3 GetObject (virtual-hosted style). Non-200, network failure or timeout:
 * `upstream_unavailable` (SNS retries 5xx); larger than `maxBytes`: `message_refused` (406). With
 * `reserve`, a declared Content-Length is reserved before the body is read, otherwise each chunk
 * at twice its size (the final copy), as the inbound reader does; no room: `inbound_busy` (503).
 */
export function s3ObjectFetcher(o: S3FetcherOptions): S3ObjectFetcher {
  const fetchFn = o.fetchFn ?? fetch;
  const timeoutMs = o.timeoutMs ?? 10_000;
  const maxBytes = o.maxBytes ?? INBOUND_BODY_LIMIT;
  const now = o.now ?? (() => new Date());
  return async (bucket, key, fetchOptions = {}) => {
    const reserve = fetchOptions.reserve;
    const host = `${bucket}.s3.${o.region}.amazonaws.com`;
    const path = s3KeyPath(key);
    const amzDate = amzDateOf(now());
    const { authorization } = sigv4Authorization({
      method: 'GET',
      host,
      path,
      region: o.region,
      service: 's3',
      credentials: o.credentials,
      amzDate,
      payloadHash: EMPTY_SHA256,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let res: Response;
      try {
        res = await fetchFn(`https://${host}${path}`, {
          method: 'GET',
          headers: {
            authorization,
            'x-amz-date': amzDate,
            'x-amz-content-sha256': EMPTY_SHA256,
          },
          redirect: 'error',
          signal: controller.signal,
        });
      } catch {
        throw new InboundWebhookError('upstream_unavailable');
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        throw new InboundWebhookError('upstream_unavailable');
      }
      const length = res.headers.get('content-length') ?? '';
      const declared = /^\d{1,15}$/.test(length) ? Number.parseInt(length, 10) : null;
      if (declared !== null && declared > maxBytes) {
        await res.body?.cancel().catch(() => undefined);
        throw new InboundWebhookError('message_refused');
      }
      if (reserve && declared !== null && !reserve(declared)) {
        await res.body?.cancel().catch(() => undefined);
        throw new InboundWebhookError('inbound_busy');
      }
      return await readBounded(
        res,
        maxBytes,
        reserve && declared === null ? (n) => reserve(2 * n) : undefined,
      );
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Reads a response body up to `maxBytes` (more: `message_refused`; a read failure: upstream).
 * `onChunk(n)` is asked before each chunk is kept; false stops the read (`inbound_busy`).
 */
export async function readBounded(
  res: Response,
  maxBytes: number,
  onChunk?: (bytes: number) => boolean,
): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  for (;;) {
    let step: ReadableStreamReadResult<Uint8Array>;
    try {
      step = await reader.read();
    } catch {
      throw new InboundWebhookError('upstream_unavailable');
    }
    if (step.done) break;
    received += step.value.length;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new InboundWebhookError('message_refused');
    }
    if (onChunk && !onChunk(step.value.length)) {
      chunks.length = 0;
      await reader.cancel().catch(() => undefined);
      throw new InboundWebhookError('inbound_busy');
    }
    chunks.push(Buffer.from(step.value));
  }
  return Buffer.concat(chunks, received);
}
