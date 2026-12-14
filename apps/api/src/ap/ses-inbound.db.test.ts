/**
 * POST /webhooks/ses/inbound (T-0224, ADR-0139 rules 1, 4, 7; RQ-0242 F4–F7). An SES receipt rule
 * stores a supplier email in S3 and SNS posts a signed `Received` notification. A valid notification
 * for the configured topic fetches the object (SigV4, configured bucket and prefix only) and
 * delivers one inbox item per addressed company; an SNS retry adds nothing; a failing S3 answers
 * 502 (SNS retries) and stores nothing, and the retry then delivers (SS-PLAT-369). A bad signature,
 * an unknown topic, a certificate URL off sns.<region>.amazonaws.com or a stale timestamp is
 * refused before anything is fetched or stored; a SubscriptionConfirmation is confirmed through its
 * pinned SubscribeURL; an action naming another bucket answers 406; unknown recipients answer 406
 * without tenant detail; the shared reader's media type and 1 MiB ceiling and the rate class apply;
 * unconfigured answers 503 (SS-PLAT-369). Real PostgreSQL as lf_app; recorded fixtures only: the
 * certificate, S3 and SNS endpoints are a recorded in-process fake behind the injected fetch.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ensureInboxAddress, inboundAddress, newInboundToken } from '@ledgerforce/ap';
import { MAILGUN_BILL_EML } from '@ledgerforce/ap/testing/mailgun';
import {
  SES_TEST_BUCKET,
  SES_TEST_CERT_URL,
  SES_TEST_PREFIX,
  SES_TEST_REGION,
  SES_TEST_TOPIC,
  sesReceivedMessage,
  snsBody,
  snsNotification,
  snsSubscriptionConfirmation,
  snsTestSigner,
} from '@ledgerforce/ap/testing/ses';
import { withTenant } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const SIGNER = snsTestSigner();
const FORGER = snsTestSigner();
const DOMAIN = 'inbound.ledgerforce.test';
const TENANT_B = randomUUID();
const PATH = '/webhooks/ses/inbound';
const S3_HOST = `${SES_TEST_BUCKET}.s3.${SES_TEST_REGION}.amazonaws.com`;

let f: LedgerFixture;
let api: Api;
let limited: Api;
let unconfigured: Api;
let tight: Api;
let v2only: Api;
let behindProxy: Api;
let companyB = '';
let addrA = '';
let addrB = '';

/** The recorded AWS side: objects in the bucket, request log, and switches for failures. */
const aws = {
  objects: new Map<string, Buffer>(),
  requests: [] as { url: string; authorization: string | null }[],
  s3Down: false,
};
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const authorization = new Headers(init?.headers).get('authorization');
  aws.requests.push({ url: url.href, authorization });
  if (url.href === SES_TEST_CERT_URL) return new Response(SIGNER.certificatePem, { status: 200 });
  if (url.hostname === S3_HOST) {
    if (aws.s3Down) return new Response('<Error><Code>SlowDown</Code></Error>', { status: 503 });
    const body = aws.objects.get(decodeURIComponent(url.pathname.slice(1)));
    if (!authorization?.startsWith('AWS4-HMAC-SHA256 ')) return new Response('', { status: 403 });
    return body
      ? new Response(new Uint8Array(body), { status: 200 })
      : new Response('', { status: 404 });
  }
  if (
    url.hostname === `sns.${SES_TEST_REGION}.amazonaws.com` &&
    url.searchParams.get('Action') === 'ConfirmSubscription'
  ) {
    return new Response('<ConfirmSubscriptionResponse/>', { status: 200 });
  }
  return new Response('', { status: 404 });
}) as typeof fetch;

let seq = 0;
/** Puts a message in the bucket and returns its key. */
function stored_object(raw: Buffer = MAILGUN_BILL_EML): string {
  seq += 1;
  const key = `${SES_TEST_PREFIX}msg-${String(seq)}-${randomUUID().slice(0, 8)}`;
  aws.objects.set(key, raw);
  return key;
}
const variant = (tag: string): Buffer =>
  Buffer.from(MAILGUN_BILL_EML.toString('latin1').replace('<inv-2215@', `<inv-${tag}@`), 'latin1');

