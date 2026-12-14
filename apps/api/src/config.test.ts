/**
 * SS-PLAT-86 — the API's runtime configuration for the self-hosted install (T-0094, RQ-0041):
 * lf_app only, sessions on, OIDC from the environment with the client secret from a file, and a
 * plain-http issuer or public URL only on a loopback host (a local install), never elsewhere.
 */
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '@ledgerforce/db';
import { apiOptionsFromEnv, inboundLimitsWarning, stripePayoutOwnerFromEnv } from './config.ts';
import { sharedInboundLimits } from './security/inbound-body.ts';
import { DEFAULT_RATE_LIMITS } from './security/rate-limit.ts';

const files: Record<string, string> = {
  '/run/secrets/lf_app_password': 'app-pw\n',
  '/run/secrets/oidc_client_secret': 'client-secret\n',
};
const readFile = (p: string): string => {
  const v = files[p];
  if (v === undefined) throw new Error(`ENOENT ${p}`);
  return v;
};

const LOCAL = 'http://ledgerforce.localhost:8080';
const base = {
  LF_DB_HOST: 'postgres',
  LF_DB_NAME: 'ledgerforce',
  LF_APP_DB_PASSWORD_FILE: '/run/secrets/lf_app_password',
  LF_PUBLIC_URL: LOCAL,
  LF_OIDC_ISSUER: `${LOCAL}/realms/ledgerforce`,
  LF_OIDC_CLIENT_ID: 'ledgerforce',
  LF_OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc_client_secret',
};

describe('SS-PLAT-86 API configuration from the environment', () => {
  it('SS-PLAT-86 a local install: lf_app, sessions, OIDC with the secret from its file', () => {
    const o = apiOptionsFromEnv(base, readFile);
    expect(new URL(o.databaseUrl).username).toBe('lf_app');
    expect(o.sessions).toEqual({});
    expect(o.oidc).toEqual({
      issuer: `${LOCAL}/realms/ledgerforce`,
      clientId: 'ledgerforce',
      clientSecret: 'client-secret',
      publicUrl: LOCAL,
      allowInsecureIssuer: true,
    });
    expect(o.host).toBe('127.0.0.1');
    expect(o.port).toBe(3000);
  });

  it('SS-PLAT-86 HOST and PORT are honoured and a bad port is refused', () => {
    const o = apiOptionsFromEnv({ ...base, HOST: '0.0.0.0', PORT: '3100' }, readFile);
    expect([o.host, o.port]).toEqual(['0.0.0.0', 3100]);
    expect(() => apiOptionsFromEnv({ ...base, PORT: '70000' }, readFile)).toThrow(/PORT/);
    expect(() => apiOptionsFromEnv({ ...base, PORT: 'abc' }, readFile)).toThrow(/PORT/);
  });

  it('SS-PLAT-86 an https deployment does not allow insecure requests', () => {
    const o = apiOptionsFromEnv(
      {
        ...base,
        LF_PUBLIC_URL: 'https://ledger.example.com',
        LF_OIDC_ISSUER: 'https://ledger.example.com/realms/ledgerforce',
      },
      readFile,
    );
    expect(o.oidc?.allowInsecureIssuer).toBe(false);
    expect(o.oidc?.publicUrl).toBe('https://ledger.example.com');
  });

  it('SS-PLAT-86 plain http is refused for any host that is not loopback', () => {
    expect(() =>
      apiOptionsFromEnv(
        { ...base, LF_OIDC_ISSUER: 'http://idp.example.com/realms/ledgerforce' },
        readFile,
      ),
    ).toThrow(/LF_OIDC_ISSUER must use https/);
    expect(() =>
      apiOptionsFromEnv({ ...base, LF_PUBLIC_URL: 'http://ledger.example.com' }, readFile),
    ).toThrow(/LF_PUBLIC_URL must use https/);
    for (const host of ['localhost', '127.0.0.1', '[::1]', 'acme.localhost']) {
      expect(() =>
        apiOptionsFromEnv(
          {
            ...base,
            LF_PUBLIC_URL: `http://${host}:8080`,
            LF_OIDC_ISSUER: `http://${host}:8080/realms/ledgerforce`,
          },
          readFile,
        ),
      ).not.toThrow();
    }
    expect(() =>
      apiOptionsFromEnv({ ...base, LF_PUBLIC_URL: 'http://localhost.example.com' }, readFile),
    ).toThrow(/https/);
    // A name that merely ends in "localhost" is not under the reserved .localhost domain.
    expect(() =>
      apiOptionsFromEnv({ ...base, LF_PUBLIC_URL: 'http://evillocalhost:8080' }, readFile),
    ).toThrow(/https/);
  });

  it('SS-PLAT-86 OIDC needs a client id and secret, and refuses a database role other than lf_app', () => {
    const { LF_OIDC_CLIENT_SECRET_FILE: _s, ...noSecret } = base;
    expect(() => apiOptionsFromEnv(noSecret, readFile)).toThrow(
      /LF_OIDC_CLIENT_SECRET or LF_OIDC_CLIENT_SECRET_FILE is required/,
    );
    const { LF_OIDC_CLIENT_ID: _c, ...noClient } = base;
    expect(() => apiOptionsFromEnv(noClient, readFile)).toThrow(/LF_OIDC_CLIENT_ID/);
    expect(() =>
      apiOptionsFromEnv({ ...base, LF_DATABASE_URL: 'postgres://lf_migrator:x@h/d' }, readFile),
    ).toThrow(/must connect as lf_app/);
    const { LF_PUBLIC_URL: _p, ...noPublic } = base;
    expect(() => apiOptionsFromEnv(noPublic, readFile)).toThrow(/LF_PUBLIC_URL/);
  });

  it('SS-PLAT-86 without an issuer the API runs with sessions but no login routes', () => {
    const {
      LF_OIDC_ISSUER: _i,
      LF_OIDC_CLIENT_ID: _c,
      LF_OIDC_CLIENT_SECRET_FILE: _s,
      ...rest
    } = base;
    const o = apiOptionsFromEnv(rest, readFile);
    expect(o.oidc).toBeUndefined();
    expect(o.sessions).toEqual({});
  });
});

