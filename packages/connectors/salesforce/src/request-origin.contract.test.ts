/**
 * SS-PLAT-283, SS-PLAT-284 (T-0321; T-0314 security review LOW-1 and INFO-1; RQ-0218; DL-1315,
 * DL-1317): every function that sends the bearer token takes only a checked origin.
 *
 * - `restGet` (polling), `sendCollection` (write-back) and `pubSubMetadata` (Pub/Sub) take a
 *   `TrustedInstanceOrigin`, which only `trustedInstanceOrigin()` (and so `getAccessToken` /
 *   `exchangeJwtAssertion`) produces. A plain string is a compile error (`@ts-expect-error` below, DL-1315:
 *   if the brand is ever removed, the directive is unused and `pnpm typecheck` fails).
 * - At run time (a cast, plain JavaScript) they re-check and refuse with `untrusted_instance_url`
 *   before any request leaves.
 * - `createPubSubClient` accepts only the documented Pub/Sub API hosts and ports
 *   (fixtures/documented/pubsub-endpoints.json) or the loopback fake server.
 *
 * Local fakes over documented responses (RQ-0024, RQ-0040, RQ-0103); no Salesforce org is contacted.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import { SalesforceConfigError, buildJwtAssertion } from './jwt.ts';
import { trustedInstanceOrigin, type TrustedInstanceOrigin } from './instance-host.ts';
import { exchangeJwtAssertion, SalesforceAuthError } from './token-client.ts';
import { queryAllPages, restGet, type HttpGet, type QuerySession } from './polling/query-client.ts';
import { deltaSoql } from './polling/delta.ts';
import { planBatches } from './writeback/batch.ts';
import { sendCollection, type HttpRequest, type RestSession } from './writeback/collections.ts';
import {
  createPubSubClient,
  PUBSUB_ENDPOINT_HOSTS,
  pubSubMetadata,
  type PubSubAuth,
} from './pubsub/client.ts';
import type { AccessToken, SalesforceConnectionView } from './connection-store.ts';
import { startFakeTokenEndpoint, type FakeTokenEndpoint } from './testing/fake-token-endpoint.ts';
import {
  startFakeSalesforceQuery,
  type FakeSalesforceQuery,
} from './testing/fake-salesforce-query.ts';
import {
  startFakeSalesforceRest,
  type FakeSalesforceRest,
} from './testing/fake-salesforce-rest.ts';
import { generateTestKeyPair, selfSignedCertificate } from './testing/keys.ts';

const DOCUMENTED_PUBSUB = JSON.parse(
  readFileSync(new URL('../fixtures/documented/pubsub-endpoints.json', import.meta.url), 'utf8'),
) as { ports: number[]; hosts: Record<string, string> };

const AUD = 'https://test.salesforce.com';
const KEY = 'test-consumer-key';
const USER = 'integration@harbour.example';
const INSTANCE = 'https://harbour-dev-ed.develop.my.salesforce.com';
const TOKEN = '00DTEST000000000!REDACTED-T0321';
const keys = generateTestKeyPair();
const cert = selfSignedCertificate(
  keys,
  new Date(Date.now() - 86_400_000),
  new Date(Date.now() + 365 * 86_400_000),
);

/** Origins a stale row, a cast or plain JavaScript could hand the sinks. */
const UNCHECKED = [
  'https://attacker.example',
  'https://harbour.my.salesforce.com.evil.example',
  'https://harbour.lightning.force.com',
  'https://na1.salesforce.com',
  'https://harbour.my.salesforce.com:8443',
  'https://harbour.my.salesforce.com/',
  'https://HARBOUR.my.salesforce.com',
  'https://harbour.my.salesforce.com/services',
  'http://harbour.my.salesforce.com',
  '',
];

let tokens: FakeTokenEndpoint;
let rest: FakeSalesforceRest;
let query: FakeSalesforceQuery;
let checked: TrustedInstanceOrigin;

/** A sink spy: records every request and answers nothing useful. */
const spy = () => {
  const urls: string[] = [];
  const get: HttpGet = (url) => {
    urls.push(url);
    return Promise.resolve({ status: 200, header: () => null, text: () => Promise.resolve('{}') });
  };
  const patch: HttpRequest = (url) => {
    urls.push(url);
    return Promise.resolve({ status: 200, header: () => null, text: () => Promise.resolve('[]') });
  };
  return { urls, get, patch };
};