async function post(
  target: Api,
  body: Buffer,
  o: { type?: string; contentType?: string; forwardedFor?: string } = {},
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const headers: Record<string, string> = {
    'content-type': o.contentType ?? 'text/plain; charset=UTF-8',
  };
  if (o.forwardedFor) headers['x-forwarded-for'] = o.forwardedFor;
  if (o.type) headers['x-amz-sns-message-type'] = o.type;
  const res = await fetch(`${target.url}${PATH}`, {
    method: 'POST',
    headers,
    body: new Uint8Array(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // non-JSON answers keep json empty
  }
  return { status: res.status, json, text };
}

const notify = (
  recipients: readonly string[],
  key: string,
  o: Parameters<typeof snsNotification>[2] = {},
) => snsBody(snsNotification(SIGNER, sesReceivedMessage({ recipients, objectKey: key }), o));

async function stored(tenant: string) {
  const r = await f.admin.query<{ items: string; receipts: string }>(
    `SELECT (SELECT count(*) FROM app.bill_inbox_item WHERE tenant_id = $1)::text AS items,
            (SELECT count(*) FROM app.inbound_delivery_receipt WHERE tenant_id = $1)::text AS receipts`,
    [tenant],
  );
  return r.rows[0];
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000022402');
  addrA = inboundAddress(
    await f.inTenant((trx) => ensureInboxAddress(trx, { companyId: f.companyId })),
    DOMAIN,
  );
  companyB = await withTenant(f.db, TENANT_B, async (trx) => {
    await trx
      .insertInto('app.tenant')
      .values({ id: TENANT_B, name: 'Other Tenant Pty Ltd' })
      .execute();
    const c = await trx
      .insertInto('app.company')
      .values({ name: 'Other Tenant Pty Ltd', base_currency: 'AUD' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return c.id;
  });
  addrB = inboundAddress(
    await withTenant(f.db, TENANT_B, (trx) => ensureInboxAddress(trx, { companyId: companyB })),
    DOMAIN,
  );
  const sesInbound = {
    topicArns: [SES_TEST_TOPIC],
    bucket: SES_TEST_BUCKET,
    prefix: SES_TEST_PREFIX,
    region: SES_TEST_REGION,
    accessKeyId: 'AKIDTESTONLY00000000',
    secretAccessKey: randomUUID(),
    inboundDomain: DOMAIN,
    fetchFn: fakeFetch,
  };
  api = await createApi({ databaseUrl: f.tdb.url('lf_app'), sesInbound });
  limited = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sesInbound,
    security: {
      rateLimits: { windowMs: 60_000, auth: 100, mutating: 100, webhook: 100, inboundEmail: 2 },
    },
  });
  unconfigured = await createApi({ databaseUrl: f.tdb.url('lf_app') });
  // T-0416: a 4 MiB shared budget (L-2) and a topic that signs with version 2 only (L-3).
  tight = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sesInbound: { ...sesInbound, limits: { maxBufferedBytes: 4 * 1024 * 1024 } },
  });
  // T-0417: behind one trusted proxy, so the test can post from several client addresses; its
  // certificate cache starts cold.
  behindProxy = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sesInbound,
    security: { trustProxyHops: 1 },
  });
  v2only = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sesInbound: { ...sesInbound, minSignatureVersion: 2 },
  });
}, 180_000);