describe('T-0074 Stripe webhook signing secret from the environment (ADR-0049)', () => {
  const secretFiles: Record<string, string> = {
    ...files,
    '/run/secrets/stripe_webhook_secret': 'whsec_new,whsec_old\n',
  };
  const read = (p: string): string => {
    const v = secretFiles[p];
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  };

  it('SS-UC03-06 no secret configured: the webhook route stays off (503), never unverified', () => {
    expect(apiOptionsFromEnv(base, read).stripeWebhook).toBeUndefined();
  });

  it('SS-UC03-06 secrets from a file, comma-separated during a roll; test mode unless LF_STRIPE_MODE=live', () => {
    const o = apiOptionsFromEnv(
      { ...base, LF_STRIPE_WEBHOOK_SECRET_FILE: '/run/secrets/stripe_webhook_secret' },
      read,
    );
    expect(o.stripeWebhook).toEqual({ secrets: ['whsec_new', 'whsec_old'], mode: 'test' });
    const live = apiOptionsFromEnv(
      { ...base, LF_STRIPE_WEBHOOK_SECRET: 'whsec_x', LF_STRIPE_MODE: 'live' },
      read,
    );
    expect(live.stripeWebhook).toEqual({ secrets: ['whsec_x'], mode: 'live' });
  });

  it('SS-UC03-06 a secret that is not whsec_… or a bad mode is refused at start-up', () => {
    expect(() =>
      apiOptionsFromEnv({ ...base, LF_STRIPE_WEBHOOK_SECRET: 'sk_test_x' }, read),
    ).toThrow(/LF_STRIPE_WEBHOOK_SECRET/);
    expect(() =>
      apiOptionsFromEnv(
        { ...base, LF_STRIPE_WEBHOOK_SECRET: 'whsec_x', LF_STRIPE_MODE: 'prod' },
        read,
      ),
    ).toThrow(/LF_STRIPE_MODE/);
  });
});

