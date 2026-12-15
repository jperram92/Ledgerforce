/**
 * AWS SES (S3 action) + SNS primitives (T-0224, ADR-0139 rule 4, RQ-0242 F4–F6, X2): the SNS
 * string to sign, SignatureVersion 1 and 2 with a run-time certificate, the pinned topic and
 * certificate URL (nothing fetched for an unknown topic), CR/LF injection, the timestamp window,
 * SubscribeURL pinning, the certificate fetcher's bounds, and the SES notification checks. Pure;
 * certificate fetches are injected.
 */
import { X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InboundWebhookError } from './inbound-webhook.ts';
import {
  parseSnsMessage,
  sesReceipt,
  SES_MAX_AGE_SECONDS,
  certificateBudget,
  certificateBudgetKey,
  snsCertificateFetcher,
  snsStringToSign,
  snsSubscribeUrl,
  verifySnsMessage,
  type CertificateBudget,
  type SnsMessage,
} from './ses-inbound.ts';
import {
  SES_TEST_BUCKET,
  SES_TEST_CERT_URL,
  SES_TEST_PREFIX,
  SES_TEST_REGION,
  SES_TEST_TOPIC,
  sesReceivedMessage,
  snsBody,
  snsNotification,
  snsSign,
  snsSubscriptionConfirmation,
  snsTestSigner,
} from './testing/ses-sns.ts';

const SIGNER = snsTestSigner();
const OTHER_SIGNER = snsTestSigner();
const NOW = Math.floor(Date.parse('2026-12-13T01:02:03Z') / 1000);
const CERT = new X509Certificate(SIGNER.certificatePem);

const reasonOf = async (p: Promise<unknown> | (() => unknown)): Promise<string> => {
  try {
    await (typeof p === 'function' ? p() : p);
    return 'accepted';
  } catch (e) {
    if (e instanceof InboundWebhookError) return e.reason;
    throw e;
  }
};

function verifier(cert: X509Certificate = CERT) {
  const fetched: string[] = [];
  return {
    fetched,
    run: (m: Record<string, string>, now = NOW, topics: readonly string[] = [SES_TEST_TOPIC]) =>
      reasonOf(
        verifySnsMessage(parseSnsMessage(snsBody(m)), {
          topicArns: topics,
          certificate: async (url) => {
            fetched.push(url);
            return cert;
          },
          nowSeconds: now,
        }),
      ),
  };
}

const message = sesReceivedMessage({
  recipients: ['bills-abc@in.example'],
  objectKey: `${SES_TEST_PREFIX}m-1`,
});

describe('SNS string to sign (RQ-0242 F4, S5)', () => {
  it('Notification: Message, MessageId, Subject only if present, Timestamp, TopicArn, Type', () => {
    const m = {
      Type: 'Notification',
      MessageId: 'id-1',
      TopicArn: 'arn:t',
      Message: 'hello',
      Timestamp: '2026-12-13T01:02:03.000Z',
    } as SnsMessage;
    expect(snsStringToSign(m)).toBe(
      'Message\nhello\nMessageId\nid-1\nTimestamp\n2026-12-13T01:02:03.000Z\nTopicArn\narn:t\nType\nNotification\n',
    );
    expect(snsStringToSign({ ...m, Subject: 'S' })).toBe(
      'Message\nhello\nMessageId\nid-1\nSubject\nS\nTimestamp\n2026-12-13T01:02:03.000Z\nTopicArn\narn:t\nType\nNotification\n',
    );
  });

  it('SubscriptionConfirmation: Message, MessageId, SubscribeURL, Timestamp, Token, TopicArn, Type', () => {
    const m = {
      Type: 'SubscriptionConfirmation',
      MessageId: 'id-2',
      TopicArn: 'arn:t',
      Message: 'm',
      Timestamp: 't',
      Token: 'tok',
      SubscribeURL: 'u',
    } as SnsMessage;
    expect(snsStringToSign(m)).toBe(
      'Message\nm\nMessageId\nid-2\nSubscribeURL\nu\nTimestamp\nt\nToken\ntok\nTopicArn\narn:t\nType\nSubscriptionConfirmation\n',
    );
  });
});

describe('parseSnsMessage', () => {
  it('refuses non-JSON, non-objects, non-string fields, unknown types and a type-header mismatch', async () => {
    const bad = (b: string, h?: string) => reasonOf(() => parseSnsMessage(Buffer.from(b), h));
    expect(await bad('nope')).toBe('malformed_payload');
    expect(await bad('[]')).toBe('malformed_payload');
    expect(await bad(JSON.stringify({ Type: 'Notification', Message: 7 }))).toBe(
      'malformed_payload',
    );
    expect(await bad(JSON.stringify({ Type: 'Other' }))).toBe('malformed_payload');
    const ok = snsBody(snsNotification(SIGNER, message, { timestampSeconds: NOW }));
    expect(await reasonOf(() => parseSnsMessage(ok, 'Notification'))).toBe('accepted');
    expect(await reasonOf(() => parseSnsMessage(ok, 'SubscriptionConfirmation'))).toBe(
      'malformed_payload',
    );
  });
});

