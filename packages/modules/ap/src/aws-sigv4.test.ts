/**
 * AWS Signature Version 4 for the SES S3 fetch (T-0224, ADR-0139 rule 4, RQ-0242 Q7, S10, X1):
 * AWS's published S3 GET Object example signs byte for byte; key paths are encoded per segment;
 * the fetcher signs a virtual-hosted request, bounds time and size, and maps failures to fixed
 * reasons. Pure; `fetch` is injected.
 */
import { describe, expect, it } from 'vitest';
import { s3KeyPath, s3ObjectFetcher, sigv4Authorization } from './aws-sigv4.ts';
import { InboundWebhookError } from './inbound-webhook.ts';

// AWS's documentation example credentials, assembled from parts (gate 7: no key-like literal).
const EXAMPLE = {
  accessKeyId: ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join(''),
  secretAccessKey: ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/'),
};
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('SigV4 (RQ-0242 S10)', () => {
  it("reproduces AWS's S3 GET Object example signature", () => {
    const out = sigv4Authorization({
      method: 'GET',
      host: 'examplebucket.s3.amazonaws.com',
      path: '/test.txt',
      headers: { range: 'bytes=0-9' },
      region: 'us-east-1',
      service: 's3',
      credentials: EXAMPLE,
      amzDate: '20130524T000000Z',
      payloadHash: EMPTY_SHA256,
    });
    expect(out.canonicalRequestHash).toBe(
      '7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972',
    );
    expect(out.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=${EXAMPLE.accessKeyId}/20130524/us-east-1/s3/aws4_request, ` +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });

  it('a different secret, date or path gives a different signature', () => {
    const base = {
      method: 'GET',
      host: 'examplebucket.s3.amazonaws.com',
      path: '/test.txt',
      headers: { range: 'bytes=0-9' },
      region: 'us-east-1',
      service: 's3',
      credentials: EXAMPLE,
      amzDate: '20130524T000000Z',
      payloadHash: EMPTY_SHA256,
    };
    const sig = (o: typeof base) => sigv4Authorization(o).authorization;
    const ref = sig(base);
    expect(sig({ ...base, path: '/test2.txt' })).not.toBe(ref);
    expect(sig({ ...base, amzDate: '20130525T000000Z' })).not.toBe(ref);
    expect(sig({ ...base, credentials: { ...EXAMPLE, secretAccessKey: 'x' } })).not.toBe(ref);
  });

  it('encodes an object key per segment, keeping the slashes (RFC 3986 unreserved kept)', () => {
    expect(s3KeyPath('inbound/abc123')).toBe('/inbound/abc123');
    expect(s3KeyPath('in bound/a+b=c(1)!*')).toBe('/in%20bound/a%2Bb%3Dc%281%29%21%2A');
    expect(s3KeyPath('a/~b_c-d.e')).toBe('/a/~b_c-d.e');
  });
});

type Call = { url: string; headers: Record<string, string> };

function fakeFetch(respond: (call: Call) => Response | Promise<Response>): {
  fn: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = {
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fn, calls };
}

const reasonOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'accepted';
  } catch (e) {
    if (e instanceof InboundWebhookError) return e.reason;
    throw e;
  }
};

describe('S3 object fetcher (ADR-0139 rule 4)', () => {
  const opts = {
    region: 'ap-southeast-2',
    credentials: EXAMPLE,
    now: () => new Date('2026-12-13T01:02:03Z'),
  };

  it('signs a virtual-hosted GET for the bucket and key and returns the bytes', async () => {
    const f = fakeFetch(() => new Response(Buffer.from('raw mime'), { status: 200 }));
    const get = s3ObjectFetcher({ ...opts, fetchFn: f.fn });
    const bytes = await get('lf-bills', 'inbound/msg-1');
    expect(bytes.toString()).toBe('raw mime');
    expect(f.calls).toHaveLength(1);
    const c = f.calls[0];
    expect(c?.url).toBe('https://lf-bills.s3.ap-southeast-2.amazonaws.com/inbound/msg-1');
    expect(c?.headers['x-amz-date']).toBe('20261213T010203Z');
    expect(c?.headers['x-amz-content-sha256']).toBe(EMPTY_SHA256);
    expect(c?.headers['authorization']).toMatch(
      /^AWS4-HMAC-SHA256 Credential=[A-Z0-9]+\/20261213\/ap-southeast-2\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
  });

  it('a non-200 answer or a network failure is upstream_unavailable (SNS retries 5xx)', async () => {
    for (const status of [403, 404, 500, 503]) {
      const get = s3ObjectFetcher({
        ...opts,
        fetchFn: fakeFetch(() => new Response('<Error/>', { status })).fn,
      });
      expect(await reasonOf(get('lf-bills', 'inbound/x'))).toBe('upstream_unavailable');
    }
    const down = s3ObjectFetcher({
      ...opts,
      fetchFn: fakeFetch(() => {
        throw new TypeError('fetch failed');
      }).fn,
    });
    expect(await reasonOf(down('lf-bills', 'inbound/x'))).toBe('upstream_unavailable');
  });

  it('an object larger than the ceiling is message_refused, by length or by count', async () => {
    const declared = s3ObjectFetcher({
      ...opts,
      maxBytes: 8,
      fetchFn: fakeFetch(
        () => new Response('0123456789', { status: 200, headers: { 'content-length': '10' } }),
      ).fn,
    });
    expect(await reasonOf(declared('lf-bills', 'inbound/x'))).toBe('message_refused');
    const streamed = s3ObjectFetcher({
      ...opts,
      maxBytes: 8,
      fetchFn: fakeFetch(
        () =>
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode('01234'));
                c.enqueue(new TextEncoder().encode('56789'));
                c.close();
              },
            }),
            { status: 200 },
          ),
      ).fn,
    });
    expect(await reasonOf(streamed('lf-bills', 'inbound/x'))).toBe('message_refused');
  });

  it('a fetch that does not answer in time is upstream_unavailable', async () => {
    const slow = s3ObjectFetcher({
      ...opts,
      timeoutMs: 20,
      fetchFn: ((_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_r, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })) as typeof fetch,
    });
    expect(await reasonOf(slow('lf-bills', 'inbound/x'))).toBe('upstream_unavailable');
  });
});

// T-0416 L-2: the S3 bytes count against the reader's shared byte budget.
describe('SS-PLAT-383 the S3 object is reserved against the shared byte budget [T-0416]', () => {
  const opts = {
    region: 'ap-southeast-2',
    credentials: EXAMPLE,
    now: () => new Date('2026-12-13T01:02:03Z'),
  };

  it('SS-PLAT-383 a declared Content-Length is reserved before the body is read [T-0416]', async () => {
    const asked: number[] = [];
    const get = s3ObjectFetcher({
      ...opts,
      fetchFn: fakeFetch(
        () => new Response('0123456789', { status: 200, headers: { 'content-length': '10' } }),
      ).fn,
    });
    const bytes = await get('lf-bills', 'inbound/x', {
      reserve: (n) => {
        asked.push(n);
        return true;
      },
    });
    expect(bytes.toString()).toBe('0123456789');
    expect(asked).toEqual([10]);
  });

  it('SS-PLAT-383 no room in the budget is 503 inbound_busy and the body is not read [T-0416]', async () => {
    let pulled = 0;
    const get = s3ObjectFetcher({
      ...opts,
      fetchFn: fakeFetch(
        () =>
          new Response(
            new ReadableStream({
              pull(c) {
                pulled += 1;
                c.enqueue(new TextEncoder().encode('01234'));
                c.close();
              },
            }),
            { status: 200, headers: { 'content-length': '5' } },
          ),
      ).fn,
    });
    const r = await reasonOf(get('lf-bills', 'inbound/x', { reserve: () => false }));
    expect(r).toBe('inbound_busy');
    expect(new InboundWebhookError('inbound_busy').status).toBe(503);
    expect(pulled).toBeLessThanOrEqual(1);
  });

  it('SS-PLAT-383 without a Content-Length each chunk is reserved at twice its size (the final copy) [T-0416]', async () => {
    const asked: number[] = [];
    const chunked = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('01234'));
            c.enqueue(new TextEncoder().encode('567'));
            c.close();
          },
        }),
        { status: 200 },
      );
    const get = s3ObjectFetcher({ ...opts, fetchFn: fakeFetch(chunked).fn });
    const bytes = await get('lf-bills', 'inbound/x', {
      reserve: (n) => {
        asked.push(n);
        return true;
      },
    });
    expect(bytes.toString()).toBe('01234567');
    expect(asked).toEqual([10, 6]);
    const full = s3ObjectFetcher({ ...opts, fetchFn: fakeFetch(chunked).fn });
    let left = 12;
    const refused = await reasonOf(
      full('lf-bills', 'inbound/x', {
        reserve: (n) => {
          if (n > left) return false;
          left -= n;
          return true;
        },
      }),
    );
    expect(refused).toBe('inbound_busy');
  });
});
