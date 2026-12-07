/**
 * SS-PLAT-308 (T-0235, RQ-0186 F2, DL-1375): upload limits of the bills-inbox webhooks set in the
 * environment are enforced by the running API. The API is built the way main.ts builds it —
 * `createApi(apiOptionsFromEnv(env))` — with Mailgun and SendGrid both configured, so the one
 * limits source of the shared reader (T-0300) is exercised end to end. Requests are signed with a
 * key the API does not hold: an upload the reader lets through answers 401, never 503/408, and
 * nothing is stored. Real PostgreSQL as lf_app.
 */
import 'reflect-metadata';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { mailgunForward } from '@ledgerforce/ap/testing/mailgun';
import { createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';
import { apiOptionsFromEnv } from '../config.ts';

const MAILGUN = '/webhooks/mailgun/messages.mime';
const SENDGRID = '/webhooks/sendgrid/inbound';
const DOMAIN = 'inbound.ledgerforce.test';

let tdb: TestDatabase;
let configured: Api;
let defaults: Api;

const sendgridKey = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  .publicKey.export({ type: 'spki', format: 'der' })
  .toString('base64');

/** A well-formed forward() signed with a key the API does not know (401 once read). */
const unsigned = () =>
  mailgunForward({ key: randomBytes(24).toString('hex'), recipient: `bills-x@${DOMAIN}` });

function rawPost(
  target: Api,
  path: string,
  hold?: { partial: number },
): {
  done: Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>;
  release: () => void;
} {
  const req = unsigned();
  const url = new URL(`${target.url}${path}`);
  let release = () => {};
  const done = new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>(
    (resolve, reject) => {
      const r = httpRequest(
        {
          host: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            'content-type': req.contentType,
            'content-length': String(req.body.length),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              text: Buffer.concat(chunks).toString('utf8'),
            }),
          );
          res.on('error', reject);
        },
      );
      // The server closes the socket after a refusal; the answer has already arrived.
      r.on('error', () => {});
      if (hold) {
        if (hold.partial > 0) r.write(req.body.subarray(0, hold.partial));
        else r.flushHeaders();
        release = () => r.end(req.body.subarray(hold.partial));
      } else {
        r.end(req.body);
      }
    },
  );
  return { done, release: () => release() };
}

const settle = () => new Promise((r) => setTimeout(r, 200));

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  const env = {
    LF_DATABASE_URL: tdb.url('lf_app'),
    LF_PUBLIC_URL: 'http://ledgerforce.localhost:8080',
    LF_MAILGUN_SIGNING_KEY: randomBytes(24).toString('hex'),
    LF_SENDGRID_INBOUND_PUBLIC_KEY: sendgridKey,
    LF_INBOUND_EMAIL_DOMAIN: DOMAIN,
  };
  configured = await createApi({
    ...apiOptionsFromEnv({
      ...env,
      // Two uploads per client instead of 1, first byte within 1 s instead of 3 s.
      LF_INBOUND_MAX_PER_CLIENT: '2',
      LF_INBOUND_FIRST_BYTE_TIMEOUT_MS: '1000',
      // Set but empty, as compose passes an unset one: the default applies.
      LF_INBOUND_MAX_IN_FLIGHT: '',
    }),
    port: 0,
  });
  defaults = await createApi({ ...apiOptionsFromEnv(env), port: 0 });
}, 180_000);

afterAll(async () => {
  await (configured as Api | undefined)?.close();
  await (defaults as Api | undefined)?.close();
  await (tdb as TestDatabase | undefined)?.close();
});

describe('SS-PLAT-308 upload limits from the environment are enforced by the API (T-0235)', () => {
  it('SS-PLAT-308 LF_INBOUND_MAX_PER_CLIENT=2: a second upload from one client across both routes is read; a third answers 503 [T-0235]', async () => {
    const a = rawPost(configured, MAILGUN, { partial: 100 });
    await settle();
    const b = rawPost(configured, SENDGRID, { partial: 100 });
    await settle();
    const c = await rawPost(configured, MAILGUN).done;
    expect({ status: c.status, body: JSON.parse(c.text) as unknown }).toEqual({
      status: 503,
      body: { error: 'inbound_busy' },
    });
    a.release();
    b.release();
    const [ra, rb] = await Promise.all([a.done, b.done]);
    // Both were read in full and reached signature checking.
    expect(ra.status).toBe(401);
    expect([401, 403]).toContain(rb.status);
  });

  it('SS-PLAT-308 control: without the variable the default of one upload per client applies [T-0235]', async () => {
    const a = rawPost(defaults, MAILGUN, { partial: 100 });
    await settle();
    const b = await rawPost(defaults, SENDGRID).done;
    expect({ status: b.status, body: JSON.parse(b.text) as unknown }).toEqual({
      status: 503,
      body: { error: 'inbound_busy' },
    });
    a.release();
    expect((await a.done).status).toBe(401);
  });

  it('SS-PLAT-308 LF_INBOUND_FIRST_BYTE_TIMEOUT_MS=1000: no body byte answers 408 first_byte_timeout after about 1 s, not 3 s [T-0235]', async () => {
    const started = Date.now();
    const res = await rawPost(configured, MAILGUN, { partial: 0 }).done;
    const elapsed = Date.now() - started;
    expect({ status: res.status, body: JSON.parse(res.text) as unknown }).toEqual({
      status: 408,
      body: { error: 'first_byte_timeout' },
    });
    expect(res.headers.connection).toBe('close');
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(2_500);
  });
});
