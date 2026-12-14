/**
 * Runtime configuration of the API from the environment (T-0094, RQ-0041). Used by `main.ts`.
 *
 *  - Database: lf_app only (`databaseUrlFromEnv`): LF_DATABASE_URL, or LF_DB_HOST/LF_DB_PORT/
 *    LF_DB_NAME with LF_APP_DB_PASSWORD[_FILE].
 *  - Sessions are always on (ADR-0016). OIDC login is on when LF_OIDC_ISSUER is set; it needs
 *    LF_OIDC_CLIENT_ID and LF_OIDC_CLIENT_SECRET[_FILE], and LF_PUBLIC_URL (the redirect base).
 *  - Plain http (issuer or public URL) only for a loopback host — localhost, 127.0.0.1, ::1 or a
 *    `*.localhost` name (a local install); anything else must be https.
 */
import {
  ConfigError,
  databaseUrlFromEnv,
  readSecret,
  requireEnv,
  requireSecret,
  type Env,
  type ReadFile,
} from '@ledgerforce/db';
import { readFileSync } from 'node:fs';
import {
  INBOUND_BODY_LIMIT,
  allowPrivateMailHostsFromEnv,
  mailboxOAuthConfigFromEnv,
  postmarkAllowList,
  postmarkCredentials,
  sendgridPublicKey,
  snsTopicRegion,
} from '@ledgerforce/ap';
import type { PostmarkInboundConfig } from './ap/postmark-inbound.controller.ts';
import type { SesInboundConfig } from './ap/ses-inbound.controller.ts';
import type { MailboxOAuthOptions } from './ap/bills-mailbox-oauth.controller.ts';
import type { ApiOptions } from './app.ts';
import { DEFAULT_INBOUND_BODY_LIMITS, type InboundBodyLimits } from './security/inbound-body.ts';
import { DEFAULT_RATE_LIMITS } from './security/rate-limit.ts';

const MIB = 1024 * 1024;

export type ApiRuntimeOptions = ApiOptions & { host: string; port: number };

function isLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost');
}

/** Parses an http(s) URL; http only for loopback hosts. Returns the URL without a trailing slash. */
function webUrl(env: Env, name: string): { href: string; insecure: boolean } {
  const raw = requireEnv(env, name);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`${name} is not a valid URL`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new ConfigError(`${name} must use https`);
  }
  const insecure = u.protocol === 'http:';
  if (insecure && !isLoopback(u.hostname)) {
    throw new ConfigError(`${name} must use https (http is allowed only for a loopback host)`);
  }
  return { href: u.href.replace(/\/+$/, ''), insecure };
}

