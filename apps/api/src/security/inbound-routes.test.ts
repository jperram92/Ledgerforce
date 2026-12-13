/**
 * SS-PLAT-368 / SS-PLAT-369 (api-unit) — the Postmark and SES inbound routes join the shared
 * bills-inbox reader and rate class (T-0224, ADR-0139 rule 2): each route reads only its own media
 * type (Postmark JSON, SES text/plain or JSON as SNS sends it), SES has a 1 MiB ceiling, unconfigured
 * routes are not read, and one limits source covers all four providers.
 */
import { EventEmitter } from 'node:events';
import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import type { DEFAULT_INBOUND_BODY_LIMITS } from './inbound-body.ts';
import { inboundWebhookBody, sharedInboundLimits } from './inbound-body.ts';
import { rateLimitClass } from './rate-limit.ts';

function post(
  mw: ReturnType<typeof inboundWebhookBody>,
  path: string,
  contentType: string,
  body: Buffer,
): { status: number | null; error: unknown; passed: boolean } {
  const req = Object.assign(new EventEmitter(), {
    method: 'POST',
    path,
    headers: { 'content-type': contentType, 'content-length': String(body.length) },
    ip: '203.0.113.9',
    socket: { destroy: () => undefined },
    pause: () => undefined,
  }) as unknown as Request;
  const out = { status: null as number | null, error: undefined as unknown, passed: false };
  const resEmitter = new EventEmitter();
  const res = Object.assign(resEmitter, {
    setHeader: () => res,
    status(code: number) {
      out.status = code;
      return res;
    },
    json(b: { error?: unknown }) {
      out.error = b.error;
      resEmitter.emit('finish');
      resEmitter.emit('close');
      return res;
    },
  }) as unknown as Response;
  const next: NextFunction = () => {
    out.passed = true;
  };
  mw(req, res, next);
  if (out.status === null) {
    req.emit('data', body);
    req.emit('end');
  }
  // The app answers a request the reader passed on, freeing its slot for the next call.
  if (out.passed) {
    resEmitter.emit('finish');
    resEmitter.emit('close');
  }
  return out;
}

const all = { mailgun: true, sendgrid: true, postmark: true, ses: true } as const;

describe('SS-PLAT-368 rate class (ADR-0139 rule 2)', () => {
  it.each([
    ['POST', '/webhooks/postmark/inbound', 'inbound_email'],
    ['POST', '/Webhooks/Postmark/inbound/', 'inbound_email'],
    ['POST', '/webhooks/ses/inbound', 'inbound_email'],
    ['POST', '/WEBHOOKS//SES/inbound', 'inbound_email'],
    ['POST', '/webhooks/postmarkx/inbound', 'webhook'],
    ['POST', '/webhooks/sesx/inbound', 'webhook'],
  ])('%s %s → %s', (method, path, cls) => {
    expect(rateLimitClass(method, path)).toBe(cls);
  });
});

describe('SS-PLAT-368 per-route media types and ceilings (ADR-0139 rule 2)', () => {
  const json = Buffer.from('{"a":1}');

  it('Postmark reads application/json only', () => {
    const mw = inboundWebhookBody(all);
    expect(post(mw, '/webhooks/postmark/inbound', 'application/json', json).passed).toBe(true);
    expect(
      post(mw, '/webhooks/postmark/inbound', 'application/json; charset=utf-8', json).passed,
    ).toBe(true);
    const wrong = post(mw, '/webhooks/postmark/inbound', 'multipart/form-data; boundary=x', json);
    expect([wrong.status, wrong.error]).toEqual([415, 'unsupported_media_type']);
  });

  it('SES reads text/plain (what SNS sends) or application/json, up to 1 MiB', () => {
    const mw = inboundWebhookBody(all);
    expect(post(mw, '/webhooks/ses/inbound', 'text/plain; charset=UTF-8', json).passed).toBe(true);
    expect(post(mw, '/webhooks/ses/inbound', 'application/json', json).passed).toBe(true);
    const form = post(mw, '/webhooks/ses/inbound', 'multipart/form-data; boundary=x', json);
    expect([form.status, form.error]).toEqual([415, 'unsupported_media_type']);
    const big = post(
      mw,
      '/webhooks/ses/inbound',
      'text/plain',
      Buffer.alloc(1024 * 1024 + 1, 0x20),
    );
    expect([big.status, big.error]).toEqual([413, 'payload_too_large']);
  });

  it('Mailgun and SendGrid still read multipart only', () => {
    const mw = inboundWebhookBody(all);
    const j = post(mw, '/webhooks/sendgrid/inbound', 'application/json', json);
    expect([j.status, j.error]).toEqual([415, 'unsupported_media_type']);
    expect(
      post(mw, '/webhooks/mailgun/messages.mime', 'multipart/form-data; boundary=x', json).passed,
    ).toBe(true);
  });

  it('an unconfigured route is not read (the controller answers 503)', () => {
    const mw = inboundWebhookBody({ mailgun: true });
    const r = post(mw, '/webhooks/postmark/inbound', 'text/html', json);
    expect(r).toEqual({ status: null, error: undefined, passed: true });
    expect(post(mw, '/webhooks/ses/inbound', 'text/html', json).passed).toBe(true);
  });
});

describe('SS-PLAT-368 one limits source for all four providers (ADR-0139 rule 2)', () => {
  const cfg = (limits?: Partial<typeof DEFAULT_INBOUND_BODY_LIMITS>) =>
    limits === undefined ? {} : { limits };

  it('equal limits are shared; differing ones refuse to start, naming the setting', () => {
    expect(
      sharedInboundLimits(undefined, undefined, cfg({ maxInFlight: 3 }), cfg({ maxInFlight: 3 })),
    ).toEqual({ maxInFlight: 3 });
    expect(sharedInboundLimits(undefined, undefined, undefined, cfg({ timeoutMs: 9_000 }))).toEqual(
      {
        timeoutMs: 9_000,
      },
    );
    expect(() => sharedInboundLimits(cfg(), undefined, cfg({ maxInFlight: 2 }), undefined)).toThrow(
      /share one body reader.*maxInFlight/,
    );
    expect(() =>
      sharedInboundLimits(
        undefined,
        cfg({ timeoutMs: 9_000 }),
        undefined,
        cfg({ timeoutMs: 8_000 }),
      ),
    ).toThrow(/share one body reader.*timeoutMs/);
  });
});