afterAll(async () => {
  for (const a of [api, limited, unconfigured, tight, v2only, behindProxy] as (Api | undefined)[])
    await a?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-369 a signed SES notification fetches the stored message once and delivers one inbox item per company', () => {
  let first: Buffer;

  it('SS-PLAT-369 the S3 object is fetched with SigV4 and lands in the addressed company; the receipt is recorded', async () => {
    const key = stored_object();
    first = notify([addrA], key);
    aws.requests.length = 0;
    const res = await post(api, first, { type: 'Notification' });
    expect([res.status, res.json]).toEqual([200, { received: true, outcome: 'created' }]);
    const s3 = aws.requests.filter((r) => new URL(r.url).hostname === S3_HOST);
    expect(s3.map((r) => r.url)).toEqual([`https://${S3_HOST}/${key}`]);
    expect(s3[0]?.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDTESTONLY00000000\/\d{8}\/ap-southeast-2\/s3\/aws4_request, /,
    );
    const receipts = await f.inTenant((trx) =>
      trx
        .selectFrom('app.inbound_delivery_receipt')
        .select(['provider', 'inbox_item_id'])
        .execute(),
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.provider).toBe('ses');
    expect(receipts[0]?.inbox_item_id).toEqual(expect.any(String));
    expect(await stored(f.tenantId)).toEqual({ items: '1', receipts: '1' });
  });

  it('SS-PLAT-369 the SNS retry of the same notification answers duplicate and stores nothing', async () => {
    const res = await post(api, first);
    expect([res.status, res.json]).toEqual([200, { received: true, outcome: 'duplicate' }]);
    expect(await stored(f.tenantId)).toEqual({ items: '1', receipts: '1' });
  });

  it("SS-PLAT-369 one message to two tenants' addresses delivers once to each", async () => {
    const res = await post(
      api,
      notify([addrA, 'someone@else.example', addrB], stored_object(variant('ses-two'))),
    );
    expect([res.status, res.json]).toEqual([200, { received: true, outcome: 'created' }]);
    expect(await stored(f.tenantId)).toEqual({ items: '2', receipts: '2' });
    expect(await stored(TENANT_B)).toEqual({ items: '1', receipts: '1' });
  });

  it('SS-PLAT-369 S3 unavailable: 502 upstream_unavailable, nothing stored; the SNS retry then delivers', async () => {
    const body = notify([addrA], stored_object(variant('ses-retry')));
    aws.s3Down = true;
    const down = await post(api, body);
    aws.s3Down = false;
    expect([down.status, down.json]).toEqual([502, { error: 'upstream_unavailable' }]);
    expect(await stored(f.tenantId)).toEqual({ items: '2', receipts: '2' });
    const retry = await post(api, body);
    expect([retry.status, retry.json]).toEqual([200, { received: true, outcome: 'created' }]);
    expect(await stored(f.tenantId)).toEqual({ items: '3', receipts: '3' });
  });

  it('SS-PLAT-369 a SubscriptionConfirmation is confirmed through its pinned SubscribeURL', async () => {
    aws.requests.length = 0;
    const res = await post(api, snsBody(snsSubscriptionConfirmation(SIGNER)), {
      type: 'SubscriptionConfirmation',
    });
    expect([res.status, res.json]).toEqual([
      200,
      { received: true, outcome: 'subscription_confirmed' },
    ]);
    const confirm = aws.requests.filter((r) => r.url.includes('Action=ConfirmSubscription'));
    expect(confirm).toHaveLength(1);
    expect(new URL(confirm[0]?.url ?? '').searchParams.get('TopicArn')).toBe(SES_TEST_TOPIC);
  });
});

