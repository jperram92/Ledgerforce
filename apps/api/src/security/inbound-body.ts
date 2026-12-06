/**
 * Route-scoped raw body reader for the inbound email webhooks — Mailgun (T-0215, ADR-0099 +
 * addendum, RQ-0181 F6, security review r11 F1/F4) and SendGrid Inbound Parse (T-0223, ADR-0126
 * rule 2), sharing one set of slots, per-client counts and byte budget.
 *
 * `POST /webhooks/mailgun/messages.mime` carries a whole email as multipart/form-data, which no
 * Nest parser reads, and nothing about the request is authenticated until the form is parsed. So
 * the reader bounds what an anonymous client can make the process hold, before reading a byte:
 *
 * - media type must be multipart/form-data with no content encoding (415);
 * - at most `maxInFlight` uploads of this route at once, and at most `maxBufferedBytes` reserved
 *   across them (a declared Content-Length is reserved up front; a chunked body is reserved per
 *   chunk at twice its size, for the final copy). Over either: 503 `inbound_busy` + Retry-After
 *   (Mailgun retries anything but 406). The reservation is held until the response is sent;
 * - at most `maxInFlightPerClient` of those per client address (T-0230, RQ-0186): a second upload
 *   from the same address answers 503 `inbound_busy` + Retry-After without taking a global slot.
 *   The address is `clientAddress(req)`, the rate limiter's key under the trusted-proxy setting,
 *   so a forged X-Forwarded-For does not make one client look like many;
 * - at most `maxBytes` per request, by Content-Length or by count (413);
 * - the first body byte must arrive within `firstByteTimeoutMs` (408 `first_byte_timeout`), and
 *   from `minRateGraceMs` on the upload must average at least `minBytesPerSecond`, checked once a
 *   second (408 `upload_too_slow`), so a trickle frees its slot in seconds (RQ-0186 F2);
 * - the whole body must arrive within `timeoutMs` (408);
 * - with a Content-Length the body is read into one buffer of that size (no chunk list + copy);
 *   a body longer or shorter than declared is refused (400).
 *
 * Every refusal answers `Connection: close` and stops reading (r11 F4): the socket is not kept
 * alive to drain an unbounded body. Registered after applySecurity, so headers and the route's own
 * `inbound_email` rate class run first. When the route is not configured nothing is read.
 */
import { INBOUND_BODY_LIMIT } from '@ledgerforce/ap';
import type { NextFunction, Request, Response } from 'express';
import type { MailgunInboundConfig } from '../ap/mailgun-inbound.controller.ts';
import type { SendgridInboundConfig } from '../ap/sendgrid-inbound.controller.ts';
import { clientAddress } from './rate-limit.ts';

export const MAILGUN_INBOUND_PATH = /^\/webhooks\/mailgun\/messages\.mime\/?$/i;
/** SendGrid Inbound Parse (T-0223, ADR-0126 rule 2): same reader, same slots and budget. */
export const SENDGRID_INBOUND_PATH = /^\/webhooks\/sendgrid\/inbound\/?$/i;

/** Which inbound routes are configured (only those are read); `true` means both. */
export type InboundRoutes = boolean | { readonly mailgun?: boolean; readonly sendgrid?: boolean };

export interface InboundBodyLimits {
  readonly maxBytes: number;
  readonly maxInFlight: number;
  /** Uploads in flight per client address (1 ≤ n ≤ maxInFlight). */
  readonly maxInFlightPerClient: number;
  readonly maxBufferedBytes: number;
  readonly timeoutMs: number;
  /** No body byte within this many ms of the request headers: 408. */
  readonly firstByteTimeoutMs: number;
  /** Average transfer rate required from `minRateGraceMs` on (0 disables the check). */
  readonly minBytesPerSecond: number;
  readonly minRateGraceMs: number;
}

export const DEFAULT_INBOUND_BODY_LIMITS: InboundBodyLimits = {
  maxBytes: INBOUND_BODY_LIMIT,
  maxInFlight: 4,
  maxInFlightPerClient: 1,
  maxBufferedBytes: 64 * 1024 * 1024,
  timeoutMs: 60_000,
  firstByteTimeoutMs: 3_000,
  minBytesPerSecond: 64 * 1024,
  minRateGraceMs: 5_000,
};