describe('T-0130 the company that owns the deployment Stripe payouts (ADR-0138, DL-1486)', () => {
  const T = '01900000-0000-7000-8000-000000013001';
  const C = '01900000-0000-7000-8000-0000000130c1';
  it('unset: no payout owner (payout events are ignored and logged)', () => {
    expect(stripePayoutOwnerFromEnv({})).toBeUndefined();
  });
  it('both UUIDs set: the owner, lower-cased', () => {
    expect(
      stripePayoutOwnerFromEnv({
        LF_STRIPE_PAYOUT_TENANT_ID: T.toUpperCase(),
        LF_STRIPE_PAYOUT_COMPANY_ID: C,
      }),
    ).toEqual({ tenantId: T, companyId: C });
  });
  it('one without the other, or not a UUID, is refused at start-up', () => {
    expect(() => stripePayoutOwnerFromEnv({ LF_STRIPE_PAYOUT_TENANT_ID: T })).toThrow(
      /LF_STRIPE_PAYOUT_COMPANY_ID/,
    );
    expect(() =>
      stripePayoutOwnerFromEnv({
        LF_STRIPE_PAYOUT_TENANT_ID: 'acme',
        LF_STRIPE_PAYOUT_COMPANY_ID: C,
      }),
    ).toThrow(ConfigError);
  });
});

describe('T-0215 Mailgun inbound webhook signing key and inbound domain from the environment (ADR-0099)', () => {
  const secretFiles: Record<string, string> = {
    ...files,
    '/run/secrets/mailgun_signing_key': 'key-new,key-old\n',
  };
  const read = (p: string): string => {
    const v = secretFiles[p];
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  };

  it('SS-PLAT-168 nothing configured: the inbound route stays off (503), never unverified', () => {
    expect(apiOptionsFromEnv(base, read).mailgunInbound).toBeUndefined();
  });

  it('SS-PLAT-168 keys from a file (comma-separated during a roll) with the inbound domain, lower-cased', () => {
    const o = apiOptionsFromEnv(
      {
        ...base,
        LF_MAILGUN_SIGNING_KEY_FILE: '/run/secrets/mailgun_signing_key',
        LF_INBOUND_EMAIL_DOMAIN: 'Inbound.LedgerForce.example',
      },
      read,
    );
    expect(o.mailgunInbound).toEqual({
      signingKeys: ['key-new', 'key-old'],
      inboundDomain: 'inbound.ledgerforce.example',
    });
  });

  it('SS-PLAT-168 a key without a domain, a domain without a key, an empty key or a bad domain is refused at start-up', () => {
    expect(() => apiOptionsFromEnv({ ...base, LF_MAILGUN_SIGNING_KEY: 'k' }, read)).toThrow(
      /LF_INBOUND_EMAIL_DOMAIN/,
    );
    expect(() =>
      apiOptionsFromEnv({ ...base, LF_INBOUND_EMAIL_DOMAIN: 'inbound.example' }, read),
    ).toThrow(/LF_MAILGUN_SIGNING_KEY/);
    expect(() =>
      apiOptionsFromEnv(
        { ...base, LF_MAILGUN_SIGNING_KEY: 'k,', LF_INBOUND_EMAIL_DOMAIN: 'inbound.example' },
        read,
      ),
    ).toThrow(/LF_MAILGUN_SIGNING_KEY/);
    expect(() =>
      apiOptionsFromEnv(
        { ...base, LF_MAILGUN_SIGNING_KEY: 'k', LF_INBOUND_EMAIL_DOMAIN: 'not a domain' },
        read,
      ),
    ).toThrow(/LF_INBOUND_EMAIL_DOMAIN/);
  });
});

