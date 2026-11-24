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
import { mailboxOAuthConfigFromEnv } from '@ledgerforce/ap';
import type { MailboxOAuthOptions } from './ap/bills-mailbox-oauth.controller.ts';
import type { ApiOptions } from './app.ts';
import { DEFAULT_RATE_LIMITS } from './security/rate-limit.ts';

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
  const inbound = mailgunInbound(env, readFile);
  if (inbound) opts.mailgunInbound = inbound;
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
  const raw = env['LF_MAILBOX_ALLOW_PRIVATE_HOSTS'];
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new ConfigError('LF_MAILBOX_ALLOW_PRIVATE_HOSTS must be true or false');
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
  readFile: ReadFile,
): { signingKeys: string[]; inboundDomain: string } | undefined {
  const raw = readSecret(env, 'LF_MAILGUN_SIGNING_KEY', readFile)?.trim() ?? '';
  const domain = (env['LF_INBOUND_EMAIL_DOMAIN'] ?? '').trim().toLowerCase();
  if (raw === '' && domain === '') return undefined;
  if (raw === '')
    throw new ConfigError('LF_MAILGUN_SIGNING_KEY is required with LF_INBOUND_EMAIL_DOMAIN');
  if (domain === '')
    throw new ConfigError('LF_INBOUND_EMAIL_DOMAIN is required with LF_MAILGUN_SIGNING_KEY');
  const signingKeys = raw.split(',').map((k) => k.trim());
  if (signingKeys.some((k) => !/^\S+$/.test(k))) {
    throw new ConfigError('LF_MAILGUN_SIGNING_KEY must be one or more non-empty keys');
  }
  if (
    !/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      domain,
    )
  ) {
    throw new ConfigError('LF_INBOUND_EMAIL_DOMAIN must be a domain name');
  }
  return { signingKeys, inboundDomain: domain };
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