describe('SS-PLAT-369 forged, foreign, stale or misdirected notifications are refused before anything is fetched or stored', () => {
  let before: Awaited<ReturnType<typeof stored>>[] = [];
  const unchanged = async () =>
    expect([await stored(f.tenantId), await stored(TENANT_B)]).toEqual(before);
  const s3Fetches = () => aws.requests.filter((r) => new URL(r.url).hostname === S3_HOST).length;

  beforeAll(async () => {
    before = [await stored(f.tenantId), await stored(TENANT_B)];
  });

  it('SS-PLAT-369 a forged signature, an unknown topic, a foreign certificate URL or a stale timestamp: 401, no S3 fetch', async () => {
    const key = stored_object(variant('ses-forged'));
    const msg = sesReceivedMessage({ recipients: [addrA], objectKey: key });
    const now = Math.floor(Date.now() / 1000);
    const other = SES_TEST_TOPIC.replace('lf-bills-inbound', 'someone-else');
    const cases: [Buffer, string][] = [
      [snsBody(snsNotification(FORGER, msg)), 'bad_signature'],
      [
        snsBody(
          snsNotification(
            SIGNER,
            sesReceivedMessage({ recipients: [addrA], objectKey: key, topicArn: other }),
            { topicArn: other },
          ),
        ),
        'bad_signature',
      ],
      [
        snsBody(
          snsNotification(SIGNER, msg, { certUrl: SES_TEST_CERT_URL.replace('sns.', 'sns.evil.') }),
        ),
        'bad_signature',
      ],
      [snsBody(snsNotification(SIGNER, msg, { timestampSeconds: now - 4_000 })), 'stale_timestamp'],
    ];
    aws.requests.length = 0;
    for (const [body, error] of cases) {
      const res = await post(api, body);
      expect([res.status, res.json]).toEqual([401, { error }]);
    }
    expect(s3Fetches()).toBe(0);
    expect(aws.requests.every((r) => r.url === SES_TEST_CERT_URL)).toBe(true);
    await unchanged();
  });

  it('SS-PLAT-369 a signed notification whose action names another bucket: 406 misconfigured_route, no fetch', async () => {
    aws.requests.length = 0;
    const res = await post(
      api,
      snsBody(
        snsNotification(
          SIGNER,
          sesReceivedMessage({
            recipients: [addrA],
            objectKey: `${SES_TEST_PREFIX}x`,
            bucket: 'attacker-bucket',
          }),
        ),
      ),
    );
    expect([res.status, res.json]).toEqual([406, { error: 'misconfigured_route' }]);
    expect(s3Fetches()).toBe(0);
    await unchanged();
  });

  it('SS-PLAT-369 unknown or foreign recipients: the same 406 unknown_recipient, no fetch', async () => {
    aws.requests.length = 0;
    const answers = new Set<string>();
    for (const r of [
      inboundAddress(newInboundToken(), DOMAIN),
      addrA.replace(DOMAIN, 'elsewhere.example'),
    ]) {
      const res = await post(api, notify([r], stored_object(variant('ses-unknown'))));
      expect(res.status).toBe(406);
      answers.add(res.text);
    }
    expect([...answers]).toEqual([JSON.stringify({ error: 'unknown_recipient' })]);
    expect(s3Fetches()).toBe(0);
    await unchanged();
  });

  it('SS-PLAT-369 a type header that disagrees with the body, a form body or more than 1 MiB is refused', async () => {
    const body = notify([addrA], stored_object(variant('ses-shape')));
    const mismatch = await post(api, body, { type: 'SubscriptionConfirmation' });
    expect([mismatch.status, mismatch.json]).toEqual([400, { error: 'malformed_payload' }]);
    expect((await post(api, body, { contentType: 'multipart/form-data; boundary=x' })).status).toBe(
      415,
    );
    expect((await post(api, Buffer.alloc(1024 * 1024 + 1, 0x20))).status).toBe(413);
    await unchanged();
  });
});

describe('SS-PLAT-369 configuration and shared bounds', () => {
  it('SS-PLAT-369 unconfigured: 503', async () => {
    const res = await post(unconfigured, notify([addrA], stored_object()));
    expect([res.status, res.json]).toEqual([503, { error: 'inbound_webhook_not_configured' }]);
  });

  it('SS-PLAT-369 the inbound_email rate class applies', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await post(limited, Buffer.from('{}'))).status);
    expect(statuses).toEqual([400, 400, 429]);
  });
});

