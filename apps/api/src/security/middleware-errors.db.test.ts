/**
 * T-0472 (T-0463 residual, RQ-0255 addendum 1 and 2, DL-1671, DL-1722): errors raised before
 * routing by plain Express middleware (Nest's body parsers, URL parameter decoding) are answered
 * and logged without raw request text or a stack. Regression test only: Nest 12.1.2 passes these
 * errors to the global filters (addendum 1), so no new middleware is added.
 *
 * SS-PLAT-460 (extended): with NODE_ENV=production when the API is created (Express then logs
 * `err.stack` from its final handler if an error reaches it), malformed JSON, a malformed URL
 * parameter, a body over the 100 kB limit and an unsupported charset, each carrying a sentinel,
 * keep their status and body, and the captured stdout and stderr hold no sentinel and no stack.
 * Real PostgreSQL as lf_app.
 *
 * T-0486 security review L3 and I4 (DL-1731): malformed JSON whose parser message quotes a piece
 * of the body (to the requester only), an undecodable parameter on a real route (400 from the
 * router's decoding, not 404), a corrupt gzip body and an upload aborted mid-body: nothing raw is
 * logged, at most the one redacted line.
 */
import 'reflect-metadata';
import { connect } from 'node:net';
import { NO_OUTBOX } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

// Built from parts: a UUID fragment and an amount that must never be logged.
const SENTINEL = ['zz', 'raw', 't0472', '0190aaaa', 'beef', '123', '45'].join('_');

let f: LedgerFixture;
let api: Api;

/** Runs `act` with stdout and stderr captured; returns what was written. */
async function capturing(act: (logged: string[]) => Promise<void>): Promise<string> {
  const logged: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const capture =
    (orig: typeof out) =>
    (chunk: unknown, ...rest: unknown[]): boolean => {
      logged.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString());
      return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
    };
  process.stdout.write = capture(out) as typeof process.stdout.write;
  process.stderr.write = capture(err) as typeof process.stderr.write;
  // Vitest intercepts console.* before the stream writes: capture those calls too.
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const saved = methods.map((m) => console[m]);
  for (const m of methods) {
    console[m] = (...args: unknown[]) => {
      logged.push(`${args.map(String).join(' ')}\n`);
    };
  }
  try {
    await act(logged);
    await new Promise<void>((r) => setImmediate(r));
    return logged.join('');
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
    methods.forEach((m, i) => (console[m] = saved[i] ?? console[m]));
  }
}

/** One request with stdout and stderr captured until the answer is read and the server settled. */
async function send(path: string, init: RequestInit) {
  let status = 0;
  let body = '';
  const log = await capturing(async () => {
    const res = await fetch(`${api.url}${path}`, init);
    status = res.status;
    body = await res.text();
  });
  return { status, body, log };
}

/** Waits until a full line was captured (the server logs after the client is gone), at most 5 s. */
function lineLogged(logged: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (logged.join('').includes('\n')) resolve();
      else if (Date.now() - started > 5000) reject(new Error('no line logged within 5 s'));
      else setImmediate(check);
    };
    check();
  });
}