/** How often the minimum-rate rule is checked once its grace period is over. */
const RATE_CHECK_INTERVAL_MS = 1_000;

export interface InboundBodyStats {
  readonly inFlight: number;
  readonly reservedBytes: number;
  /** Client addresses with an upload in flight. */
  readonly clients: number;
}

export type InboundBodyMiddleware = ((req: Request, res: Response, next: NextFunction) => void) & {
  /** Current slot and byte usage (tests and diagnostics). */
  stats(): InboundBodyStats;
};

/** Seconds Mailgun (or any client) is asked to wait when the route is busy. */
const RETRY_AFTER_SECONDS = 30;

const bodies = new WeakMap<Request, Buffer>();

/** The bytes read for this request, if the reader ran. */
export const inboundBodyOf = (req: Request): Buffer | undefined => bodies.get(req);

/**
 * The one set of limits for the shared reader (T-0300, security review r16 m-2): the Mailgun and
 * SendGrid routes share one reader, slots and byte budget (ADR-0126 rule 2), so they cannot have
 * different limits. With one route configured, its limits apply. With both, their effective
 * limits (defaults filled in) must be equal; otherwise this throws and the API does not start,
 * rather than silently applying the Mailgun limits to SendGrid as well.
 */
export function sharedInboundLimits(
  mailgun: MailgunInboundConfig | undefined,
  sendgrid: SendgridInboundConfig | undefined,
): Partial<InboundBodyLimits> | undefined {
  if (!mailgun || !sendgrid) return (mailgun ?? sendgrid)?.limits;
  const a: InboundBodyLimits = { ...DEFAULT_INBOUND_BODY_LIMITS, ...mailgun.limits };
  const b: InboundBodyLimits = { ...DEFAULT_INBOUND_BODY_LIMITS, ...sendgrid.limits };
  const differ = (Object.keys(DEFAULT_INBOUND_BODY_LIMITS) as (keyof InboundBodyLimits)[]).filter(
    (k) => a[k] !== b[k],
  );
  if (differ.length > 0) {
    throw new Error(
      `inbound body: the Mailgun and SendGrid inbound routes share one body reader, so their limits must be the same; they differ in ${differ.join(', ')}`,
    );
  }
  return mailgun.limits ?? sendgrid.limits;
}