describe('verifySnsMessage (ADR-0139 rule 4)', () => {
  it('SignatureVersion 2 and 1 verify with the certificate from the pinned URL', async () => {
    for (const version of ['1', '2'] as const) {
      const v = verifier();
      expect(
        await v.run(snsNotification(SIGNER, message, { timestampSeconds: NOW, version })),
      ).toBe('accepted');
      expect(v.fetched).toEqual([SES_TEST_CERT_URL]);
    }
    const sub = verifier();
    expect(await sub.run(snsSubscriptionConfirmation(SIGNER, { timestampSeconds: NOW }))).toBe(
      'accepted',
    );
    expect(
      await verifier().run(
        snsNotification(SIGNER, message, { timestampSeconds: NOW, subject: 'Amazon SES' }),
      ),
    ).toBe('accepted');
  });

  it('a changed field, another key or a malformed signature is bad_signature', async () => {
    const m = snsNotification(SIGNER, message, { timestampSeconds: NOW });
    const v = verifier();
    expect(await v.run({ ...m, Message: message.replace('m-1', 'm-2') })).toBe('bad_signature');
    expect(await v.run({ ...m, MessageId: 'other' })).toBe('bad_signature');
    expect(await v.run({ ...m, Subject: 'added' })).toBe('bad_signature');
    expect(await v.run({ ...m, Signature: 'not base64 !' })).toBe('bad_signature');
    expect(await v.run({ ...m, SignatureVersion: '3' })).toBe('bad_signature');
    expect(await v.run({ ...m, SignatureVersion: '1' })).toBe('bad_signature');
    expect(await v.run(snsNotification(OTHER_SIGNER, message, { timestampSeconds: NOW }))).toBe(
      'bad_signature',
    );
  });

  it('an unknown topic is refused before any certificate is fetched', async () => {
    const v = verifier();
    const other = SES_TEST_TOPIC.replace('lf-bills-inbound', 'someone-else');
    expect(
      await v.run(snsNotification(SIGNER, message, { timestampSeconds: NOW, topicArn: other })),
    ).toBe('bad_signature');
    expect(v.fetched).toEqual([]);
  });

  it('a certificate URL off sns.<topic region>.amazonaws.com is refused, nothing fetched', async () => {
    const good = new URL(SES_TEST_CERT_URL);
    const path = good.pathname;
    for (const url of [
      `https://sns.us-east-1.amazonaws.com${path}`,
      `https://sns.${SES_TEST_REGION}.amazonaws.com.evil.example${path}`,
      `https://evil.example/sns.${SES_TEST_REGION}.amazonaws.com${path}`,
      `http://sns.${SES_TEST_REGION}.amazonaws.com${path}`,
      `https://sns.${SES_TEST_REGION}.amazonaws.com:8443${path}`,
      `https://user@sns.${SES_TEST_REGION}.amazonaws.com${path}`,
      `https://sns.${SES_TEST_REGION}.amazonaws.com${path}?x=1`,
      `https://sns.${SES_TEST_REGION}.amazonaws.com${path}#f`,
      `https://sns.${SES_TEST_REGION}.amazonaws.com/other.pem`,
      `https://sns.${SES_TEST_REGION}.amazonaws.com/a/../SimpleNotificationService-0123.pem`,
      `https://s3.${SES_TEST_REGION}.amazonaws.com${path}`,
      'not a url',
    ]) {
      const v = verifier();
      expect(
        await v.run(snsNotification(SIGNER, message, { timestampSeconds: NOW, certUrl: url })),
        url,
      ).toBe('bad_signature');
      expect(v.fetched, url).toEqual([]);
    }
  });

  it('CR or LF inside a signed value other than Message/Subject is refused', async () => {
    const m = snsSign(SIGNER, {
      Type: 'Notification',
      MessageId: 'id\nTimestamp',
      TopicArn: SES_TEST_TOPIC,
      Message: message,
      Timestamp: new Date(NOW * 1000).toISOString(),
    });
    expect(await verifier().run(m)).toBe('bad_signature');
  });

  it('a certificate outside its validity or without an RSA key is refused', async () => {
    const expired = snsTestSigner(
      new Date('2020-01-01T00:00:00Z'),
      new Date('2021-01-01T00:00:00Z'),
    );
    const m = snsNotification(expired, message, { timestampSeconds: NOW });
    expect(await verifier(new X509Certificate(expired.certificatePem)).run(m)).toBe(
      'bad_signature',
    );
  });

  it('Timestamp older than the SNS retry window or ahead of the clock is stale_timestamp', async () => {
    const at = (t: number) =>
      verifier().run(snsNotification(SIGNER, message, { timestampSeconds: t }));
    expect(await at(NOW - SES_MAX_AGE_SECONDS)).toBe('accepted');
    expect(await at(NOW - SES_MAX_AGE_SECONDS - 1)).toBe('stale_timestamp');
    expect(await at(NOW + 300)).toBe('accepted');
    expect(await at(NOW + 301)).toBe('stale_timestamp');
    // A forgery is bad_signature whatever its age.
    const old = snsNotification(SIGNER, message, { timestampSeconds: NOW - 99_999 });
    expect(await verifier().run({ ...old, MessageId: 'x' })).toBe('bad_signature');
  });
});