const refusal = async (p: Promise<unknown>): Promise<SalesforceAuthError> => {
  const e = await p.then(
    () => null,
    (error: unknown) => error,
  );
  expect(e).toBeInstanceOf(SalesforceAuthError);
  return e as SalesforceAuthError;
};

const oneRecord = () =>
  planBatches([
    {
      op: 'upsert',
      sobject: 'LF_Invoice__c',
      externalIdField: 'LF_Id__c',
      key: '01900000-0000-7000-8000-000000321001',
      fields: { Name: 'INV-000321' },
    },
  ]);

beforeAll(async () => {
  tokens = await startFakeTokenEndpoint({
    certificatePem: cert,
    consumerKey: KEY,
    audience: AUD,
    users: { [USER]: { preauthorized: true } },
  });
  tokens.override = {
    status: 200,
    body: JSON.stringify({ access_token: TOKEN, instance_url: INSTANCE, token_type: 'Bearer' }),
  };
  // The only way to an origin outside instance-host.ts: the checked token grant.
  const grant = await exchangeJwtAssertion(
    tokens.http,
    AUD,
    buildJwtAssertion({
      consumerKey: KEY,
      username: USER,
      audience: AUD,
      privateKeyPem: keys.privateKeyPem,
    }),
  );
  checked = grant.instanceUrl;
  rest = await startFakeSalesforceRest({ instanceUrl: INSTANCE, acceptToken: (t) => t === TOKEN });
  query = await startFakeSalesforceQuery({
    instanceUrl: INSTANCE,
    acceptToken: (t) => t === TOKEN,
  });
  query.define('Account', ['Name']);
});

afterAll(async () => {
  await tokens.close();
  await rest.close();
  await query.close();
});

describe('SS-PLAT-283 the REST request functions take only a checked origin [T-0321]', () => {
  it('SS-PLAT-283 types: a plain string is not a TrustedInstanceOrigin; the token grant, getAccessToken and the view carry one [T-0321]', () => {
    const s = spy();
    // @ts-expect-error a raw stored URL is refused by the compiler (QuerySession) (DL-1315)
    const q: QuerySession = { http: s.get, instanceUrl: INSTANCE, accessToken: TOKEN };
    // @ts-expect-error a raw stored URL is refused by the compiler (RestSession) (DL-1315)
    const r: RestSession = { http: s.patch, instanceUrl: INSTANCE, accessToken: TOKEN };
    // @ts-expect-error a raw stored URL is refused by the compiler (PubSubAuth) (DL-1315)
    const p: PubSubAuth = { accessToken: TOKEN, instanceUrl: INSTANCE, tenantId: '00DTEST' };
    // @ts-expect-error a nullable view field must be narrowed before use (DL-1315)
    const v: TrustedInstanceOrigin = null as SalesforceConnectionView['instanceUrl'];
    expect([q, r, p, v]).toHaveLength(4);
    expectTypeOf<AccessToken['instanceUrl']>().toEqualTypeOf<TrustedInstanceOrigin>();
    expectTypeOf<
      SalesforceConnectionView['instanceUrl']
    >().toEqualTypeOf<TrustedInstanceOrigin | null>();
    expectTypeOf(trustedInstanceOrigin).returns.toEqualTypeOf<TrustedInstanceOrigin | null>();
    expectTypeOf<TrustedInstanceOrigin>().toExtend<string>();
    expect(checked).toBe(INSTANCE);
  });

  it('SS-PLAT-283 restGet refuses an unchecked origin before sending anything [T-0321]', async () => {
    for (const origin of UNCHECKED) {
      const s = spy();
      const session = { http: s.get, instanceUrl: origin as never, accessToken: TOKEN };
      const e = await refusal(restGet(session, '/services/data/v67.0/limits'));
      expect(e.code, origin).toBe('untrusted_instance_url');
      expect(e.retryable, origin).toBe(false);
      expect(`${e.message} ${JSON.stringify(e)}`, origin).not.toContain(TOKEN);
      expect(s.urls, origin).toEqual([]);
    }
  });

  it('SS-PLAT-283 sendCollection refuses an unchecked origin before sending anything [T-0321]', async () => {
    const [request] = oneRecord();
    if (!request) throw new Error('planBatches returned no request');
    for (const origin of UNCHECKED) {
      const s = spy();
      const session = { http: s.patch, instanceUrl: origin as never, accessToken: TOKEN };
      const e = await refusal(sendCollection(session, request));
      expect(e.code, origin).toBe('untrusted_instance_url');
      expect(s.urls, origin).toEqual([]);
    }
  });

  it('SS-PLAT-283 a path cannot move a checked origin to another host [T-0321]', async () => {
    const s = spy();
    const session: QuerySession = { http: s.get, instanceUrl: checked, accessToken: TOKEN };
    for (const path of ['@attacker.example/x', '.attacker.example/x', ':8443/x', '']) {
      const e = await refusal(restGet(session, path));
      expect(e.code, path).toBe('untrusted_instance_url');
    }
    expect(s.urls).toEqual([]);
  });

  it('SS-PLAT-283 positive control: the checked origin from the token grant reaches the documented query and collections fakes [T-0321]', async () => {
    const pages: unknown[] = [];
    for await (const page of queryAllPages(
      { http: query.http, instanceUrl: checked, accessToken: TOKEN },
      deltaSoql('Account', ['Name'], new Date('2026-12-01T00:00:00Z')),
    ))
      pages.push(page);
    expect(pages).toEqual([[]]);
    const [request] = oneRecord();
    if (!request) throw new Error('planBatches returned no request');
    const results = await sendCollection(
      { http: rest.http, instanceUrl: checked, accessToken: TOKEN },
      request,
    );
    expect(results).toHaveLength(1);
    expect(results[0]?.success).toBe(true);
    expect(rest.requests).toHaveLength(1);
  });
});