describe('SS-PLAT-241 SendGrid Inbound Parse public key and inbound domain from the environment (ADR-0126)', () => {
  const pub = (curve: string) =>
    generateKeyPairSync('ec', { namedCurve: curve })
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64');
  const k1 = pub('P-256');
  const k2 = pub('P-256');
  const read = (p: string): string => {
    if (p === '/run/secrets/sendgrid_key') return `${k1},${k2}\n`;
    const v = files[p];
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  };

  it('SS-PLAT-241 nothing configured: the route stays off (503)', () => {
    expect(apiOptionsFromEnv(base, read).sendgridInbound).toBeUndefined();
  });

  it('SS-PLAT-241 keys from a file (comma-separated during a roll) with the shared inbound domain; Mailgun stays off', () => {
    const o = apiOptionsFromEnv(
      {
        ...base,
        LF_SENDGRID_INBOUND_PUBLIC_KEY_FILE: '/run/secrets/sendgrid_key',
        LF_INBOUND_EMAIL_DOMAIN: 'Inbound.LedgerForce.example',
      },
      read,
    );
    expect(o.sendgridInbound).toEqual({
      publicKeys: [k1, k2],
      inboundDomain: 'inbound.ledgerforce.example',
    });
    expect(o.mailgunInbound).toBeUndefined();
  });

  it('SS-PLAT-241 both providers may share the domain', () => {
    const o = apiOptionsFromEnv(
      {
        ...base,
        LF_MAILGUN_SIGNING_KEY: 'k',
        LF_SENDGRID_INBOUND_PUBLIC_KEY: k1,
        LF_INBOUND_EMAIL_DOMAIN: 'inbound.example',
      },
      read,
    );
    expect(o.mailgunInbound?.inboundDomain).toBe('inbound.example');
    expect(o.sendgridInbound?.inboundDomain).toBe('inbound.example');
  });

  it('SS-PLAT-241 a key without a domain, a non-P-256 key or garbage is refused at start-up', () => {
    expect(() => apiOptionsFromEnv({ ...base, LF_SENDGRID_INBOUND_PUBLIC_KEY: k1 }, read)).toThrow(
      /LF_INBOUND_EMAIL_DOMAIN/,
    );
    for (const bad of [pub('P-384'), 'not-a-key', `${k1},`]) {
      expect(() =>
        apiOptionsFromEnv(
          {
            ...base,
            LF_SENDGRID_INBOUND_PUBLIC_KEY: bad,
            LF_INBOUND_EMAIL_DOMAIN: 'inbound.example',
          },
          read,
        ),
      ).toThrow(/LF_SENDGRID_INBOUND_PUBLIC_KEY/);
    }
    expect(() =>
      apiOptionsFromEnv({ ...base, LF_INBOUND_EMAIL_DOMAIN: 'inbound.example' }, read),
    ).toThrow(/LF_SENDGRID_INBOUND_PUBLIC_KEY/);
  });
});

describe('T-0142 AC-5 security headers and rate limits from the environment (ADR-0054)', () => {
  it('AC-5 production always enables the default limits; no trusted proxy unless configured [T-0142]', () => {
    const o = apiOptionsFromEnv(base, readFile);
    // ADR-0076: the CSRF guard accepts the public origin as Origin when Fetch Metadata is absent.
    expect(o.security).toEqual({
      hsts: false,
      trustProxyHops: 0,
      rateLimits: DEFAULT_RATE_LIMITS,
      publicOrigin: LOCAL,
    });
  });

  it('AC-5 an https public URL turns HSTS on [T-0142]', () => {
    const o = apiOptionsFromEnv(
      { ...base, LF_PUBLIC_URL: 'https://ledger.example.com', LF_OIDC_ISSUER: '' },
      readFile,
    );
    expect(o.security?.hsts).toBe(true);
  });

  it('AC-5 LF_TRUST_PROXY_HOPS is an integer 0–5; anything else is refused at start-up [T-0142]', () => {
    const hops = (v: string): number | undefined =>
      apiOptionsFromEnv({ ...base, LF_TRUST_PROXY_HOPS: v }, readFile).security?.trustProxyHops;
    expect([hops('0'), hops('1'), hops('5')]).toEqual([0, 1, 5]);
    for (const bad of ['6', '-1', 'true', '1.5', ' 1', '']) {
      expect(() => apiOptionsFromEnv({ ...base, LF_TRUST_PROXY_HOPS: bad }, readFile)).toThrow(
        /LF_TRUST_PROXY_HOPS/,
      );
    }
  });
});