describe('SubscribeURL pinning (ADR-0139 rule 4)', () => {
  it('only the ConfirmSubscription URL of the same region and topic is followed', async () => {
    const ok = parseSnsMessage(
      snsBody(snsSubscriptionConfirmation(SIGNER, { timestampSeconds: NOW })),
    );
    expect(snsSubscribeUrl(ok)).toMatch(
      new RegExp(
        `^https://sns\\.${SES_TEST_REGION}\\.amazonaws\\.com/\\?Action=ConfirmSubscription&`,
      ),
    );
    const topic = encodeURIComponent(SES_TEST_TOPIC);
    for (const url of [
      `https://evil.example/?Action=ConfirmSubscription&TopicArn=${topic}&Token=t`,
      `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${topic}&Token=t`,
      `https://sns.${SES_TEST_REGION}.amazonaws.com/?Action=Unsubscribe&TopicArn=${topic}&Token=t`,
      `https://sns.${SES_TEST_REGION}.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(SES_TEST_TOPIC + 'x')}&Token=t`,
      `https://sns.${SES_TEST_REGION}.amazonaws.com/path?Action=ConfirmSubscription&TopicArn=${topic}&Token=t`,
      `http://sns.${SES_TEST_REGION}.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${topic}&Token=t`,
    ]) {
      const m = parseSnsMessage(
        snsBody(snsSubscriptionConfirmation(SIGNER, { timestampSeconds: NOW, subscribeUrl: url })),
      );
      expect(await reasonOf(() => snsSubscribeUrl(m)), url).toBe('bad_signature');
    }
  });
});

describe('certificate fetcher', () => {
  const pemResponse = () => new Response(SIGNER.certificatePem, { status: 200 });

  it('fetches once per URL (cached) and parses the certificate', async () => {
    let calls = 0;
    const get = snsCertificateFetcher({
      fetchFn: (async () => {
        calls += 1;
        return pemResponse();
      }) as typeof fetch,
    });
    const a = await get(SES_TEST_CERT_URL);
    const b = await get(SES_TEST_CERT_URL);
    expect(a.fingerprint256).toBe(CERT.fingerprint256);
    expect(b).toBe(a);
    expect(calls).toBe(1);
  });

  it('a non-200, an oversize body, junk or a network failure is upstream_unavailable / bad_signature', async () => {
    const fetcher = (r: () => Response) =>
      snsCertificateFetcher({ fetchFn: (async () => r()) as typeof fetch });
    expect(
      await reasonOf(fetcher(() => new Response('x', { status: 404 }))(SES_TEST_CERT_URL)),
    ).toBe('upstream_unavailable');
    expect(await reasonOf(fetcher(() => new Response('x'.repeat(70_000)))(SES_TEST_CERT_URL))).toBe(
      'upstream_unavailable',
    );
    expect(
      await reasonOf(fetcher(() => new Response('not a certificate'))(SES_TEST_CERT_URL)),
    ).toBe('bad_signature');
    const down = snsCertificateFetcher({
      fetchFn: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    });
    expect(await reasonOf(down(SES_TEST_CERT_URL))).toBe('upstream_unavailable');
  });
});

describe('sesReceipt (ADR-0139 rule 4)', () => {
  const opts = { topicArn: SES_TEST_TOPIC, bucket: SES_TEST_BUCKET, prefix: SES_TEST_PREFIX };
  const run = (msg: string) => reasonOf(() => sesReceipt(msg, opts));

  it('reads the bucket, key and recipients of a Received S3 notification', () => {
    expect(sesReceipt(message, opts)).toEqual({
      kind: 'received',
      bucket: SES_TEST_BUCKET,
      key: `${SES_TEST_PREFIX}m-1`,
      recipients: ['bills-abc@in.example'],
    });
  });

  it('the SES setup notification is ignored', () => {
    expect(
      sesReceipt(JSON.stringify({ notificationType: 'AMAZON_SES_SETUP_NOTIFICATION' }), opts),
    ).toEqual({ kind: 'ignored' });
  });

  it('another action, topic, bucket or prefix, or an unsafe key, is misconfigured_route', async () => {
    const parsed = JSON.parse(message) as { receipt: { action: Record<string, string> } };
    const withAction = (a: Record<string, string>) =>
      JSON.stringify({
        ...parsed,
        receipt: { ...parsed.receipt, action: { ...parsed.receipt.action, ...a } },
      });
    expect(await run(withAction({ type: 'SNS' }))).toBe('misconfigured_route');
    expect(await run(withAction({ topicArn: `${SES_TEST_TOPIC}x` }))).toBe('misconfigured_route');
    expect(await run(withAction({ bucketName: 'other-bucket' }))).toBe('misconfigured_route');
    expect(await run(withAction({ objectKey: 'elsewhere/m-1' }))).toBe('misconfigured_route');
    expect(await run(withAction({ objectKey: `${SES_TEST_PREFIX}../x` }))).toBe(
      'misconfigured_route',
    );
    expect(await run(withAction({ objectKey: `${SES_TEST_PREFIX}${'a'.repeat(1100)}` }))).toBe(
      'misconfigured_route',
    );
    expect(await run(JSON.stringify({ notificationType: 'Bounce' }))).toBe('misconfigured_route');
  });

  it('a Message that is not JSON, or recipients that are not 1–50 strings, is malformed_payload', async () => {
    expect(await run('nope')).toBe('malformed_payload');
    const parsed = JSON.parse(message) as { receipt: Record<string, unknown> };
    const withRecipients = (r: unknown) =>
      JSON.stringify({ ...parsed, receipt: { ...parsed.receipt, recipients: r } });
    expect(await run(withRecipients([]))).toBe('malformed_payload');
    expect(await run(withRecipients([7]))).toBe('malformed_payload');
    expect(await run(withRecipients(Array.from({ length: 51 }, (_, i) => `a${i}@b.c`)))).toBe(
      'malformed_payload',
    );
  });
});

