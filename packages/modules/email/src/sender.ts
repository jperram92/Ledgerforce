/**
 * SMTP sender (ADR-0046): nodemailer over the URL in LF_SMTP_URL. TLS is required except for a
 * plain `smtp://` relay on the loopback interface (local relays and the test sink).
 *
 * The URL may carry credentials, so the compose install passes it as a file secret,
 * `LF_SMTP_URL_FILE` (T-0390, RQ-0249 F5, DL-1571, ADR-0046 amendment 1); `smtpConfigFromEnv`
 * reads either form. Errors name variables only, never the URL (a WHATWG URL parse error carries
 * its input, RQ-0249 S9).
 */
import { readFileSync } from 'node:fs';
import { ConfigError, type Env, type ReadFile } from '@ledgerforce/db';
import nodemailer, { type Transporter } from 'nodemailer';

export interface EmailAttachment {
  readonly filename: string;
  readonly contentType: string;
  readonly content: Uint8Array;
}

export interface EmailMessage {
  readonly to: readonly string[];
  readonly cc?: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly attachments?: readonly EmailAttachment[];
}

export interface EmailSender {
  /** Sends one message; returns the SMTP message id. */
  send(m: EmailMessage): Promise<string>;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * SMTP timeouts (T-0470 security review L-3, DL-1696). The invoice email holds the company's
 * remittance designation (its ar_settings row) for the length of the send, so a designation change
 * or an archive waits for it; nodemailer's defaults (2 min to connect, 10 min of socket idle) would
 * let a dead mail server hold that for minutes. A send now fails within 10 s without a connection,
 * 10 s more without a greeting, and 30 s of silence at any later step, and the outbox retries it.
 * A send that keeps the server talking can take longer; the transaction's statement timeouts and the
 * pool then bound it.
 */
export const SMTP_TIMEOUTS = Object.freeze({
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 30_000,
});

export type SmtpTimeouts = { -readonly [K in keyof typeof SMTP_TIMEOUTS]?: number };

/** The nodemailer transport options for a parsed, checked SMTP URL (with the timeouts above). */
export function smtpTransportOptions(u: URL, timeouts: SmtpTimeouts = {}) {
  const local = u.protocol === 'smtp:' && LOOPBACK.has(u.hostname);
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: u.port ? Number.parseInt(u.port, 10) : u.protocol === 'smtps:' ? 465 : 587,
    secure: u.protocol === 'smtps:',
    requireTLS: !local && u.protocol === 'smtp:',
    ignoreTLS: local,
    ...SMTP_TIMEOUTS,
    ...timeouts,
    ...(u.username
      ? { auth: { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) } }
      : {}),
  };
}

export class SmtpSender implements EmailSender {
  readonly #transport: Transporter;
  readonly #from: string;

  /** `timeouts` override SMTP_TIMEOUTS (tests use shorter ones). */
  constructor(cfg: { url: string; from: string }, timeouts: SmtpTimeouts = {}) {
    this.#transport = nodemailer.createTransport(
      smtpTransportOptions(parseSmtpUrl(cfg.url), timeouts),
    );
    this.#from = cfg.from;
  }

  /**
   * From the environment: LF_SMTP_URL or LF_SMTP_URL_FILE, and LF_SMTP_FROM (credentials never
   * logged). Both are required here; `smtpConfigFromEnv` tells "not configured" apart.
   */
  static fromEnv(env: NodeJS.ProcessEnv): SmtpSender {
    const cfg = smtpConfigFromEnv(env);
    if (!cfg)
      throw new ConfigError(
        'LF_SMTP_URL (or LF_SMTP_URL_FILE) and LF_SMTP_FROM are required to send email',
      );
    return new SmtpSender(cfg);
  }

  async send(m: EmailMessage): Promise<string> {
    const info = await this.#transport.sendMail({
      from: this.#from,
      to: [...m.to],
      ...(m.cc && m.cc.length > 0 ? { cc: [...m.cc] } : {}),
      subject: m.subject,
      text: m.text,
      ...(m.html ? { html: m.html } : {}),
      attachments: (m.attachments ?? []).map((a) => ({
        filename: a.filename,
        contentType: a.contentType,
        content: Buffer.from(a.content),
      })),
    });
    return String(info.messageId);
  }
}

export interface SmtpConfig {
  readonly url: string;
  readonly from: string;
}

/** The URL parsed and checked; the error names the variable, never the value. */
function parseSmtpUrl(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ConfigError('LF_SMTP_URL is not a valid smtp:// or smtps:// URL');
  }
  if (u.protocol !== 'smtp:' && u.protocol !== 'smtps:') {
    throw new ConfigError('LF_SMTP_URL must be smtp:// or smtps://');
  }
  return u;
}

const readUtf8: ReadFile = (p) => readFileSync(p, 'utf8');

/**
 * The SMTP settings of the worker (T-0390, DL-1571): the URL from `LF_SMTP_URL_FILE` (compose file
 * secret; the tracked empty `secrets/none` means unset) or `LF_SMTP_URL` (development, tests), and
 * `LF_SMTP_FROM`. Returns null when neither is set (email not configured); exactly one set, both
 * URL forms set, an unreadable file or a URL that is not smtp(s):// is a ConfigError naming the
 * variables only.
 */
export function smtpConfigFromEnv(env: Env, readFile: ReadFile = readUtf8): SmtpConfig | null {
  const direct = env['LF_SMTP_URL'];
  const file = env['LF_SMTP_URL_FILE'];
  if (direct !== undefined && direct !== '' && file !== undefined && file !== '') {
    throw new ConfigError('LF_SMTP_URL and LF_SMTP_URL_FILE are both set; set only one');
  }
  let url = (direct ?? '').trim();
  if (file !== undefined && file !== '') {
    try {
      url = readFile(file).trim();
    } catch {
      throw new ConfigError('LF_SMTP_URL_FILE names a file that cannot be read');
    }
  }
  const from = (env['LF_SMTP_FROM'] ?? '').trim();
  if (url === '' && from === '') return null;
  if (url === '') {
    throw new ConfigError(
      'LF_SMTP_FROM is set but LF_SMTP_URL_FILE (or LF_SMTP_URL) is empty: set both or neither',
    );
  }
  if (from === '') {
    throw new ConfigError('LF_SMTP_URL is set but LF_SMTP_FROM is empty: set both or neither');
  }
  parseSmtpUrl(url);
  return { url, from };
}