function port(env: Env): number {
  const raw = env['PORT'] ?? '3000';
  const n = /^[0-9]{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw new ConfigError('PORT must be a port number');
  return n;
}

/**
 * LF_TRUST_PROXY_HOPS (ADR-0054 rule 5): how many proxies in front of the API append trusted
 * X-Forwarded-For entries — compose's nginx is 1, plus 1 for an operator's TLS proxy. Default 0.
 */
function trustProxyHops(env: Env): number {
  const raw = env['LF_TRUST_PROXY_HOPS'];
  if (raw === undefined) return 0;
  if (!/^[0-5]$/.test(raw)) throw new ConfigError('LF_TRUST_PROXY_HOPS must be an integer 0–5');
  return Number(raw);
}

export function apiOptionsFromEnv(
  env: Env,
  readFile: ReadFile = (p) => readFileSync(p, 'utf8'),
): ApiRuntimeOptions {
  const databaseUrl = databaseUrlFromEnv(env, 'lf_app', readFile);
  const publicUrl = webUrl(env, 'LF_PUBLIC_URL');
  const opts: ApiRuntimeOptions = {
    databaseUrl,
    sessions: {},
    // ADR-0054: always on in production; HSTS only when the public origin is https.
    security: {
      hsts: !publicUrl.insecure,
      publicOrigin: publicUrl.href,
      trustProxyHops: trustProxyHops(env),
      rateLimits: DEFAULT_RATE_LIMITS,
    },
    host: env['HOST'] ?? '127.0.0.1',
    port: port(env),
  };
  if (env['LF_OIDC_ISSUER'] !== undefined && env['LF_OIDC_ISSUER'] !== '') {
    const issuer = webUrl(env, 'LF_OIDC_ISSUER');
    opts.oidc = {
      issuer: issuer.href,
      clientId: requireEnv(env, 'LF_OIDC_CLIENT_ID'),
      clientSecret: requireSecret(env, 'LF_OIDC_CLIENT_SECRET', readFile),
      publicUrl: publicUrl.href,
      allowInsecureIssuer: issuer.insecure,
    };
  }
  const webhook = stripeWebhook(env, readFile);
  if (webhook) opts.stripeWebhook = webhook;
  const secrets = inboundSecrets(env, readFile);
  const inbound = mailgunInbound(env, secrets);
  const sendgrid = sendgridInbound(env, secrets);
  const postmark = postmarkInbound(env, secrets);
  const ses = sesInbound(env, secrets);
  // One limits object for every provider: they share one reader (T-0300, DL-1164, T-0235, T-0224).
  const limits = inboundLimits(
    env,
    inbound !== undefined || sendgrid !== undefined || postmark !== undefined || ses !== undefined,
  );
  if (inbound) opts.mailgunInbound = limits ? { ...inbound, limits } : inbound;
  if (sendgrid) opts.sendgridInbound = limits ? { ...sendgrid, limits } : sendgrid;
  if (postmark) opts.postmarkInbound = limits ? { ...postmark, limits } : postmark;
  if (ses) opts.sesInbound = limits ? { ...ses, limits } : ses;
  const mailbox = mailboxOAuth(env, readFile);
  if (mailbox) opts.mailboxOAuth = mailbox;
  opts.billsMailbox = { allowPrivateHosts: allowPrivateMailHosts(env) };
  return opts;
}

/**
 * LF_MAILBOX_ALLOW_PRIVATE_HOSTS (ADR-0111 rule 2, RQ-0193 F3): `true` lets a company's bills
 * mailbox be on a private or loopback address (on-premises mail server). Off by default; an
 * install setting, never a tenant one. Only `true` or `false`.
 */
function allowPrivateMailHosts(env: Env): boolean {
  try {
    return allowPrivateMailHostsFromEnv(env);
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
}

/**
 * Bills mailbox OAuth (ADR-0105 rule 2): LF_MAILBOX_OAUTH_* (see mailboxOAuthConfigFromEnv) and
 * LF_MAILBOX_OAUTH_SETTINGS_URL, the site-relative path the callback redirects to (default
 * /settings/bills-mailbox). An absolute or protocol-relative URL is refused (no open redirect).
 */
function mailboxOAuth(env: Env, readFile: ReadFile): MailboxOAuthOptions | undefined {
  const config = mailboxOAuthConfigFromEnv(env, readFile);
  if (!config) return undefined;
  const settingsUrl = (env['LF_MAILBOX_OAUTH_SETTINGS_URL'] ?? '').trim();
  if (settingsUrl === '') return config;
  if (!/^\/(?![/\\])[A-Za-z0-9/_.~-]*$/.test(settingsUrl)) {
    throw new ConfigError(
      'LF_MAILBOX_OAUTH_SETTINGS_URL must be a site-relative path such as /settings/bills-mailbox',
    );
  }
  return { ...config, settingsUrl };
}

/**
 * Mailgun inbound webhook (ADR-0099): LF_MAILGUN_SIGNING_KEY[_FILE] (comma-separated during a key
 * roll) and LF_INBOUND_EMAIL_DOMAIN (the domain of `bills-<token>@…` addresses), both or neither.
 * Unset: POST /webhooks/mailgun/messages.mime answers 503. The key must belong to a Mailgun account
 * or subaccount used only for the bills-inbox route (ADR-0099 addendum rule 3): an account key
 * signs all of that account's webhooks, and the signature never covers the message.
 */
function mailgunInbound(
  env: Env,
  secrets: InboundSecrets,
): { signingKeys: string[]; inboundDomain: string } | undefined {
  const raw = secrets.LF_MAILGUN_SIGNING_KEY;
  const domain = inboundDomain(env, secrets, 'LF_MAILGUN_SIGNING_KEY');
  if (raw === '') return undefined;
  const signingKeys = raw.split(',').map((k) => k.trim());
  if (signingKeys.some((k) => !/^\S+$/.test(k))) {
    throw new ConfigError('LF_MAILGUN_SIGNING_KEY must be one or more non-empty keys');
  }
  return { signingKeys, inboundDomain: domain };
}

/** The inbound provider secrets (T-0224, T-0356): each may be given directly or as `_FILE`. */
const INBOUND_SECRETS = [
  'LF_MAILGUN_SIGNING_KEY',
  'LF_SENDGRID_INBOUND_PUBLIC_KEY',
  'LF_POSTMARK_INBOUND_CREDENTIALS',
  'LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY',
] as const;
type InboundSecrets = Record<(typeof INBOUND_SECRETS)[number], string>;

/**
 * Reads every inbound provider secret, trimmed; '' when unset. Unlike other secrets, an empty
 * `_FILE` means "not configured" (ADR-0139 rule 8): compose mounts the tracked empty
 * `secrets/none` for each provider the operator did not enable. A `_FILE` that cannot be read, or
 * both forms at once, is still a start-up error.
 */
function inboundSecrets(env: Env, readFile: ReadFile): InboundSecrets {
  const out = {} as InboundSecrets;
  for (const name of INBOUND_SECRETS) {
    const file = env[`${name}_FILE`];
    if (file !== undefined && file.trim() === '' && env[name] === undefined) {
      out[name] = '';
      continue;
    }
    if (file !== undefined && env[name] === undefined) {
      let value: string;
      try {
        value = readFile(file);
      } catch {
        throw new ConfigError(`${name}_FILE names a file that cannot be read`);
      }
      out[name] = value.trim();
      continue;
    }
    out[name] = (readSecret(env, name, readFile) ?? '').trim();
  }
  return out;
}

/**
 * LF_INBOUND_EMAIL_DOMAIN, shared by the inbound providers (DL-1164): required when a provider key
 * is set; set while every provider secret is empty it is a startup error (decided on the values,
 * T-0356, so an empty compose secret file counts as unset).
 */
function inboundDomain(env: Env, secrets: InboundSecrets, keyName: keyof InboundSecrets): string {
  const domain = (env['LF_INBOUND_EMAIL_DOMAIN'] ?? '').trim().toLowerCase();
  const anyKey = INBOUND_SECRETS.some((n) => secrets[n] !== '');
  if (domain !== '' && !anyKey) {
    throw new ConfigError(
      'LF_MAILGUN_SIGNING_KEY, LF_SENDGRID_INBOUND_PUBLIC_KEY, LF_POSTMARK_INBOUND_CREDENTIALS or LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY is required with LF_INBOUND_EMAIL_DOMAIN',
    );
  }
  if (secrets[keyName] === '') return domain;
  if (domain === '') throw new ConfigError(`LF_INBOUND_EMAIL_DOMAIN is required with ${keyName}`);
  if (
    !/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      domain,
    )
  ) {
    throw new ConfigError('LF_INBOUND_EMAIL_DOMAIN must be a domain name');
  }
  return domain;
}

/**
 * Upload limits of the shared bills-inbox body reader (T-0235, RQ-0186 F2, DL-1375). Each variable
 * is optional; unset or empty (compose passes an unset one as empty) keeps the code default in
 * DEFAULT_INBOUND_BODY_LIMITS. `limit` is the InboundBodyLimits field; `scale` turns the value
 * into its unit (MiB into bytes). Bounds are inclusive.
 */
const INBOUND_LIMIT_VARS = [
  {
    name: 'LF_INBOUND_MAX_IN_FLIGHT',
    limit: 'maxInFlight',
    min: 1,
    max: 64,
    scale: 1,
    weaker: 'higher',
  },
  {
    name: 'LF_INBOUND_MAX_PER_CLIENT',
    limit: 'maxInFlightPerClient',
    min: 1,
    max: 64,
    scale: 1,
    weaker: 'higher',
  },
  // At least two whole messages: a chunked body is reserved at twice its size (inbound-body.ts).
  {
    name: 'LF_INBOUND_MAX_BUFFERED_MIB',
    limit: 'maxBufferedBytes',
    min: (2 * INBOUND_BODY_LIMIT) / MIB,
    max: 1024,
    scale: MIB,
    weaker: 'higher',
  },
  // Node's own requestTimeout (300 s by default) would end a longer upload first.
  {
    name: 'LF_INBOUND_TIMEOUT_MS',
    limit: 'timeoutMs',
    min: 5_000,
    max: 300_000,
    scale: 1,
    weaker: 'higher',
  },
  {
    name: 'LF_INBOUND_FIRST_BYTE_TIMEOUT_MS',
    limit: 'firstByteTimeoutMs',
    min: 1_000,
    max: 60_000,
    scale: 1,
    weaker: 'higher',
  },
  {
    name: 'LF_INBOUND_MIN_BYTES_PER_SECOND',
    limit: 'minBytesPerSecond',
    min: 4 * 1024,
    max: MIB,
    scale: 1,
    weaker: 'lower',
  },
  {
    name: 'LF_INBOUND_MIN_RATE_GRACE_MS',
    limit: 'minRateGraceMs',
    min: 1_000,
    max: 60_000,
    scale: 1,
    weaker: 'higher',
  },
] as const satisfies readonly {
  name: string;
  limit: keyof InboundBodyLimits;
  min: number;
  max: number;
  scale: number;
  /** Which direction loosens the limit (T-0355): more room for a sender, or a lower rate floor. */
  weaker: 'higher' | 'lower';
}[];

function inboundLimits(
  env: Env,
  providerConfigured: boolean,
): Partial<InboundBodyLimits> | undefined {
  const limits: { -readonly [K in keyof InboundBodyLimits]?: number } = {};
  for (const v of INBOUND_LIMIT_VARS) {
    const raw = (env[v.name] ?? '').trim();
    if (raw === '') continue;
    if (!providerConfigured) {
      throw new ConfigError(
        `${v.name} is set but no bills-inbox webhook is configured (LF_MAILGUN_SIGNING_KEY, LF_SENDGRID_INBOUND_PUBLIC_KEY, LF_POSTMARK_INBOUND_CREDENTIALS or LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY)`,
      );
    }
    // The rate floor is switched off only by the explicit word, never by a stray 0.
    if (v.name === 'LF_INBOUND_MIN_BYTES_PER_SECOND' && raw === 'off') {
      limits[v.limit] = 0;
      continue;
    }
    const n = /^[0-9]{1,10}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(n) || n < v.min || n > v.max) {
      const off = v.name === 'LF_INBOUND_MIN_BYTES_PER_SECOND' ? ', or off' : '';
      throw new ConfigError(`${v.name} must be an integer from ${v.min} to ${v.max}${off}`);
    }
    limits[v.limit] = n * v.scale;
  }
  if (Object.keys(limits).length === 0) return undefined;
  const effective: InboundBodyLimits = { ...DEFAULT_INBOUND_BODY_LIMITS, ...limits };
  if (effective.maxInFlightPerClient > effective.maxInFlight) {
    throw new ConfigError(
      `LF_INBOUND_MAX_PER_CLIENT (${effective.maxInFlightPerClient}) must not exceed LF_INBOUND_MAX_IN_FLIGHT (${effective.maxInFlight})`,
    );
  }
  if (effective.minRateGraceMs >= effective.timeoutMs) {
    throw new ConfigError(
      `LF_INBOUND_MIN_RATE_GRACE_MS (${effective.minRateGraceMs}) must be less than LF_INBOUND_TIMEOUT_MS (${effective.timeoutMs})`,
    );
  }
  if (effective.firstByteTimeoutMs >= effective.timeoutMs) {
    throw new ConfigError(
      `LF_INBOUND_FIRST_BYTE_TIMEOUT_MS (${effective.firstByteTimeoutMs}) must be less than LF_INBOUND_TIMEOUT_MS (${effective.timeoutMs})`,
    );
  }
  return limits;
}