// T-0416 (security review 1 of T-0224: L-3, L-4, L-5; ADR-0139 rule 4 as amended).
describe('SS-PLAT-384 a minimum SignatureVersion refuses SHA-1 notifications before any fetch [T-0416]', () => {
  const run = (m: Record<string, string>, minSignatureVersion?: 1 | 2) => {
    const fetched: string[] = [];
    const opts = {
      topicArns: [SES_TEST_TOPIC],
      certificate: async (url: string) => {
        fetched.push(url);
        return CERT;
      },
      nowSeconds: NOW,
      ...(minSignatureVersion === undefined ? {} : { minSignatureVersion }),
    };
    return reasonOf(verifySnsMessage(parseSnsMessage(snsBody(m)), opts)).then((r) => ({
      r,
      fetched,
    }));
  };

  it('SS-PLAT-384 with minimum 2 a version 1 message is bad_signature and nothing is fetched; version 2 verifies [T-0416]', async () => {
    const v1 = snsNotification(SIGNER, message, { timestampSeconds: NOW, version: '1' });
    const v2 = snsNotification(SIGNER, message, { timestampSeconds: NOW, version: '2' });
    expect(await run(v1, 2)).toEqual({ r: 'bad_signature', fetched: [] });
    expect(await run(v2, 2)).toEqual({ r: 'accepted', fetched: [SES_TEST_CERT_URL] });
  });

  it('SS-PLAT-384 the default (and minimum 1) still accepts version 1 [T-0416]', async () => {
    const v1 = snsNotification(SIGNER, message, { timestampSeconds: NOW, version: '1' });
    expect((await run(v1)).r).toBe('accepted');
    expect((await run(v1, 1)).r).toBe('accepted');
  });
});

describe('SS-PLAT-384 certificate fetch failures are cached briefly and new URLs are rate-limited [T-0416]', () => {
  const url = (n: number) =>
    SES_TEST_CERT_URL.replace(/[0-9a-f]{32}\.pem$/, `${n.toString(16).padStart(32, '0')}.pem`);

  it('SS-PLAT-384 a failed URL is not fetched again within the negative-cache period, then is retried [T-0416]', async () => {
    let now = 1_000_000;
    let calls = 0;
    let up = false;
    const get = snsCertificateFetcher({
      now: () => now,
      fetchFn: (async () => {
        calls += 1;
        return up
          ? new Response(SIGNER.certificatePem, { status: 200 })
          : new Response('x', { status: 404 });
      }) as typeof fetch,
    });
    expect(await reasonOf(get(SES_TEST_CERT_URL))).toBe('upstream_unavailable');
    expect(await reasonOf(get(SES_TEST_CERT_URL))).toBe('upstream_unavailable');
    expect(calls).toBe(1);
    up = true;
    now += 59_000;
    expect(await reasonOf(get(SES_TEST_CERT_URL))).toBe('upstream_unavailable');
    expect(calls).toBe(1);
    now += 2_000;
    expect(await reasonOf(get(SES_TEST_CERT_URL))).toBe('accepted');
    expect(calls).toBe(2);
  });

  it('SS-PLAT-384 a junk certificate is remembered as bad_signature too [T-0416]', async () => {
    let calls = 0;
    const get = snsCertificateFetcher({
      now: () => 5_000,
      fetchFn: (async () => {
        calls += 1;
        return new Response('not a certificate', { status: 200 });
      }) as typeof fetch,
    });
    expect(await reasonOf(get(SES_TEST_CERT_URL))).toBe('bad_signature');
    expect(await reasonOf(get(SES_TEST_CERT_URL))).toBe('bad_signature');
    expect(calls).toBe(1);
  });

  it('SS-PLAT-384 at most N distinct uncached URLs are fetched per minute; cached hits are not counted [T-0416]', async () => {
    let now = 2_000_000;
    const fetched: string[] = [];
    const get = snsCertificateFetcher({
      now: () => now,
      maxNewFetchesPerMinute: 3,
      // The plain backstop; the shared-URL reserve (T-0418) is SS-PLAT-393.
      sharedReservePerMinute: 0,
      fetchFn: (async (u: string | URL | Request) => {
        fetched.push(String(u));
        return String(u) === SES_TEST_CERT_URL
          ? new Response(SIGNER.certificatePem, { status: 200 })
          : new Response('x', { status: 404 });
      }) as typeof fetch,
    });
    expect(await reasonOf(get(SES_TEST_CERT_URL))).toBe('accepted');
    expect(await reasonOf(get(url(1)))).toBe('upstream_unavailable');
    expect(await reasonOf(get(url(2)))).toBe('upstream_unavailable');
    // The budget is spent: a fourth new URL is refused without a request ...
    expect(await reasonOf(get(url(3)))).toBe('upstream_unavailable');
    expect(fetched).toHaveLength(3);
    // ... while the cached certificate still serves.
    expect(await reasonOf(get(SES_TEST_CERT_URL))).toBe('accepted');
    expect(fetched).toHaveLength(3);
    now += 60_001;
    expect(await reasonOf(get(url(3)))).toBe('upstream_unavailable');
    expect(fetched).toHaveLength(4);
  });
});