export function inboundWebhookBody(
  enabled: InboundRoutes,
  overrides: Partial<InboundBodyLimits> = {},
): InboundBodyMiddleware {
  const limits: InboundBodyLimits = { ...DEFAULT_INBOUND_BODY_LIMITS, ...overrides };
  const perClientCap = limits.maxInFlightPerClient;
  if (!Number.isInteger(perClientCap) || perClientCap < 1 || perClientCap > limits.maxInFlight) {
    throw new Error('inbound body: uploads per client must be an integer from 1 to maxInFlight');
  }
  let inFlight = 0;
  let reserved = 0;
  // Only addresses with an upload in flight are kept, so the map is bounded by maxInFlight.
  const perClient = new Map<string, number>();

  const routes =
    typeof enabled === 'boolean'
      ? { mailgun: enabled, sendgrid: enabled }
      : { mailgun: enabled.mailgun === true, sendgrid: enabled.sendgrid === true };
  const isInbound = (path: string): boolean =>
    (routes.mailgun && MAILGUN_INBOUND_PATH.test(path)) ||
    (routes.sendgrid && SENDGRID_INBOUND_PATH.test(path));

  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== 'POST' || !isInbound(req.path)) {
      next();
      return;
    }
    let finished = false;
    let held = 0;
    let counted = false;
    const client = clientAddress(req);
    const timer: { t?: NodeJS.Timeout; firstByte?: NodeJS.Timeout; rate?: NodeJS.Timeout } = {};
    const stopTimers = (): void => {
      clearTimeout(timer.t);
      clearTimeout(timer.firstByte);
      clearInterval(timer.rate);
    };
    const release = (): void => {
      if (counted) {
        counted = false;
        inFlight -= 1;
        const n = (perClient.get(client) ?? 1) - 1;
        if (n > 0) perClient.set(client, n);
        else perClient.delete(client);
      }
      reserved -= held;
      held = 0;
    };
    const reserve = (n: number): boolean => {
      if (reserved + n > limits.maxBufferedBytes) return false;
      reserved += n;
      held += n;
      return true;
    };
    const refuse = (status: number, error: string): void => {
      if (finished) return;
      finished = true;
      stopTimers();
      req.pause();
      release();
      // Never keep this socket alive to drain an upload nobody will use (r11 F4).
      res.setHeader('Connection', 'close');
      if (status === 503) res.setHeader('Retry-After', String(RETRY_AFTER_SECONDS));
      // Once the answer is out, drop the connection even if the client keeps sending. Listen
      // before answering, so a response that finishes synchronously is not missed.
      res.once('finish', () => {
        setTimeout(() => req.socket.destroy(), 1000).unref();
      });
      res.status(status).json({ error });
    };

    const type = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
    const encoding = (req.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
    if (type !== 'multipart/form-data' || encoding !== 'identity') {
      refuse(415, 'unsupported_media_type');
      return;
    }
    const declaredHeader = req.headers['content-length'];
    const declared =
      declaredHeader !== undefined && /^\d{1,15}$/.test(declaredHeader)
        ? Number.parseInt(declaredHeader, 10)
        : declaredHeader === undefined
          ? null
          : -1;
    if (declared === -1 || (declared !== null && declared > limits.maxBytes)) {
      refuse(413, 'payload_too_large');
      return;
    }
    // Per-client first, so a client over its share takes neither a global slot nor bytes.
    if (
      (perClient.get(client) ?? 0) >= perClientCap ||
      inFlight >= limits.maxInFlight ||
      (declared !== null && !reserve(declared))
    ) {
      refuse(503, 'inbound_busy');
      return;
    }
    inFlight += 1;
    perClient.set(client, (perClient.get(client) ?? 0) + 1);
    counted = true;
    // Held until the answer is sent (or the client goes away): the buffer lives that long.
    res.once('finish', release);
    res.once('close', () => {
      // The client went away (or the answer is out): no timer may act on this request again.
      if (!finished) {
        finished = true;
        stopTimers();
      }
      release();
    });
    const started = Date.now();
    let received = 0;
    timer.t = setTimeout(() => refuse(408, 'request_timeout'), limits.timeoutMs);
    timer.firstByte = setTimeout(
      () => refuse(408, 'first_byte_timeout'),
      limits.firstByteTimeoutMs,
    );
    if (limits.minBytesPerSecond > 0) {
      timer.rate = setInterval(() => {
        const elapsed = Date.now() - started;
        if (
          elapsed >= limits.minRateGraceMs &&
          received * 1000 < limits.minBytesPerSecond * elapsed
        ) {
          refuse(408, 'upload_too_slow');
        }
      }, RATE_CHECK_INTERVAL_MS);
    }

    const fixed = declared !== null ? Buffer.allocUnsafe(declared) : null;
    let offset = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (finished) return;
      if (received === 0) clearTimeout(timer.firstByte);
      received += chunk.length;
      if (fixed) {
        if (offset + chunk.length > fixed.length) {
          refuse(400, 'length_mismatch');
          return;
        }
        chunk.copy(fixed, offset);
        offset += chunk.length;
        return;
      }
      if (offset + chunk.length > limits.maxBytes) {
        chunks.length = 0;
        refuse(413, 'payload_too_large');
        return;
      }
      if (!reserve(2 * chunk.length)) {
        chunks.length = 0;
        refuse(503, 'inbound_busy');
        return;
      }
      chunks.push(chunk);
      offset += chunk.length;
    });
    req.on('error', () => {
      if (finished) return;
      chunks.length = 0;
      refuse(400, 'request_aborted');
    });
    req.on('end', () => {
      if (finished) return;
      finished = true;
      stopTimers();
      if (fixed && offset !== fixed.length) {
        finished = false;
        refuse(400, 'length_mismatch');
        return;
      }
      bodies.set(req, fixed ?? Buffer.concat(chunks, offset));
      chunks.length = 0;
      next();
    });
  };
  return Object.assign(middleware, {
    stats: (): InboundBodyStats => ({ inFlight, reservedBytes: reserved, clients: perClient.size }),
  });
}