/**
 * One start-up warning line naming each LF_INBOUND_* limit set weaker than its default, with the
 * value as written and the default in the same unit (T-0355, DL-1384, DL-1397): higher counts,
 * buffer and timeouts, or a lower (or `off`) rate floor, widen what a slow or noisy sender can
 * hold. Accepted on purpose (an operator may need them), but never silently. Undefined when none.
 */
export function inboundLimitsWarning(opts: ApiRuntimeOptions): string | undefined {
  const limits =
    opts.mailgunInbound?.limits ??
    opts.sendgridInbound?.limits ??
    opts.postmarkInbound?.limits ??
    opts.sesInbound?.limits;
  if (!limits) return undefined;
  const weaker: string[] = [];
  for (const v of INBOUND_LIMIT_VARS) {
    const value = limits[v.limit];
    if (value === undefined) continue;
    const def = DEFAULT_INBOUND_BODY_LIMITS[v.limit];
    if (v.weaker === 'higher' ? value <= def : value >= def) continue;
    const shown = v.limit === 'minBytesPerSecond' && value === 0 ? 'off' : String(value / v.scale);
    weaker.push(`${v.name}=${shown} (default ${def / v.scale})`);
  }
  return weaker.length === 0
    ? undefined
    : `bills-inbox upload limits are weaker than the defaults: ${weaker.join(', ')}`;
}