describe('SS-PLAT-284 the Pub/Sub client sends the token only to Salesforce [T-0321]', () => {
  it('SS-PLAT-284 pubSubMetadata refuses an unchecked instance URL [T-0321]', () => {
    for (const origin of UNCHECKED) {
      let error: unknown = null;
      try {
        pubSubMetadata({ accessToken: TOKEN, instanceUrl: origin as never, tenantId: '00DTEST' });
      } catch (e) {
        error = e;
      }
      expect(error, origin).toBeInstanceOf(SalesforceAuthError);
      expect(error, origin).toMatchObject({ code: 'untrusted_instance_url' });
    }
    const m = pubSubMetadata({ accessToken: TOKEN, instanceUrl: checked, tenantId: '00DTEST' });
    expect(m.get('instanceurl')).toEqual([INSTANCE]);
  });

  it('SS-PLAT-284 createPubSubClient refuses an endpoint that is not a documented Pub/Sub API host [T-0321]', () => {
    for (const endpoint of [
      'attacker.example:7443',
      'api.pubsub.salesforce.com.attacker.example:7443',
      'pubsub.salesforce.com:7443',
      'evil.api.pubsub.salesforce.com:7443',
      'harbour.my.salesforce.com:443',
      'api.pubsub.salesforce.com:8443',
      'api.pubsub.salesforce.com:',
      'api.pubsub.salesforce.com',
      'dns:///api.pubsub.salesforce.com:7443',
      'https://api.pubsub.salesforce.com:7443',
      'api.pubsub.salesforce.com:7443/x',
      '10.0.0.5:7443',
      '',
    ]) {
      expect(() => createPubSubClient(endpoint), endpoint).toThrow(SalesforceConfigError);
    }
    // Plaintext stays loopback-only.
    expect(() => createPubSubClient('api.pubsub.salesforce.com:7443', { insecure: true })).toThrow(
      /loopback/,
    );
  });

  it('SS-PLAT-284 createPubSubClient accepts every documented host and port, and the loopback fake [T-0321]', () => {
    expect([...PUBSUB_ENDPOINT_HOSTS].sort()).toEqual(
      Object.values(DOCUMENTED_PUBSUB.hosts).sort(),
    );
    const accepted: string[] = [];
    for (const host of Object.values(DOCUMENTED_PUBSUB.hosts))
      for (const port of DOCUMENTED_PUBSUB.ports) accepted.push(`${host}:${String(port)}`);
    accepted.push(
      'API.PubSub.Salesforce.com:7443',
      '127.0.0.1:50051',
      'localhost:50051',
      '[::1]:50051',
    );
    for (const endpoint of accepted) {
      const client = createPubSubClient(endpoint); // lazy channel: nothing is contacted
      client.close();
    }
    createPubSubClient('127.0.0.1:50051', { insecure: true }).close();
    expect(accepted).toHaveLength(8);
  });
});