// T-0416 (security review 1 of T-0224: L-1, L-2, L-3; ADR-0139 rule 4 as amended).
describe('SS-PLAT-383 a repeat notification is answered from the receipt without an S3 GET; S3 bytes share the reader budget [T-0416]', () => {
  const s3Gets = () => aws.requests.filter((r) => new URL(r.url).hostname === S3_HOST).length;

  it('SS-PLAT-383 an SNS retry or replay of a delivered notification answers duplicate with no S3 request [T-0416]', async () => {
    const body = notify([addrA, addrB], stored_object(variant('ses-l1')));
    const first = await post(api, body);
    expect([first.status, first.json]).toEqual([200, { received: true, outcome: 'created' }]);
    const before = [await stored(f.tenantId), await stored(TENANT_B)];
    aws.requests.length = 0;
    const again = await post(api, body);
    expect([again.status, again.json]).toEqual([200, { received: true, outcome: 'duplicate' }]);
    expect(s3Gets()).toBe(0);
    expect([await stored(f.tenantId), await stored(TENANT_B)]).toEqual(before);
  });

  it('SS-PLAT-383 a new recipient on a known object still fetches (only fully delivered notifications skip S3) [T-0416]', async () => {
    const key = stored_object(variant('ses-l1-partial'));
    const one = await post(api, notify([addrA], key));
    expect(one.json).toEqual({ received: true, outcome: 'created' });
    aws.requests.length = 0;
    const both = await post(api, notify([addrA, addrB], key));
    expect([both.status, both.json]).toEqual([200, { received: true, outcome: 'created' }]);
    expect(s3Gets()).toBe(1);
  });

  it('SS-PLAT-383 an object larger than the free shared budget answers 503 inbound_busy (SNS retries) and stores nothing [T-0416]', async () => {
    const big = Buffer.concat([variant('ses-l2'), Buffer.alloc(5 * 1024 * 1024, 0x20)]);
    const before = await stored(f.tenantId);
    const res = await post(tight, notify([addrA], stored_object(big)));
    expect([res.status, res.json]).toEqual([503, { error: 'inbound_busy' }]);
    expect(await stored(f.tenantId)).toEqual(before);
    // A small message on the same API still lands: nothing stayed reserved.
    const ok = await post(tight, notify([addrA], stored_object(variant('ses-l2-ok'))));
    expect([ok.status, ok.json]).toEqual([200, { received: true, outcome: 'created' }]);
  });
});

describe('SS-PLAT-384 with LF_SES_INBOUND_MIN_SIGNATURE_VERSION=2 a SHA-1 notification is refused before anything is fetched [T-0416]', () => {
  it('SS-PLAT-384 version 1: 401 bad_signature, no certificate or S3 request; version 2 delivers [T-0416]', async () => {
    const key = stored_object(variant('ses-l3'));
    aws.requests.length = 0;
    const v1 = await post(v2only, notify([addrA], key, { version: '1' }));
    expect([v1.status, v1.json]).toEqual([401, { error: 'bad_signature' }]);
    expect(aws.requests).toEqual([]);
    const v2 = await post(v2only, notify([addrA], key, { version: '2' }));
    expect([v2.status, v2.json]).toEqual([200, { received: true, outcome: 'created' }]);
  });
});

// T-0417 (T-0416 security re-review N-1): the certificate budget is per client address.
describe('SS-PLAT-390 a flood of forged certificate names from one address does not stop SES intake [T-0417]', () => {
  it('SS-PLAT-390 20 forged notifications from one client, then SNS delivers a real one from its own address: 200 created [T-0417]', async () => {
    const forgedCertUrl = (i: number) =>
      SES_TEST_CERT_URL.replace(/[0-9a-f]{32}\.pem$/, `${i.toString(16).padStart(32, 'e')}.pem`);
    aws.requests.length = 0;
    for (let i = 0; i < 20; i++) {
      const forged = snsBody(
        snsNotification(
          FORGER,
          sesReceivedMessage({
            recipients: [addrA],
            objectKey: `${SES_TEST_PREFIX}forged-${String(i)}`,
          }),
          { certUrl: forgedCertUrl(i) },
        ),
      );
      const res = await post(behindProxy, forged, { forwardedFor: '203.0.113.66' });
      expect(res.status).toBe(502);
    }
    // The flooding address caused at most its own small budget of outbound requests.
    expect(aws.requests.length).toBeLessThanOrEqual(2);
    const real = await post(behindProxy, notify([addrA], stored_object(variant('ses-n1'))), {
      forwardedFor: '54.240.197.10',
    });
    expect([real.status, real.json]).toEqual([200, { received: true, outcome: 'created' }]);
  });
});