/**
 * SendGrid Inbound Parse (ADR-0126): LF_SENDGRID_INBOUND_PUBLIC_KEY[_FILE] — the Parse security
 * policy's public key(s), base64 SPKI DER or PEM, comma-separated during a roll; each must be an
 * EC P-256 key — with LF_INBOUND_EMAIL_DOMAIN. Unset: POST /webhooks/sendgrid/inbound answers 503.
 */
function sendgridInbound(
  env: Env,
  secrets: InboundSecrets,
): { publicKeys: string[]; inboundDomain: string } | undefined {
  const raw = secrets.LF_SENDGRID_INBOUND_PUBLIC_KEY;
  const domain = inboundDomain(env, secrets, 'LF_SENDGRID_INBOUND_PUBLIC_KEY');
  if (raw === '') return undefined;
  const publicKeys = raw.split(',').map((k) => k.trim());
  for (const k of publicKeys) {
    try {
      sendgridPublicKey(k);
    } catch {
      throw new ConfigError(
        'LF_SENDGRID_INBOUND_PUBLIC_KEY must be one or more EC P-256 public keys (base64 SPKI DER or PEM)',
      );
    }
  }
  return { publicKeys, inboundDomain: domain };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * T-0130 (ADR-0138, DL-1486): the tenant and company that own this deployment's Stripe payouts,
 * LF_STRIPE_PAYOUT_TENANT_ID and LF_STRIPE_PAYOUT_COMPANY_ID (UUIDs, both or neither). Unset:
 * payout events are answered `ignored` and logged.
 */
export function stripePayoutOwnerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): { tenantId: string; companyId: string } | undefined {
  const tenantId = env['LF_STRIPE_PAYOUT_TENANT_ID'] ?? '';
  const companyId = env['LF_STRIPE_PAYOUT_COMPANY_ID'] ?? '';
  if (tenantId === '' && companyId === '') return undefined;
  if (!UUID_RE.test(tenantId) || !UUID_RE.test(companyId)) {
    throw new ConfigError(
      'LF_STRIPE_PAYOUT_TENANT_ID and LF_STRIPE_PAYOUT_COMPANY_ID must both be UUIDs (or both unset)',
    );
  }
  return { tenantId: tenantId.toLowerCase(), companyId: companyId.toLowerCase() };
}

