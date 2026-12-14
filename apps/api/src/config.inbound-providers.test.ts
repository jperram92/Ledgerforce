/**
 * SS-PLAT-370 / SS-PLAT-371 (api-unit) — Postmark and SES inbound configuration from the
 * environment (T-0224, ADR-0139 rule 1) and optional provider secrets (T-0356, ADR-0139 rule 8):
 * an empty provider secret file (the compose default `secrets/none`) means "not configured", the
 * stack starts as before, and LF_INBOUND_EMAIL_DOMAIN with every provider secret empty is still a
 * start-up error. Credentials are made per run; no value reaches an error message.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { apiOptionsFromEnv } from './config.ts';

const PASSWORD = randomBytes(32).toString('base64url');
const CREDENTIAL = `postmark:${PASSWORD}`;
const SECRET_KEY = randomBytes(30).toString('base64');
const TOPIC = 'arn:aws:sns:ap-southeast-2:123456789012:lf-bills-inbound';

const files: Record<string, string> = {
  '/run/secrets/lf_app_password': 'app-pw\n',
  '/run/secrets/oidc_client_secret': 'client-secret\n',
  '/run/secrets/postmark_inbound_credentials': `${CREDENTIAL}\n`,
  '/run/secrets/ses_inbound_aws_secret_access_key': `${SECRET_KEY}\n`,
  // The compose default for every provider secret: the tracked empty file.
  '/run/secrets/none': '',
};
const read = (p: string): string => {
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
/** What compose passes when the operator enabled nothing (T-0356). */
const composeDefaults = {
  LF_MAILGUN_SIGNING_KEY_FILE: '/run/secrets/none',
  LF_SENDGRID_INBOUND_PUBLIC_KEY_FILE: '/run/secrets/none',
  LF_POSTMARK_INBOUND_CREDENTIALS_FILE: '/run/secrets/none',
  LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY_FILE: '/run/secrets/none',
  LF_INBOUND_EMAIL_DOMAIN: '',
  LF_POSTMARK_INBOUND_ALLOWED_IPS: '',
  LF_SES_INBOUND_TOPIC_ARNS: '',
  LF_SES_INBOUND_S3_BUCKET: '',
  LF_SES_INBOUND_S3_PREFIX: '',
  LF_SES_INBOUND_S3_REGION: '',
  LF_SES_INBOUND_AWS_ACCESS_KEY_ID: '',
  LF_SES_INBOUND_MIN_SIGNATURE_VERSION: '',
};
const sesEnv = {
  LF_SES_INBOUND_TOPIC_ARNS: TOPIC,
  LF_SES_INBOUND_S3_BUCKET: 'lf-bills-inbound',
  LF_SES_INBOUND_AWS_ACCESS_KEY_ID: 'AKIDTESTONLY00000000',
  LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY_FILE: '/run/secrets/ses_inbound_aws_secret_access_key',
  LF_INBOUND_EMAIL_DOMAIN: 'inbound.example',
};

const message = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return 'accepted';
};

describe('SS-PLAT-371 optional inbound provider secrets (T-0356, ADR-0139 rule 8)', () => {
  it('SS-PLAT-371 compose defaults (empty secret files, empty settings): the stack starts, every inbound route off', () => {
    const o = apiOptionsFromEnv({ ...base, ...composeDefaults }, read);
    expect(o.mailgunInbound).toBeUndefined();
    expect(o.sendgridInbound).toBeUndefined();
    expect(o.postmarkInbound).toBeUndefined();
    expect(o.sesInbound).toBeUndefined();
  });

  it('SS-PLAT-371 the inbound domain with every provider secret empty is still refused at start-up', () => {
    expect(
      message(() =>
        apiOptionsFromEnv(
          { ...base, ...composeDefaults, LF_INBOUND_EMAIL_DOMAIN: 'inbound.example' },
          read,
        ),
      ),
    ).toMatch(/required with LF_INBOUND_EMAIL_DOMAIN/);
  });

  it('SS-PLAT-371 one provider enabled through its secret file next to the empty others', () => {
    const o = apiOptionsFromEnv(
      {
        ...base,
        ...composeDefaults,
        LF_POSTMARK_INBOUND_CREDENTIALS_FILE: '/run/secrets/postmark_inbound_credentials',
        LF_INBOUND_EMAIL_DOMAIN: 'Inbound.Example',
      },
      read,
    );
    expect(o.postmarkInbound).toEqual({
      credentials: [CREDENTIAL],
      inboundDomain: 'inbound.example',
    });
    expect(o.mailgunInbound).toBeUndefined();
    expect(o.sesInbound).toBeUndefined();
  });

  it('SS-PLAT-371 a provider secret file that cannot be read is still a start-up error', () => {
    expect(
      message(() =>
        apiOptionsFromEnv(
          { ...base, LF_POSTMARK_INBOUND_CREDENTIALS_FILE: '/run/secrets/missing' },
          read,
        ),
      ),
    ).toMatch(/LF_POSTMARK_INBOUND_CREDENTIALS_FILE names a file that cannot be read/);
  });
});