describe('T-0216 bills mailbox OAuth client configuration from the environment (ADR-0105)', () => {
  const oauthEnv = {
    ...base,
    LF_MAILBOX_OAUTH_REDIRECT_URI: 'https://books.example/api/setup/bills-mailbox/oauth/callback',
    LF_MAILBOX_OAUTH_GOOGLE_CLIENT_ID: 'g-id',
    LF_MAILBOX_OAUTH_GOOGLE_CLIENT_SECRET: 'g-secret',
  };

  it('SS-PLAT-189 nothing configured: the connect routes stay off (503)', () => {
    expect(apiOptionsFromEnv(base, readFile).mailboxOAuth).toBeUndefined();
  });

  it('SS-PLAT-189 a configured provider and an optional Settings return path', () => {
    const o = apiOptionsFromEnv(
      { ...oauthEnv, LF_MAILBOX_OAUTH_SETTINGS_URL: '/app/settings/bills-mailbox' },
      readFile,
    );
    expect(o.mailboxOAuth).toEqual({
      redirectUri: 'https://books.example/api/setup/bills-mailbox/oauth/callback',
      google: { clientId: 'g-id', clientSecret: 'g-secret' },
      settingsUrl: '/app/settings/bills-mailbox',
    });
  });

  it('SS-PLAT-189 a return path that could leave the site, or a provider without a secret, is refused at start-up', () => {
    for (const bad of ['//evil.example/x', 'http://evil.example/x', 'javascript:alert(1)', 'x']) {
      expect(() =>
        apiOptionsFromEnv({ ...oauthEnv, LF_MAILBOX_OAUTH_SETTINGS_URL: bad }, readFile),
      ).toThrow(/LF_MAILBOX_OAUTH_SETTINGS_URL/);
    }
    expect(() =>
      apiOptionsFromEnv({ ...oauthEnv, LF_MAILBOX_OAUTH_GOOGLE_CLIENT_SECRET: '' }, readFile),
    ).toThrow(/LF_MAILBOX_OAUTH_GOOGLE_CLIENT_SECRET/);
  });
});

describe('T-0237 bills mailbox install switch for private mail servers (ADR-0111 rule 2)', () => {
  it('SS-PLAT-207 off unless LF_MAILBOX_ALLOW_PRIVATE_HOSTS is true; anything else is refused', () => {
    expect(apiOptionsFromEnv(base, readFile).billsMailbox).toEqual({ allowPrivateHosts: false });
    expect(
      apiOptionsFromEnv({ ...base, LF_MAILBOX_ALLOW_PRIVATE_HOSTS: 'false' }, readFile)
        .billsMailbox,
    ).toEqual({ allowPrivateHosts: false });
    expect(
      apiOptionsFromEnv({ ...base, LF_MAILBOX_ALLOW_PRIVATE_HOSTS: 'true' }, readFile).billsMailbox,
    ).toEqual({ allowPrivateHosts: true });
    for (const bad of ['1', 'yes', 'TRUE ', 'on']) {
      expect(() =>
        apiOptionsFromEnv({ ...base, LF_MAILBOX_ALLOW_PRIVATE_HOSTS: bad }, readFile),
      ).toThrow(/LF_MAILBOX_ALLOW_PRIVATE_HOSTS/);
    }
  });
});