/**
 * Postmark inbound (ADR-0139 rule 1): LF_POSTMARK_INBOUND_CREDENTIALS[_FILE] — `user:password`
 * pairs (comma-separated during a roll; password ≥ 32 characters) — with LF_INBOUND_EMAIL_DOMAIN,
 * and optionally LF_POSTMARK_INBOUND_ALLOWED_IPS. Unset: POST /webhooks/postmark/inbound answers 503.
 */
function postmarkInbound(
  env: Env,
  secrets: InboundSecrets,
): Omit<PostmarkInboundConfig, 'limits'> | undefined {
  const raw = secrets.LF_POSTMARK_INBOUND_CREDENTIALS;
  const allowed = (env['LF_POSTMARK_INBOUND_ALLOWED_IPS'] ?? '').trim();
  const domain = inboundDomain(env, secrets, 'LF_POSTMARK_INBOUND_CREDENTIALS');
  if (raw === '') {
    if (allowed !== '') {
      throw new ConfigError(
        'LF_POSTMARK_INBOUND_ALLOWED_IPS is set but LF_POSTMARK_INBOUND_CREDENTIALS is not',
      );
    }
    return undefined;
  }
  let credentials: string[];
  try {
    credentials = postmarkCredentials(raw);
  } catch {
    throw new ConfigError(
      'LF_POSTMARK_INBOUND_CREDENTIALS must be one or more user:password pairs with a password of at least 32 characters (letters, digits, . _ ~ -)',
    );
  }
  if (allowed === '') return { credentials, inboundDomain: domain };
  try {
    postmarkAllowList(allowed);
  } catch {
    throw new ConfigError(
      'LF_POSTMARK_INBOUND_ALLOWED_IPS must be comma-separated IPv4/IPv6 addresses or CIDRs',
    );
  }
  return { credentials, inboundDomain: domain, allowedSources: allowed };
}