describe('SS-PLAT-385 the S3 prefix matches on a / boundary [T-0416]', () => {
  const opts = { topicArn: SES_TEST_TOPIC, bucket: SES_TEST_BUCKET, prefix: 'inbound' };
  const withKey = (objectKey: string) =>
    sesReceivedMessage({ recipients: ['bills-abc@in.example'], objectKey });

  it('SS-PLAT-385 prefix "inbound" accepts inbound/… but not inbound-other/… or inboundX [T-0416]', async () => {
    expect(sesReceipt(withKey('inbound/m-1'), opts)).toMatchObject({ key: 'inbound/m-1' });
    expect(await reasonOf(() => sesReceipt(withKey('inbound-other/m-1'), opts))).toBe(
      'misconfigured_route',
    );
    expect(await reasonOf(() => sesReceipt(withKey('inboundm-1'), opts))).toBe(
      'misconfigured_route',
    );
    expect(await reasonOf(() => sesReceipt(withKey('inbound/'), opts))).toBe('misconfigured_route');
  });
});

// T-0417 (T-0416 security re-review N-1, N-2): the new-URL budget is per client with a global
// backstop, and only definite certificate failures are remembered for long.
describe('SS-PLAT-390 forged certificate names from one client cannot stop real SES deliveries [T-0417]', () => {
  const forged = (n: number) =>
    SES_TEST_CERT_URL.replace(/[0-9a-f]{32}\.pem$/, `${n.toString(16).padStart(32, 'f')}.pem`);
  const fetcher = (now: () => number, extra: Record<string, number> = {}) => {
    const fetched: string[] = [];
    const get = snsCertificateFetcher({
      now,
      ...extra,
      fetchFn: (async (u: string | URL | Request) => {
        fetched.push(String(u));
        return String(u) === SES_TEST_CERT_URL
          ? new Response(SIGNER.certificatePem, { status: 200 })
          : new Response('x', { status: 404 });
      }) as typeof fetch,
    });
    return { get, fetched };
  };

  it('SS-PLAT-390 after 50 forged names from one address, the real certificate URL from SNS still verifies (cold cache) [T-0417]', async () => {
    const now = 3_000_000;
    const { get, fetched } = fetcher(() => now);
    for (let i = 0; i < 50; i++) {
      expect(await reasonOf(get(forged(i), { client: '203.0.113.66' }))).toBe(
        'upstream_unavailable',
      );
    }
    // The flooding address got only its own small budget of outbound requests.
    expect(fetched.length).toBeLessThanOrEqual(2);
    const cert = await get(SES_TEST_CERT_URL, { client: '54.240.197.10' });
    expect(cert.fingerprint256).toBe(CERT.fingerprint256);
    // And the full verification path of a real notification passes during the flood.
    const verified = await reasonOf(
      verifySnsMessage(
        parseSnsMessage(snsBody(snsNotification(SIGNER, message, { timestampSeconds: NOW }))),
        {
          topicArns: [SES_TEST_TOPIC],
          certificate: get,
          nowSeconds: NOW,
          client: '54.240.197.11',
        },
      ),
    );
    expect(verified).toBe('accepted');
  });

  it('SS-PLAT-390 a client gets 2 new URLs per minute; after the minute it gets 2 more [T-0417]', async () => {
    let now = 4_000_000;
    const { get, fetched } = fetcher(() => now);
    for (let i = 0; i < 5; i++) await reasonOf(get(forged(i), { client: 'a' }));
    expect(fetched).toHaveLength(2);
    now += 60_001;
    for (let i = 5; i < 10; i++) await reasonOf(get(forged(i), { client: 'a' }));
    expect(fetched).toHaveLength(4);
  });

  it('SS-PLAT-390 a global backstop still caps new URLs across many addresses; a cached certificate always serves [T-0417]', async () => {
    const now = 5_000_000;
    // The plain backstop; with the default shared-URL reserve (T-0418) see SS-PLAT-393.
    const { get, fetched } = fetcher(() => now, {
      maxNewFetchesPerMinute: 30,
      sharedReservePerMinute: 0,
    });
    expect(await reasonOf(get(SES_TEST_CERT_URL, { client: 'sns' }))).toBe('accepted');
    for (let i = 0; i < 40; i++)
      await reasonOf(get(forged(i), { client: `198.51.100.${String(i)}` }));
    expect(fetched).toHaveLength(30);
    expect(await reasonOf(get(SES_TEST_CERT_URL, { client: 'sns' }))).toBe('accepted');
    expect(fetched).toHaveLength(30);
  });
});