describe('SS-PLAT-307 bills-inbox webhook upload limits from the environment (T-0235, RQ-0186 F2, DL-1375)', () => {
  const MiB = 1024 * 1024;
  const mailgunEnv = {
    ...base,
    LF_MAILGUN_SIGNING_KEY: 'k',
    LF_INBOUND_EMAIL_DOMAIN: 'inbound.example',
  };
  const sendgridKey = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .publicKey.export({ type: 'spki', format: 'der' })
    .toString('base64');
  const bothEnv = { ...mailgunEnv, LF_SENDGRID_INBOUND_PUBLIC_KEY: sendgridKey };
  const all = {
    LF_INBOUND_MAX_IN_FLIGHT: '8',
    LF_INBOUND_MAX_PER_CLIENT: '2',
    LF_INBOUND_MAX_BUFFERED_MIB: '128',
    LF_INBOUND_TIMEOUT_MS: '120000',
    LF_INBOUND_FIRST_BYTE_TIMEOUT_MS: '5000',
    LF_INBOUND_MIN_BYTES_PER_SECOND: '32768',
    LF_INBOUND_MIN_RATE_GRACE_MS: '10000',
  };
  const refused = (env: Record<string, string>, name: string): void => {
    let error: unknown;
    try {
      apiOptionsFromEnv(env, readFile);
    } catch (e) {
      error = e;
    }
    expect(error, `${name} in ${JSON.stringify(env)}`).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(name);
  };

  it('SS-PLAT-307 missing or empty (compose passes unset ones as empty): no limits key, the defaults apply unchanged [T-0235]', () => {
    expect(apiOptionsFromEnv(mailgunEnv, readFile).mailgunInbound).toEqual({
      signingKeys: ['k'],
      inboundDomain: 'inbound.example',
    });
    const empty = Object.fromEntries(Object.keys(all).map((k) => [k, '']));
    const o = apiOptionsFromEnv({ ...bothEnv, ...empty }, readFile);
    expect(o.mailgunInbound).not.toHaveProperty('limits');
    expect(o.sendgridInbound).not.toHaveProperty('limits');
    // Empty values with no provider configured are not a limit set alone.
    expect(() => apiOptionsFromEnv({ ...base, ...empty }, readFile)).not.toThrow();
  });

  it('SS-PLAT-307 every variable maps to its limit, and both providers get the one same limits object [T-0235]', () => {
    const o = apiOptionsFromEnv({ ...bothEnv, ...all }, readFile);
    const expected = {
      maxInFlight: 8,
      maxInFlightPerClient: 2,
      maxBufferedBytes: 128 * MiB,
      timeoutMs: 120_000,
      firstByteTimeoutMs: 5_000,
      minBytesPerSecond: 32_768,
      minRateGraceMs: 10_000,
    };
    expect(o.mailgunInbound?.limits).toEqual(expected);
    // One limits source (T-0300): the shared reader starts because both carry the same object.
    expect(o.sendgridInbound?.limits).toBe(o.mailgunInbound?.limits);
    expect(sharedInboundLimits(o.mailgunInbound, o.sendgridInbound)).toEqual(expected);
  });

  it('SS-PLAT-307 only the variables set are overridden; surrounding spaces are ignored [T-0235]', () => {
    const o = apiOptionsFromEnv(
      { ...mailgunEnv, LF_INBOUND_FIRST_BYTE_TIMEOUT_MS: ' 1500 ' },
      readFile,
    );
    expect(o.mailgunInbound?.limits).toEqual({ firstByteTimeoutMs: 1_500 });
  });

  it('SS-PLAT-307 the rate floor is off only with the explicit word off; 0 is refused [T-0235]', () => {
    const o = apiOptionsFromEnv(
      { ...mailgunEnv, LF_INBOUND_MIN_BYTES_PER_SECOND: 'off' },
      readFile,
    );
    expect(o.mailgunInbound?.limits).toEqual({ minBytesPerSecond: 0 });
    refused(
      { ...mailgunEnv, LF_INBOUND_MIN_BYTES_PER_SECOND: '0' },
      'LF_INBOUND_MIN_BYTES_PER_SECOND',
    );
  });

  it('SS-PLAT-307 the bounds are inclusive at both ends [T-0235]', () => {
    const lo = apiOptionsFromEnv(
      {
        ...mailgunEnv,
        LF_INBOUND_MAX_IN_FLIGHT: '1',
        LF_INBOUND_MAX_PER_CLIENT: '1',
        LF_INBOUND_MAX_BUFFERED_MIB: '52',
        LF_INBOUND_TIMEOUT_MS: '5000',
        LF_INBOUND_FIRST_BYTE_TIMEOUT_MS: '1000',
        LF_INBOUND_MIN_BYTES_PER_SECOND: '4096',
        LF_INBOUND_MIN_RATE_GRACE_MS: '1000',
      },
      readFile,
    );
    expect(lo.mailgunInbound?.limits).toMatchObject({ maxInFlight: 1, maxBufferedBytes: 52 * MiB });
    const hi = apiOptionsFromEnv(
      {
        ...mailgunEnv,
        LF_INBOUND_MAX_IN_FLIGHT: '64',
        LF_INBOUND_MAX_PER_CLIENT: '64',
        LF_INBOUND_MAX_BUFFERED_MIB: '1024',
        LF_INBOUND_TIMEOUT_MS: '300000',
        LF_INBOUND_FIRST_BYTE_TIMEOUT_MS: '60000',
        LF_INBOUND_MIN_BYTES_PER_SECOND: '1048576',
        LF_INBOUND_MIN_RATE_GRACE_MS: '60000',
      },
      readFile,
    );
    expect(hi.mailgunInbound?.limits).toMatchObject({ maxInFlight: 64, timeoutMs: 300_000 });
  });

  it('SS-PLAT-307 not a positive integer, or outside its bounds: a ConfigError naming the variable [T-0235]', () => {
    const bad: Record<string, string[]> = {
      LF_INBOUND_MAX_IN_FLIGHT: [
        '0',
        '65',
        '-1',
        '4.5',
        'four',
        '1e2',
        '0x10',
        '+4',
        '99999999999',
      ],
      LF_INBOUND_MAX_PER_CLIENT: ['0', '65', 'x'],
      LF_INBOUND_MAX_BUFFERED_MIB: ['51', '1025', '64MiB'],
      LF_INBOUND_TIMEOUT_MS: ['4999', '300001', '60s'],
      LF_INBOUND_FIRST_BYTE_TIMEOUT_MS: ['999', '60001'],
      LF_INBOUND_MIN_BYTES_PER_SECOND: ['4095', '1048577', 'OFF', 'none'],
      LF_INBOUND_MIN_RATE_GRACE_MS: ['999', '60001'],
    };
    for (const [name, values] of Object.entries(bad)) {
      for (const v of values) refused({ ...mailgunEnv, [name]: v }, name);
    }
  });

  it('SS-PLAT-307 per-client above the effective global cap, or timeouts not inside the whole-body timeout, are refused [T-0235]', () => {
    // Against the default global cap of 4 …
    refused({ ...mailgunEnv, LF_INBOUND_MAX_PER_CLIENT: '5' }, 'LF_INBOUND_MAX_PER_CLIENT');
    // … and against a configured one.
    refused(
      { ...mailgunEnv, LF_INBOUND_MAX_IN_FLIGHT: '2', LF_INBOUND_MAX_PER_CLIENT: '3' },
      'LF_INBOUND_MAX_PER_CLIENT',
    );
    // Grace (default 5 s) and first byte must end before the whole-body timeout.
    refused({ ...mailgunEnv, LF_INBOUND_TIMEOUT_MS: '5000' }, 'LF_INBOUND_MIN_RATE_GRACE_MS');
    refused(
      { ...mailgunEnv, LF_INBOUND_TIMEOUT_MS: '10000', LF_INBOUND_MIN_RATE_GRACE_MS: '10000' },
      'LF_INBOUND_MIN_RATE_GRACE_MS',
    );
    refused(
      {
        ...mailgunEnv,
        LF_INBOUND_TIMEOUT_MS: '10000',
        LF_INBOUND_FIRST_BYTE_TIMEOUT_MS: '10000',
        LF_INBOUND_MIN_RATE_GRACE_MS: '2000',
      },
      'LF_INBOUND_FIRST_BYTE_TIMEOUT_MS',
    );
  });

  it('SS-PLAT-307 a limit set with no inbound provider configured is refused (nothing would use it) [T-0235]', () => {
    refused({ ...base, LF_INBOUND_MAX_IN_FLIGHT: '8' }, 'LF_INBOUND_MAX_IN_FLIGHT');
  });
});

