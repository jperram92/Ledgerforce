/**
 * SS-PLAT-265 (T-0314, security review INFO-B of T-0300, RQ-0215, DL-1280): the token response's
 * `instance_url` is where the connector sends its bearer token, so it must be a Salesforce My
 * Domain (`*.my.salesforce.com`, via `salesforceHref` from @ledgerforce/shared/guards plus the
 * API suffix). Anything else is refused with the permanent `untrusted_instance_url` before the
 * token is returned to any caller. Local fake token endpoint (documented responses, RQ-0024); no
 * Salesforce org is contacted.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildJwtAssertion } from './jwt.ts';
import { trustedInstanceOrigin } from './instance-host.ts';
import { exchangeJwtAssertion, SalesforceAuthError } from './token-client.ts';
import {
  DOCUMENTED,
  startFakeTokenEndpoint,
  type FakeTokenEndpoint,
} from './testing/fake-token-endpoint.ts';
import { generateTestKeyPair, selfSignedCertificate } from './testing/keys.ts';

const AUD = 'https://test.salesforce.com';
const KEY = 'test-consumer-key';
const USER = 'integration@harbour.example';
const TOKEN = '00DTEST000000000!REDACTED-T0314';
const keys = generateTestKeyPair();
const cert = selfSignedCertificate(
  keys,
  new Date(Date.now() - 86_400_000),
  new Date(Date.now() + 365 * 86_400_000),
);
let fake: FakeTokenEndpoint;

const assertion = () =>
  buildJwtAssertion({
    consumerKey: KEY,
    username: USER,
    audience: AUD,
    privateKeyPem: keys.privateKeyPem,
  });

/** The documented success response with another instance_url (RQ-0024 fixture). */
const answerWith = (instanceUrl: string) => {
  fake.override = {
    status: 200,
    body: JSON.stringify({
      ...DOCUMENTED.responses.success?.body,
      access_token: TOKEN,
      instance_url: instanceUrl,
    }),
  };
};

const failure = async (p: Promise<unknown>): Promise<SalesforceAuthError> => {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(SalesforceAuthError);
    return error as SalesforceAuthError;
  }
  throw new Error('expected a SalesforceAuthError');
};

const REFUSED = [
  'https://evil.example',
  'https://harbour.my.salesforce.com.evil.example',
  'https://evilsalesforce.com',
  'https://harbour.lightning.force.com',
  'https://harbour.my.site.com',
  'https://harbour.secure.force.com',
  'https://harbour.force.com',
  'https://na1.salesforce.com',
  'https://salesforce.com',
  'https://my.salesforce.com',
  'https://harbour.my.salesforce.mil',
  'https://harbour.my.sfcrmproducts.cn',
  'https://harbour.my.salesforce.com:8443',
  'https://127.0.0.1',
  'https://harbour.my.salesforce.com.',
];

const ACCEPTED: [string, string][] = [
  ['https://harbour.my.salesforce.com', 'https://harbour.my.salesforce.com'],
  ['https://harbour.my.salesforce.com/', 'https://harbour.my.salesforce.com'],
  [
    'https://harbour--uat.sandbox.my.salesforce.com',
    'https://harbour--uat.sandbox.my.salesforce.com',
  ],
  [
    'https://speed-ruby-1234.scratch.my.salesforce.com',
    'https://speed-ruby-1234.scratch.my.salesforce.com',
  ],
  [
    'https://harbour-dev-ed.develop.my.salesforce.com',
    'https://harbour-dev-ed.develop.my.salesforce.com',
  ],
  ['https://HARBOUR.My.Salesforce.COM', 'https://harbour.my.salesforce.com'],
];

beforeAll(async () => {
  fake = await startFakeTokenEndpoint({
    certificatePem: cert,
    consumerKey: KEY,
    audience: AUD,
    users: { [USER]: { preauthorized: true } },
  });
});

afterAll(async () => {
  await fake.close();
});

describe('SS-PLAT-265 the token goes only to a Salesforce My Domain [T-0314]', () => {
  it('SS-PLAT-265 refuses a token response naming a non-My-Domain instance_url, without the token [T-0314]', async () => {
    for (const url of REFUSED) {
      answerWith(url);
      const e = await failure(exchangeJwtAssertion(fake.http, AUD, assertion()));
      expect(e.code, url).toBe('untrusted_instance_url');
      expect(e.retryable, url).toBe(false);
      expect(e.status, url).toBe(200);
      const text = `${e.message} ${JSON.stringify(e)} ${String(e.stack)}`;
      expect(text, url).not.toContain(TOKEN);
      expect(text, url).not.toContain('REDACTED-T0314');
    }
    // The refused host is named (a hostname, not a secret) so an administrator can act on it.
    answerWith('https://harbour.lightning.force.com');
    const named = await failure(exchangeJwtAssertion(fake.http, AUD, assertion()));
    expect(named.description).toBe('harbour.lightning.force.com');
    expect(named.message).toMatch(/untrusted_instance_url/);
  });

  it('SS-PLAT-265 keeps a syntactically broken instance_url a malformed_response [T-0314]', async () => {
    for (const url of ['http://harbour.my.salesforce.com', 'ftp://x', 'https://', '']) {
      answerWith(url);
      expect((await failure(exchangeJwtAssertion(fake.http, AUD, assertion()))).code, url).toBe(
        'malformed_response',
      );
    }
  });

  it('SS-PLAT-265 accepts production, sandbox, scratch and Developer Edition My Domains as their origin [T-0314]', async () => {
    for (const [url, origin] of ACCEPTED) {
      answerWith(url);
      const grant = await exchangeJwtAssertion(fake.http, AUD, assertion());
      expect(grant.instanceUrl, url).toBe(origin);
      expect(grant.accessToken).toBe(TOKEN);
    }
    // The documented fixture itself passes unchanged.
    fake.override = null;
    const grant = await exchangeJwtAssertion(fake.http, AUD, assertion());
    expect(grant.instanceUrl).toBe(DOCUMENTED.responses.success?.body.instance_url);
  });

  it('SS-PLAT-265 trustedInstanceOrigin builds on salesforceHref and narrows it to My Domain [T-0314]', () => {
    for (const url of REFUSED) expect(trustedInstanceOrigin(url), url).toBeNull();
    for (const [url, origin] of ACCEPTED) expect(trustedInstanceOrigin(url), url).toBe(origin);
    for (const url of [
      'https://harbour.my.salesforce.com/services/data',
      'https://harbour.my.salesforce.com/?x=1',
      'https://harbour.my.salesforce.com/#x',
      'https://user@harbour.my.salesforce.com',
      null,
      undefined,
      '',
    ]) {
      expect(trustedInstanceOrigin(url), String(url)).toBeNull();
    }
  });
});