describe('SS-PLAT-391 only definite certificate failures are remembered for 60 s; transient ones for at most 5 s [T-0417]', () => {
  it('SS-PLAT-391 a 5xx, a timeout-like network error or a non-certificate status other than 403/404 is retried after 5 s [T-0417]', async () => {
    for (const failure of [503, 500, 'network'] as const) {
      let now = 6_000_000;
      let calls = 0;
      let up = false;
      const get = snsCertificateFetcher({
        now: () => now,
        fetchFn: (async () => {
          calls += 1;
          if (up) return new Response(SIGNER.certificatePem, { status: 200 });
          if (failure === 'network') throw new TypeError('fetch failed');
          return new Response('x', { status: failure });
        }) as typeof fetch,
      });
      expect(await reasonOf(get(SES_TEST_CERT_URL, { client: 'sns' })), String(failure)).toBe(
        'upstream_unavailable',
      );
      up = true;
      now += 5_001;
      expect(await reasonOf(get(SES_TEST_CERT_URL, { client: 'sns' })), String(failure)).toBe(
        'accepted',
      );
      expect(calls, String(failure)).toBe(2);
    }
  });

  it('SS-PLAT-391 403 and 404 are definite: remembered for 60 s like a body that is not a certificate [T-0417]', async () => {
    for (const status of [403, 404]) {
      let now = 7_000_000;
      let calls = 0;
      const get = snsCertificateFetcher({
        now: () => now,
        fetchFn: (async () => {
          calls += 1;
          return new Response('x', { status });
        }) as typeof fetch,
      });
      await reasonOf(get(SES_TEST_CERT_URL));
      now += 30_000;
      expect(await reasonOf(get(SES_TEST_CERT_URL))).toBe('upstream_unavailable');
      expect(calls, String(status)).toBe(1);
    }
  });
});