describe('SS-PLAT-370 Postmark inbound from the environment (ADR-0139 rule 1)', () => {
  it('SS-PLAT-370 credentials (several during a roll) and an optional allow-list', () => {
    const roll = `roll:${randomBytes(32).toString('base64url')}`;
    const o = apiOptionsFromEnv(
      {
        ...base,
        LF_POSTMARK_INBOUND_CREDENTIALS: `${CREDENTIAL},${roll}`,
        LF_POSTMARK_INBOUND_ALLOWED_IPS: '3.134.147.250, 50.31.156.0/24',
        LF_INBOUND_EMAIL_DOMAIN: 'inbound.example',
      },
      read,
    );
    expect(o.postmarkInbound).toEqual({
      credentials: [CREDENTIAL, roll],
      inboundDomain: 'inbound.example',
      allowedSources: '3.134.147.250, 50.31.156.0/24',
    });
  });

  it('SS-PLAT-370 weak credentials, a bad allow-list, a missing domain or an allow-list alone are refused, naming no value', () => {
    const weak = message(() =>
      apiOptionsFromEnv(
        {
          ...base,
          LF_POSTMARK_INBOUND_CREDENTIALS: 'postmark:short',
          LF_INBOUND_EMAIL_DOMAIN: 'inbound.example',
        },
        read,
      ),
    );
    expect(weak).toMatch(/LF_POSTMARK_INBOUND_CREDENTIALS/);
    expect(weak).not.toContain('short');
    expect(
      message(() =>
        apiOptionsFromEnv(
          {
            ...base,
            LF_POSTMARK_INBOUND_CREDENTIALS: CREDENTIAL,
            LF_POSTMARK_INBOUND_ALLOWED_IPS: '10.0.0.0/33',
            LF_INBOUND_EMAIL_DOMAIN: 'inbound.example',
          },
          read,
        ),
      ),
    ).toMatch(/LF_POSTMARK_INBOUND_ALLOWED_IPS/);
    expect(
      message(() =>
        apiOptionsFromEnv({ ...base, LF_POSTMARK_INBOUND_CREDENTIALS: CREDENTIAL }, read),
      ),
    ).toMatch(/LF_INBOUND_EMAIL_DOMAIN is required with LF_POSTMARK_INBOUND_CREDENTIALS/);
    expect(
      message(() =>
        apiOptionsFromEnv({ ...base, LF_POSTMARK_INBOUND_ALLOWED_IPS: '3.134.147.250' }, read),
      ),
    ).toMatch(/LF_POSTMARK_INBOUND_ALLOWED_IPS is set but LF_POSTMARK_INBOUND_CREDENTIALS is not/);
    expect(
      message(() =>
        apiOptionsFromEnv(
          {
            ...base,
            LF_POSTMARK_INBOUND_CREDENTIALS: CREDENTIAL,
            LF_INBOUND_EMAIL_DOMAIN: 'inbound.example',
          },
          read,
        ),
      ),
    ).toBe('accepted');
  });
});

describe('SS-PLAT-369 SES inbound from the environment (ADR-0139 rule 1)', () => {
  it('SS-PLAT-369 topics, bucket, prefix and region (default: the first topic region), key from a file', () => {
    const o = apiOptionsFromEnv({ ...base, ...sesEnv, LF_SES_INBOUND_S3_PREFIX: 'inbound/' }, read);
    expect(o.sesInbound).toEqual({
      topicArns: [TOPIC],
      bucket: 'lf-bills-inbound',
      prefix: 'inbound/',
      region: 'ap-southeast-2',
      accessKeyId: 'AKIDTESTONLY00000000',
      secretAccessKey: SECRET_KEY,
      inboundDomain: 'inbound.example',
    });
    const other = apiOptionsFromEnv(
      { ...base, ...sesEnv, LF_SES_INBOUND_S3_REGION: 'us-east-1' },
      read,
    );
    expect(other.sesInbound?.region).toBe('us-east-1');
    expect(other.sesInbound?.prefix).toBe('');
  });

  it('SS-PLAT-369 any missing or malformed SES setting is refused at start-up, naming the variable and no secret', () => {
    const cases: [Record<string, string>, RegExp][] = [
      [{ LF_SES_INBOUND_TOPIC_ARNS: '' }, /LF_SES_INBOUND_TOPIC_ARNS/],
      [
        { LF_SES_INBOUND_TOPIC_ARNS: 'arn:aws:sqs:ap-southeast-2:123456789012:q' },
        /LF_SES_INBOUND_TOPIC_ARNS/,
      ],
      [{ LF_SES_INBOUND_TOPIC_ARNS: `${TOPIC},` }, /LF_SES_INBOUND_TOPIC_ARNS/],
      [{ LF_SES_INBOUND_S3_BUCKET: '' }, /LF_SES_INBOUND_S3_BUCKET/],
      [{ LF_SES_INBOUND_S3_BUCKET: 'has.dots.bucket' }, /LF_SES_INBOUND_S3_BUCKET/],
      [{ LF_SES_INBOUND_S3_BUCKET: 'UPPER' }, /LF_SES_INBOUND_S3_BUCKET/],
      [{ LF_SES_INBOUND_S3_PREFIX: '../x' }, /LF_SES_INBOUND_S3_PREFIX/],
      [{ LF_SES_INBOUND_S3_REGION: 'nowhere' }, /LF_SES_INBOUND_S3_REGION/],
      [{ LF_SES_INBOUND_AWS_ACCESS_KEY_ID: '' }, /LF_SES_INBOUND_AWS_ACCESS_KEY_ID/],
      [{ LF_SES_INBOUND_AWS_ACCESS_KEY_ID: 'bad id' }, /LF_SES_INBOUND_AWS_ACCESS_KEY_ID/],
      [
        { LF_INBOUND_EMAIL_DOMAIN: '' },
        /LF_INBOUND_EMAIL_DOMAIN is required with LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY/,
      ],
    ];
    for (const [change, expected] of cases) {
      const msg = message(() => apiOptionsFromEnv({ ...base, ...sesEnv, ...change }, read));
      expect(msg, JSON.stringify(change)).toMatch(expected);
      expect(msg).not.toContain(SECRET_KEY);
    }
    // SES settings without the secret key: refused (nothing would use them).
    const { LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY_FILE: _drop, ...noKey } = sesEnv;
    expect(
      message(() => apiOptionsFromEnv({ ...base, ...noKey, LF_INBOUND_EMAIL_DOMAIN: '' }, read)),
    ).toMatch(/LF_SES_INBOUND_\w+ is set but LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY is not/);
  });

  it('SS-PLAT-369 the upload limits apply to every configured provider alike', () => {
    const o = apiOptionsFromEnv(
      {
        ...base,
        ...sesEnv,
        LF_POSTMARK_INBOUND_CREDENTIALS: CREDENTIAL,
        LF_INBOUND_MAX_IN_FLIGHT: '6',
      },
      read,
    );
    expect(o.sesInbound?.limits).toEqual({ maxInFlight: 6 });
    expect(o.postmarkInbound?.limits).toEqual({ maxInFlight: 6 });
  });
});