describe('SS-PLAT-313 start-up warns when bills-inbox upload limits are weaker than the defaults (T-0355, DL-1384)', () => {
  const mailgunEnv = {
    ...base,
    LF_MAILGUN_SIGNING_KEY: 'k',
    LF_INBOUND_EMAIL_DOMAIN: 'inbound.example',
  };
  const warning = (env: Record<string, string>): string | undefined =>
    inboundLimitsWarning(apiOptionsFromEnv({ ...mailgunEnv, ...env }, readFile));
  const PREFIX = 'bills-inbox upload limits are weaker than the defaults: ';

  it('SS-PLAT-313 defaults, values equal to the defaults and stricter values: no warning [T-0355]', () => {
    expect(warning({})).toBeUndefined();
    expect(inboundLimitsWarning(apiOptionsFromEnv(base, readFile))).toBeUndefined();
    expect(
      warning({
        LF_INBOUND_MAX_IN_FLIGHT: '4',
        LF_INBOUND_MAX_PER_CLIENT: '1',
        LF_INBOUND_MAX_BUFFERED_MIB: '64',
        LF_INBOUND_TIMEOUT_MS: '60000',
        LF_INBOUND_FIRST_BYTE_TIMEOUT_MS: '3000',
        LF_INBOUND_MIN_BYTES_PER_SECOND: '65536',
        LF_INBOUND_MIN_RATE_GRACE_MS: '5000',
      }),
    ).toBeUndefined();
    expect(
      warning({
        LF_INBOUND_MAX_IN_FLIGHT: '2',
        LF_INBOUND_MAX_BUFFERED_MIB: '52',
        LF_INBOUND_TIMEOUT_MS: '30000',
        LF_INBOUND_FIRST_BYTE_TIMEOUT_MS: '1000',
        LF_INBOUND_MIN_BYTES_PER_SECOND: '131072',
        LF_INBOUND_MIN_RATE_GRACE_MS: '2000',
      }),
    ).toBeUndefined();
  });

  it('SS-PLAT-313 every limit set weaker than its default is named once, with its value and default, in one line [T-0355]', () => {
    const w = warning({
      LF_INBOUND_MAX_IN_FLIGHT: '8',
      LF_INBOUND_MAX_PER_CLIENT: '8',
      LF_INBOUND_MAX_BUFFERED_MIB: '1024',
      LF_INBOUND_TIMEOUT_MS: '120000',
      LF_INBOUND_FIRST_BYTE_TIMEOUT_MS: '5000',
      LF_INBOUND_MIN_BYTES_PER_SECOND: 'off',
      LF_INBOUND_MIN_RATE_GRACE_MS: '10000',
    });
    expect(w).toBe(
      PREFIX +
        'LF_INBOUND_MAX_IN_FLIGHT=8 (default 4), ' +
        'LF_INBOUND_MAX_PER_CLIENT=8 (default 1), ' +
        'LF_INBOUND_MAX_BUFFERED_MIB=1024 (default 64), ' +
        'LF_INBOUND_TIMEOUT_MS=120000 (default 60000), ' +
        'LF_INBOUND_FIRST_BYTE_TIMEOUT_MS=5000 (default 3000), ' +
        'LF_INBOUND_MIN_BYTES_PER_SECOND=off (default 65536), ' +
        'LF_INBOUND_MIN_RATE_GRACE_MS=10000 (default 5000)',
    );
    expect(w).not.toContain('\n');
  });

  it('SS-PLAT-313 a lower rate floor is weaker; a mix names only the weaker limits [T-0355]', () => {
    expect(
      warning({ LF_INBOUND_MAX_IN_FLIGHT: '2', LF_INBOUND_MIN_BYTES_PER_SECOND: '4096' }),
    ).toBe(PREFIX + 'LF_INBOUND_MIN_BYTES_PER_SECOND=4096 (default 65536)');
    expect(warning({ LF_INBOUND_MAX_PER_CLIENT: '3', LF_INBOUND_MAX_IN_FLIGHT: '4' })).toBe(
      PREFIX + 'LF_INBOUND_MAX_PER_CLIENT=3 (default 1)',
    );
  });
});