// T-0418 (T-0417 re-review N-3): the per-client certificate budget is keyed on the IPv6 /64
// (IPv4 stays per address), and part of the global backstop is reserved for certificate URLs
// that several distinct clients request within the minute.
describe('SS-PLAT-392 addresses in one IPv6 /64 share one certificate budget [T-0418]', () => {
  const forged = (n: number) =>
    SES_TEST_CERT_URL.replace(/[0-9a-f]{32}\.pem$/, `${n.toString(16).padStart(32, 'e')}.pem`);
  const fetcher = (now: () => number) => {
    const fetched: string[] = [];
    const get = snsCertificateFetcher({
      now,
      fetchFn: (async (u: string | URL | Request) => {
        fetched.push(String(u));
        return String(u) === SES_TEST_CERT_URL
          ? new Response(SIGNER.certificatePem, { status: 200 })
          : new Response('x', { status: 404 });
      }) as typeof fetch,
    });
    return { get, fetched };
  };

  it('SS-PLAT-392 15 addresses in one /64 sending forged names no longer block the real certificate URL (cold cache) [T-0418]', async () => {
    let now = 8_000_000;
    const { get, fetched } = fetcher(() => now);
    for (let i = 1; i <= 15; i++) {
      for (let k = 0; k < 2; k++) {
        await reasonOf(get(forged(i * 2 + k), { client: `2001:db8:0:7::${i.toString(16)}` }));
      }
    }
    // The whole /64 got one client's budget of outbound requests.
    expect(fetched.length).toBeLessThanOrEqual(2);
    const cert = await get(SES_TEST_CERT_URL, { client: '54.240.197.10' });
    expect(cert.fingerprint256).toBe(CERT.fingerprint256);
    now += 30_000;
    const verified = await reasonOf(
      verifySnsMessage(
        parseSnsMessage(snsBody(snsNotification(SIGNER, message, { timestampSeconds: NOW }))),
        { topicArns: [SES_TEST_TOPIC], certificate: get, nowSeconds: NOW, client: '54.240.197.11' },
      ),
    );
    expect(verified).toBe('accepted');
  });

  it('SS-PLAT-392 spellings of one /64 share a key; IPv4 stays per address and ::ffff: maps to it [T-0418]', () => {
    const k = certificateBudgetKey;
    expect(k('2001:db8:0:7::1')).toBe(k('2001:0DB8:0000:0007:ffff:ffff:ffff:fffe'));
    expect(k('2001:db8:0:7::1')).toBe(k('2001:db8:0:7:1:2:3:4%eth0'));
    expect(k('2001:db8:0:7::1')).toBe(k('[2001:db8:0:7::abcd]'));
    expect(k('2001:db8:0:7::1')).not.toBe(k('2001:db8:0:8::1'));
    expect(k('::1')).toBe(k('0:0:0:0:0:0:0:2'));
    expect(k('64:ff9b::198.51.100.7')).toBe(k('64:ff9b::1'));
    expect(k('198.51.100.7')).toBe('198.51.100.7');
    expect(k('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(k('198.51.100.7')).not.toBe(k('198.51.100.8'));
    // Not an address (tests and unknown transports): used as given.
    expect(k('sns')).toBe('sns');
  });

  it('SS-PLAT-392 two IPv4 addresses in one /24 each keep their own budget of 2 [T-0418]', async () => {
    const now = 9_000_000;
    const { get, fetched } = fetcher(() => now);
    for (let i = 0; i < 3; i++) await reasonOf(get(forged(100 + i), { client: '198.51.100.7' }));
    for (let i = 0; i < 3; i++) await reasonOf(get(forged(200 + i), { client: '198.51.100.8' }));
    expect(fetched).toHaveLength(4);
  });
});

describe('SS-PLAT-393 part of the global backstop is reserved for URLs that several clients request [T-0418]', () => {
  const forged = (n: number) =>
    SES_TEST_CERT_URL.replace(/[0-9a-f]{32}\.pem$/, `${n.toString(16).padStart(32, 'd')}.pem`);
  const fetcher = (now: () => number) => {
    const fetched: string[] = [];
    const get = snsCertificateFetcher({
      now,
      fetchFn: (async (u: string | URL | Request) => {
        fetched.push(String(u));
        return String(u) === SES_TEST_CERT_URL
          ? new Response(SIGNER.certificatePem, { status: 200 })
          : new Response('x', { status: 404 });
      }) as typeof fetch,
    });
    return { get, fetched };
  };

  it('SS-PLAT-393 15 distinct /64s flooding forged names: the real URL still verifies on SNS retry from another address [T-0418]', async () => {
    let now = 10_000_000;
    const { get, fetched } = fetcher(() => now);
    for (let i = 1; i <= 15; i++) {
      for (let k = 0; k < 2; k++) {
        await reasonOf(get(forged(i * 2 + k), { client: `2001:db8:${i.toString(16)}::1` }));
      }
    }
    // The first delivery may be refused while unshared requests fill their part of the backstop ...
    await reasonOf(get(SES_TEST_CERT_URL, { client: '54.240.197.10' }));
    // ... but SNS's retry from another of its addresses makes the URL shared and it is fetched.
    now += 30_000;
    const verified = await reasonOf(
      verifySnsMessage(
        parseSnsMessage(snsBody(snsNotification(SIGNER, message, { timestampSeconds: NOW }))),
        { topicArns: [SES_TEST_TOPIC], certificate: get, nowSeconds: NOW, client: '54.240.197.77' },
      ),
    );
    expect(verified).toBe('accepted');
    // The backstop still bounds all outbound requests in the minute.
    expect(fetched.length).toBeLessThanOrEqual(30);
  });

  it('SS-PLAT-393 unshared new URLs stop at 20 of 30; a URL asked by two clients may use the reserved 10 [T-0418]', async () => {
    const now = 11_000_000;
    const { get, fetched } = fetcher(() => now);
    for (let i = 0; i < 25; i++)
      await reasonOf(get(forged(i), { client: `203.0.113.${String(i)}` }));
    expect(fetched).toHaveLength(20);
    // One client asking twice (or two addresses of one /64) does not make a URL shared.
    await reasonOf(get(forged(900), { client: '2001:db8:aa::1' }));
    await reasonOf(get(forged(900), { client: '2001:db8:aa::2' }));
    expect(fetched).toHaveLength(20);
    // A second, distinct client does.
    await reasonOf(get(forged(900), { client: '192.0.2.200' }));
    expect(fetched).toHaveLength(21);
    for (let i = 0; i < 12; i++) {
      await reasonOf(get(forged(1000 + i), { client: `192.0.2.${String(i)}` }));
      await reasonOf(get(forged(1000 + i), { client: `198.18.0.${String(i)}` }));
    }
    expect(fetched).toHaveLength(30);
  });
});

// T-0422 (T-0418 security review N-5): the asker state per uncached URL is bounded and each ask
// costs the same however many clients asked before; no full scan when a tracking map is full.
describe('SS-PLAT-399 many clients asking for one uncached URL keep the per-URL state at a cap [T-0422]', () => {
  const forged = (n: number) =>
    SES_TEST_CERT_URL.replace(/[0-9a-f]{32}\.pem$/, `${n.toString(16).padStart(32, 'c')}.pem`);
  const v6 = (i: number) => `2001:db8:${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}::1`;

  it('SS-PLAT-399 20,000 distinct /64s asking for one hot URL: state per URL at most 4, maps capped [T-0422]', () => {
    const t = 12_000_000;
    const b = certificateBudget();
    const ask = (url: string, client: string) => {
      try {
        b.spend(url, client, t);
      } catch {
        // refused: what matters here is the state kept
      }
    };
    for (let i = 0; i < 20_000; i++) ask(forged(0xfffff), v6(i));
    expect(b.askersOf(forged(0xfffff))).toBeLessThanOrEqual(4);
    expect(b.trackedUrls()).toBeLessThanOrEqual(512);
    expect(b.trackedClients()).toBeLessThanOrEqual(1024);
    // Many URLs from many clients: the URL map stays at its cap too.
    for (let i = 0; i < 5_000; i++) ask(forged(100 + i), v6(30_000 + i));
    expect(b.trackedUrls()).toBeLessThanOrEqual(512);
    expect(b.trackedClients()).toBeLessThanOrEqual(1024);
  });

  it('SS-PLAT-399 every ask does a fixed amount of work, however many clients asked before (operation count) [T-0429]', () => {
    // The deterministic gate (T-0422 re-review I-2, DL-1552): `workDone()` counts every map entry
    // the budget visits or drops and every asker entry it handles. No clock, no timing.
    const t = 15_000_000;
    const b = certificateBudget();
    const ask = (url: string, client: string) => {
      try {
        b.spend(url, client, t);
      } catch {
        // refused: only the work done counts here
      }
    };
    // Fill the whole backstop: 20 unshared URLs, then 10 shared ones (two clients each).
    for (let i = 0; i < 20; i++) ask(forged(1000 + i), v6(1_000_000 + i));
    for (let i = 0; i < 10; i++) {
      ask(forged(2000 + i), v6(1_100_000 + i));
      ask(forged(2000 + i), v6(1_200_000 + i));
    }
    const hot = forged(3000);
    // Per ask at most: 1 client-map entry visited + 1 evicted (the map is full), 4 askers
    // filtered + 1 dropped from the URL's list — a constant, never the number of earlier askers.
    const PER_ASK = 7;
    const perAsk: number[] = [];
    for (let i = 0; i < 40_000; i++) {
      const before = b.workDone();
      ask(hot, v6(i));
      perAsk.push(b.workDone() - before);
    }
    expect(perAsk.reduce((m, n) => Math.max(m, n), 0)).toBeLessThanOrEqual(PER_ASK);
    const sum = (from: number) => perAsk.slice(from, from + 2_000).reduce((a, n) => a + n, 0);
    // Warm-up (asker list and client map still filling) is cheaper; once both are full, the last
    // 2,000 asks cost no more work than asks 2,000 to 4,000.
    expect(sum(0)).toBeLessThanOrEqual(sum(2_000));
    expect(sum(38_000)).toBeLessThanOrEqual(sum(2_000));
    expect(b.askersOf(hot)).toBeLessThanOrEqual(4);
  });

  it('SS-PLAT-399 benchmark: the cost of an ask does not grow with the number of clients that asked before [T-0422]', async () => {
    const t = 13_000_000;
    const get = snsCertificateFetcher({
      now: () => t,
      fetchFn: (async () => new Response('x', { status: 404 })) as typeof fetch,
    });
    // Fill the whole backstop: 20 unshared URLs, then 10 shared ones (two clients each).
    for (let i = 0; i < 20; i++)
      await reasonOf(get(forged(1000 + i), { client: v6(1_000_000 + i) }));
    for (let i = 0; i < 10; i++) {
      await reasonOf(get(forged(2000 + i), { client: v6(1_100_000 + i) }));
      await reasonOf(get(forged(2000 + i), { client: v6(1_200_000 + i) }));
    }
    // A hot URL now stays refused (never fetched, never in the failure memory) for every ask.
    const hot = forged(3000);
    const batch = async (from: number): Promise<bigint> => {
      const start = process.hrtime.bigint();
      for (let i = from; i < from + 2_000; i++) {
        expect(await reasonOf(get(hot, { client: v6(i) }))).toBe('upstream_unavailable');
      }
      return process.hrtime.bigint() - start;
    };
    const first = await batch(0);
    for (let i = 2_000; i < 38_000; i++) await reasonOf(get(hot, { client: v6(i) }));
    const last = await batch(38_000);
    // A benchmark beside the operation-count gate above (T-0429, DL-1552): unbounded state made
    // the last batch tens of times slower (60,000 asks: 50 s against 870 ms); bounded, it costs
    // about the same. 10x leaves room for a garbage-collection pause or a stalled CI runner.
    expect(last).toBeLessThan(first * 10n);
  }, 60_000);
});

describe('SS-PLAT-400 bounded asker state still expires after a minute; quiet entries are dropped first [T-0422]', () => {
  const forged = (n: number) =>
    SES_TEST_CERT_URL.replace(/[0-9a-f]{32}\.pem$/, `${n.toString(16).padStart(32, 'b')}.pem`);
  const refused = (b: CertificateBudget, url: string, client: string, t: number): boolean => {
    try {
      b.spend(url, client, t);
      return false;
    } catch {
      return true;
    }
  };

  it('SS-PLAT-400 two clients 61 s apart do not make a URL shared; within 60 s they do [T-0422]', () => {
    // Backstop 2 with a reserve of 1: an unshared URL is refused once 1 is spent in the minute.
    const b = certificateBudget({ maxNewFetchesPerMinute: 2, sharedReservePerMinute: 1 });
    const t = 14_000_000;
    expect(refused(b, forged(1), '192.0.2.1', t - 50_000)).toBe(false);
    // A asks for forged(9): refused (the unshared part is spent), A remembered.
    expect(refused(b, forged(9), '192.0.2.3', t)).toBe(true);
    // The first spend expires; another URL spends the unshared part again.
    expect(refused(b, forged(2), '192.0.2.2', t + 11_000)).toBe(false);
    // B asks for forged(9) 61 s after A: A no longer counts, so not shared, so refused.
    expect(refused(b, forged(9), '192.0.2.6', t + 61_000)).toBe(true);
    // C asks 1 s after B: two distinct clients within the minute, so the reserve is used.
    expect(refused(b, forged(9), '192.0.2.7', t + 62_000)).toBe(false);
  });

  it('SS-PLAT-400 entries untouched for a minute are dropped from the front on the next ask [T-0422]', () => {
    const b = certificateBudget();
    let t = 15_000_000;
    for (let i = 0; i < 300; i++) refused(b, forged(100 + i), `198.51.100.${String(i % 250)}`, t);
    expect(b.trackedUrls()).toBe(300);
    t += 60_001;
    refused(b, forged(0x1388), '203.0.113.9', t);
    expect(b.trackedUrls()).toBe(1);
    expect(b.trackedClients()).toBe(1);
  });
});