// T-0416 (security review 1 of T-0224: L-3, L-5).
describe('SS-PLAT-384/385 SES hardening settings (ADR-0139 rule 1 as amended) [T-0416]', () => {
  it('SS-PLAT-384 LF_SES_INBOUND_MIN_SIGNATURE_VERSION=2 refuses SHA-1 notifications; unset keeps 1; anything else stops start-up [T-0416]', () => {
    const two = apiOptionsFromEnv(
      { ...base, ...sesEnv, LF_SES_INBOUND_MIN_SIGNATURE_VERSION: '2' },
      read,
    );
    expect(two.sesInbound?.minSignatureVersion).toBe(2);
    const one = apiOptionsFromEnv(
      { ...base, ...sesEnv, LF_SES_INBOUND_MIN_SIGNATURE_VERSION: '1' },
      read,
    );
    expect(one.sesInbound?.minSignatureVersion).toBeUndefined();
    const unset = apiOptionsFromEnv({ ...base, ...sesEnv }, read);
    expect(unset.sesInbound?.minSignatureVersion).toBeUndefined();
    for (const bad of ['3', '0', 'v2', '2.0']) {
      const msg = message(() =>
        apiOptionsFromEnv({ ...base, ...sesEnv, LF_SES_INBOUND_MIN_SIGNATURE_VERSION: bad }, read),
      );
      expect(msg, bad).toMatch(/LF_SES_INBOUND_MIN_SIGNATURE_VERSION must be 1 or 2/);
    }
    // Set without the SES secret: refused like the other SES settings.
    const { LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY_FILE: _drop, ...noKey } = sesEnv;
    expect(
      message(() =>
        apiOptionsFromEnv(
          {
            ...base,
            ...noKey,
            LF_SES_INBOUND_TOPIC_ARNS: '',
            LF_SES_INBOUND_S3_BUCKET: '',
            LF_SES_INBOUND_AWS_ACCESS_KEY_ID: '',
            LF_INBOUND_EMAIL_DOMAIN: '',
            LF_SES_INBOUND_MIN_SIGNATURE_VERSION: '2',
          },
          read,
        ),
      ),
    ).toMatch(
      /LF_SES_INBOUND_MIN_SIGNATURE_VERSION is set but LF_SES_INBOUND_AWS_SECRET_ACCESS_KEY is not/,
    );
  });

  it('SS-PLAT-385 a non-empty LF_SES_INBOUND_S3_PREFIX must end in / (no prefix-of-a-sibling match) [T-0416]', () => {
    const msg = message(() =>
      apiOptionsFromEnv({ ...base, ...sesEnv, LF_SES_INBOUND_S3_PREFIX: 'inbound' }, read),
    );
    expect(msg).toMatch(/LF_SES_INBOUND_S3_PREFIX must end in \//);
    expect(
      apiOptionsFromEnv({ ...base, ...sesEnv, LF_SES_INBOUND_S3_PREFIX: 'mail/inbound/' }, read)
        .sesInbound?.prefix,
    ).toBe('mail/inbound/');
  });
});