function expectNoLeak(log: string): void {
  for (const leak of [SENTINEL, 'beef', '0190aaaa', '    at ', 'SyntaxError: ', 'URIError']) {
    expect(log).not.toContain(leak);
  }
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000047201');
  const env = process.env['NODE_ENV'];
  process.env['NODE_ENV'] = 'production';
  try {
    api = await createApi({ databaseUrl: f.tdb.url('lf_app'), postingOutbox: NO_OUTBOX });
  } finally {
    if (env === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = env;
  }
  expect((api.app.getHttpAdapter().getInstance() as { get(k: string): unknown }).get('env')).toBe(
    'production',
  );
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

const json = { 'content-type': 'application/json', 'x-request-id': 'req-t0472' };

/** The captured log without terminal colours. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const plain = (log: string) => log.replace(ANSI, '');

describe('SS-PLAT-460 errors raised before routing are logged without raw text or stack [T-0472]', () => {
  it('SS-PLAT-460 malformed JSON carrying a sentinel: 400 with the parser message, nothing logged', async () => {
    const r = await send('/webhooks/stripe', {
      method: 'POST',
      headers: json,
      body: `{"id": "${SENTINEL}", oops`,
    });
    expect({ status: r.status, body: JSON.parse(r.body) as unknown }).toEqual({
      status: 400,
      body: {
        message: 'Expected double-quoted property name in JSON at position 44 (line 1 column 45)',
        error: 'Bad Request',
        statusCode: 400,
      },
    });
    expect(r.log).toBe('');
  });

  it('SS-PLAT-460 an undecodable URL parameter carrying a sentinel: no route matches (404), nothing logged', async () => {
    const path = `/t/%E0%A4%A${SENTINEL}/auth/login`;
    const r = await send(path, { headers: json });
    // Nest's default 404 names the requested path to the requester; nothing reaches the log.
    expect({ status: r.status, body: JSON.parse(r.body) as unknown }).toEqual({
      status: 404,
      body: { message: `Cannot GET ${path}`, error: 'Not Found', statusCode: 404 },
    });
    expect(r.log).toBe('');
  });

  it('SS-PLAT-460 a JSON body over the 100 kB limit carrying a sentinel: 413, one redacted line', async () => {
    const r = await send('/webhooks/stripe', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ id: SENTINEL, pad: 'x'.repeat(200_000) }),
    });
    expect({ status: r.status, body: JSON.parse(r.body) as unknown }).toEqual({
      status: 413,
      body: { statusCode: 413, message: 'request entity too large' },
    });
    expect(plain(r.log)).toMatch(
      /\[ExceptionsHandler\] unexpected error PayloadTooLargeError on POST - \(request req-t0472\)(?: at (?:apps|packages)\/[A-Za-z0-9_./-]+\.(?:ts|js):\d+(?:, (?:apps|packages)\/[A-Za-z0-9_./-]+\.(?:ts|js):\d+)?)?\n$/,
    );
    expect(plain(r.log).split('\n').filter(Boolean)).toHaveLength(1);
    expectNoLeak(r.log);
  });

  it('SS-PLAT-460 an unsupported charset carrying a sentinel: 415, one redacted line', async () => {
    const r = await send('/webhooks/stripe', {
      method: 'POST',
      headers: { ...json, 'content-type': `application/json; charset=${SENTINEL}` },
      body: '{}',
    });
    // body-parser names the charset (upper-cased) to the requester; the log does not.
    expect({ status: r.status, body: JSON.parse(r.body) as unknown }).toEqual({
      status: 415,
      body: { statusCode: 415, message: `unsupported charset "${SENTINEL.toUpperCase()}"` },
    });
    expect(plain(r.log)).toMatch(
      /\[ExceptionsHandler\] unexpected error UnsupportedMediaTypeError on POST - \(request req-t0472\)(?: at (?:apps|packages)\/[A-Za-z0-9_./-]+\.(?:ts|js):\d+(?:, (?:apps|packages)\/[A-Za-z0-9_./-]+\.(?:ts|js):\d+)?)?\n$/,
    );
    expectNoLeak(r.log);
    expect(r.log.toUpperCase()).not.toContain(SENTINEL.toUpperCase());
  });

  it('SS-PLAT-460 T-0486 review L3: malformed JSON whose parser message quotes the body: the piece goes to the requester only, nothing logged', async () => {
    const r = await send('/webhooks/stripe', {
      method: 'POST',
      headers: json,
      body: `${SENTINEL}{`,
    });
    expect({ status: r.status, body: JSON.parse(r.body) as unknown }).toEqual({
      status: 400,
      body: {
        // V8 quotes the first ten characters of the body: a piece of request text, sent back to
        // the requester only (RQ-0255 addendum 3 corrects addendum 2's "a position, not the text").
        message: `Unexpected token 'z', "${SENTINEL.slice(0, 10)}"... is not valid JSON`,
        error: 'Bad Request',
        statusCode: 400,
      },
    });
    expect(r.log).toBe('');
  });

  it('SS-PLAT-460 T-0486 review L3: an undecodable parameter on a real route: 400 from the router, nothing logged', async () => {
    const raw = `%E0%A4%A${SENTINEL}`;
    const r = await send(`/users/${raw}`, { headers: json });
    expect({ status: r.status, body: JSON.parse(r.body) as unknown }).toEqual({
      status: 400,
      body: { message: `Failed to decode param '${raw}'`, error: 'Bad Request', statusCode: 400 },
    });
    expect(r.log).toBe('');
  });

  it('SS-PLAT-460 T-0486 review I4: a corrupt gzip body carrying a sentinel: 400, one redacted line', async () => {
    const r = await send('/webhooks/stripe', {
      method: 'POST',
      headers: { ...json, 'content-encoding': 'gzip' },
      body: `{"id":"${SENTINEL}"}`,
    });
    expect({ status: r.status, body: JSON.parse(r.body) as unknown }).toEqual({
      status: 400,
      body: { statusCode: 400, message: 'incorrect header check' },
    });
    expect(plain(r.log)).toMatch(
      /\[ExceptionsHandler\] unexpected error (?:Error|BadRequestError) Z_DATA_ERROR on POST - \(request req-t0472\)(?: at (?:apps|packages)\/[A-Za-z0-9_./-]+\.(?:ts|js):\d+(?:, (?:apps|packages)\/[A-Za-z0-9_./-]+\.(?:ts|js):\d+)?)?\n$/,
    );
    expect(plain(r.log).split('\n').filter(Boolean)).toHaveLength(1);
    expectNoLeak(r.log);
  });

  it('SS-PLAT-460 T-0486 review I4: an upload aborted mid-body carrying a sentinel: one redacted line', async () => {
    const { port } = new URL(api.url);
    const log = await capturing(async (logged) => {
      const socket = connect(Number(port), '127.0.0.1');
      await new Promise<void>((r) => socket.once('connect', () => r()));
      socket.write(
        [
          'POST /webhooks/stripe HTTP/1.1',
          'Host: 127.0.0.1',
          'Content-Type: application/json',
          'X-Request-Id: req-t0472',
          'Content-Length: 5000',
          '',
          `{"id":"${SENTINEL}",`,
        ].join('\r\n'),
      );
      await new Promise<void>((r) => socket.end(() => r()));
      socket.destroy();
      await lineLogged(logged);
    });
    expect(plain(log)).toMatch(
      /\[ExceptionsHandler\] unexpected error BadRequestError ECONNABORTED on POST - \(request req-t0472\)(?: at (?:apps|packages)\/[A-Za-z0-9_./-]+\.(?:ts|js):\d+(?:, (?:apps|packages)\/[A-Za-z0-9_./-]+\.(?:ts|js):\d+)?)?\n$/,
    );
    expect(plain(log).split('\n').filter(Boolean)).toHaveLength(1);
    expectNoLeak(log);
  });
});