const SES_PLAIN = [
  'LF_SES_INBOUND_TOPIC_ARNS',
  'LF_SES_INBOUND_S3_BUCKET',
  'LF_SES_INBOUND_S3_PREFIX',
  'LF_SES_INBOUND_S3_REGION',
  'LF_SES_INBOUND_AWS_ACCESS_KEY_ID',
  'LF_SES_INBOUND_MIN_SIGNATURE_VERSION',
] as const;
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

/**
 * SES via S3 + SNS (ADR-0139 rule 1): LF_SES_INBOUND_TOPIC_ARNS, LF_SES_INBOUND_S3_BUCKET (DNS
 * style, no dots), optional LF_SES_INBOUND_S3_PREFIX and LF_SES_INBOUND_S3_REGION (default: the
 * first topic's region), LF_SES_INBOUND_AWS_ACCESS_KEY_ID and
 * LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY[_FILE], with LF_INBOUND_EMAIL_DOMAIN. Unset: POST
 * /webhooks/ses/inbound answers 503. T-0416: a non-empty prefix must end in `/` (L-5), and
 * LF_SES_INBOUND_MIN_SIGNATURE_VERSION=2 refuses SNS SignatureVersion 1 (L-3; empty or 1: both).
 */
function sesInbound(
  env: Env,
  secrets: InboundSecrets,
): Omit<SesInboundConfig, 'limits'> | undefined {
  const secret = secrets.LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY;
  const v = (n: (typeof SES_PLAIN)[number]): string => (env[n] ?? '').trim();
  const domain = inboundDomain(env, secrets, 'LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY');
  if (secret === '') {
    const stray = SES_PLAIN.find((n) => v(n) !== '');
    if (stray) {
      throw new ConfigError(`${stray} is set but LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY is not`);
    }
    return undefined;
  }
  const topicArns = v('LF_SES_INBOUND_TOPIC_ARNS')
    .split(',')
    .map((t) => t.trim());
  if (topicArns.some((t) => snsTopicRegion(t) === null)) {
    throw new ConfigError(
      'LF_SES_INBOUND_TOPIC_ARNS must be one or more SNS topic ARNs (arn:aws:sns:<region>:<account>:<topic>)',
    );
  }
  const bucket = v('LF_SES_INBOUND_S3_BUCKET');
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new ConfigError(
      'LF_SES_INBOUND_S3_BUCKET must be an S3 bucket name of lower-case letters, digits and hyphens (no dots)',
    );
  }
  const prefix = v('LF_SES_INBOUND_S3_PREFIX');
  if (
    prefix !== '' &&
    (!/^[A-Za-z0-9!_.*'()/+=-]{1,512}$/.test(prefix) ||
      prefix.split('/').some((s) => s === '.' || s === '..'))
  ) {
    throw new ConfigError('LF_SES_INBOUND_S3_PREFIX must be an S3 key prefix (no . or .. segment)');
  }
  if (prefix !== '' && !prefix.endsWith('/')) {
    throw new ConfigError(
      'LF_SES_INBOUND_S3_PREFIX must end in / (set the receipt rule ObjectKeyPrefix the same), so it cannot match a sibling prefix',
    );
  }
  const minVersion = v('LF_SES_INBOUND_MIN_SIGNATURE_VERSION');
  if (minVersion !== '' && minVersion !== '1' && minVersion !== '2') {
    throw new ConfigError('LF_SES_INBOUND_MIN_SIGNATURE_VERSION must be 1 or 2');
  }
  const region = v('LF_SES_INBOUND_S3_REGION') || (snsTopicRegion(topicArns[0] ?? '') ?? '');
  if (!AWS_REGION.test(region)) {
    throw new ConfigError('LF_SES_INBOUND_S3_REGION must be an AWS region such as ap-southeast-2');
  }
  const accessKeyId = v('LF_SES_INBOUND_AWS_ACCESS_KEY_ID');
  if (!/^[A-Z0-9]{16,128}$/.test(accessKeyId)) {
    throw new ConfigError('LF_SES_INBOUND_AWS_ACCESS_KEY_ID must be an AWS access key id');
  }
  if (/\s/.test(secret)) {
    throw new ConfigError('LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY must be one AWS secret access key');
  }
  return {
    topicArns,
    bucket,
    prefix,
    region,
    accessKeyId,
    secretAccessKey: secret,
    inboundDomain: domain,
    ...(minVersion === '2' ? { minSignatureVersion: 2 as const } : {}),
  };
}

/**
 * Stripe webhook signing (ADR-0049): LF_STRIPE_WEBHOOK_SECRET[_FILE], comma-separated `whsec_…`
 * values during a secret roll, and LF_STRIPE_MODE (`test` by default). Unset: the route answers 503.
 */
function stripeWebhook(
  env: Env,
  readFile: ReadFile,
): { secrets: string[]; mode: 'test' | 'live' } | undefined {
  const raw = readSecret(env, 'LF_STRIPE_WEBHOOK_SECRET', readFile);
  if (raw === undefined || raw === '') return undefined;
  const secrets = raw.split(',').map((s) => s.trim());
  if (secrets.some((s) => !/^whsec_\S+$/.test(s))) {
    throw new ConfigError('LF_STRIPE_WEBHOOK_SECRET must be one or more whsec_… values');
  }
  const mode = env['LF_STRIPE_MODE'] ?? 'test';
  if (mode !== 'test' && mode !== 'live') {
    throw new ConfigError('LF_STRIPE_MODE must be test or live');
  }
  return { secrets, mode };
}
