/**
 * T-0142 AC-4 (unit) — route classes and the bounded fixed-window counter behind the rate limit
 * middleware (ADR-0054 rule 4, RQ-0141 F6).
 */
import type { Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RATE_LIMITS,
  FixedWindowLimiter,
  inboundClientKey,
  rateLimitClass,
  rateLimitMiddleware,
} from './rate-limit.ts';

describe('T-0142 rate limit route classes', () => {
  it.each([
    ['GET', '/t/acme/auth/login', 'auth'],
    ['GET', '/auth/callback', 'auth'],
    ['GET', '/auth/step-up', 'auth'],
    ['HEAD', '/auth/callback', 'auth'],
    ['GET', '/Auth//Callback/', 'auth'],
    ['POST', '/webhooks/stripe', 'webhook'],
    ['POST', '/WEBHOOKS/stripe/', 'webhook'],
    ['POST', '/webhooks/mailgun/messages.mime', 'inbound_email'],
    ['POST', '/Webhooks//Mailgun/messages.mime/', 'inbound_email'],
    ['POST', '/webhooks/sendgrid/inbound', 'inbound_email'],
    ['POST', '/WEBHOOKS/SendGrid/inbound/', 'inbound_email'],
    ['POST', '/webhooks/sendgridx/inbound', 'webhook'],
    ['POST', '/auth/logout', 'mutating'],
    ['POST', '/ar/invoices', 'mutating'],
    ['put', '/companies/1', 'mutating'],
    ['PATCH', '/users/1', 'mutating'],
    ['DELETE', '/api-tokens/1', 'mutating'],
    ['GET', '/ar/invoices', null],
    ['GET', '/webhooks/stripe', null],
    ['OPTIONS', '/ar/invoices', null],
    ['GET', '/t/acme/auth/login/extra', null],
  ])('AC-4 %s %s → %s [T-0142]', (method, path, cls) => {
    expect(rateLimitClass(method, path)).toBe(cls);
  });
});

describe('T-0142 fixed-window limiter', () => {
  const policy = { windowMs: 10_000, auth: 2, mutating: 1, webhook: 3 };

  it('AC-4 allows the class limit per key, then refuses with the seconds left in the window [T-0142]', () => {
    let t = 1_000_000;
    const l = new FixedWindowLimiter(policy, () => t);
    expect(l.hit('auth', 'a')).toEqual({ allowed: true });
    // Each (class, key) has its own window, opened by its first hit.
    expect(l.hit('mutating', 'a')).toEqual({ allowed: true });
    t += 2_500;
    expect(l.hit('auth', 'a')).toEqual({ allowed: true });
    expect(l.hit('auth', 'a')).toEqual({ allowed: false, retryAfterSeconds: 8 });
    expect(l.hit('auth', 'b')).toEqual({ allowed: true });
    expect(l.hit('mutating', 'a')).toEqual({ allowed: false, retryAfterSeconds: 8 });
    t += 7_500;
    expect(l.hit('auth', 'a')).toEqual({ allowed: true });
  });

  it('AC-4 Retry-After is at least one second [T-0142]', () => {
    let t = 0;
    const l = new FixedWindowLimiter(policy, () => t);
    l.hit('mutating', 'a');
    t = 9_999;
    expect(l.hit('mutating', 'a')).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });

  it('AC-4 the key map is bounded: the oldest key is evicted, memory never exceeds maxKeys [T-0142]', () => {
    const t = 0;
    const l = new FixedWindowLimiter({ ...policy, maxKeys: 2 }, () => t);
    l.hit('mutating', 'a');
    l.hit('mutating', 'b');
    l.hit('mutating', 'c');
    expect(l.size).toBe(2);
    // 'a' was evicted, so it starts a fresh window; 'c' is still counted.
    expect(l.hit('mutating', 'a')).toEqual({ allowed: true });
    expect(l.hit('mutating', 'c')).toEqual({ allowed: false, retryAfterSeconds: 10 });
  });

  it('AC-5 production defaults are 30 auth, 300 mutating, 600 webhook, 60 inbound email per 60 s [T-0142][T-0215]', () => {
    expect(DEFAULT_RATE_LIMITS).toEqual({
      windowMs: 60_000,
      auth: 30,
      mutating: 300,
      webhook: 600,
      inboundEmail: 60,
      maxKeys: 50_000,
    });
  });

  it('SS-PLAT-177 the inbound email class has its own counter and falls back to the default when unset [T-0215]', () => {
    const l = new FixedWindowLimiter(policy, () => 1_000_000);
    for (let i = 0; i < 60; i++) expect(l.hit('inbound_email', 'mg').allowed).toBe(true);
    expect(l.hit('inbound_email', 'mg').allowed).toBe(false);
    // The Stripe webhook class is unaffected.
    expect(l.hit('webhook', 'mg').allowed).toBe(true);
    const own = new FixedWindowLimiter({ ...policy, inboundEmail: 1 }, () => 1_000_000);
    expect(own.hit('inbound_email', 'mg').allowed).toBe(true);
    expect(own.hit('inbound_email', 'mg').allowed).toBe(false);
  });
});

describe('SS-PLAT-401 the inbound_email class is keyed on the IPv6 /64; every other class keeps the full address [T-0421]', () => {
  const run = (mw: ReturnType<typeof rateLimitMiddleware>, path: string, ip: string): number => {
    let status = 200;
    const res = {
      setHeader: () => res,
      status(code: number) {
        status = code;
        return res;
      },
      json: () => res,
    } as unknown as Response;
    mw({ method: 'POST', path, ip } as unknown as Request, res, () => undefined);
    return status;
  };
  const policy = { ...DEFAULT_RATE_LIMITS, auth: 1, mutating: 1, webhook: 1, inboundEmail: 1 };

  it('SS-PLAT-401 AC-1 two addresses in one /64 share an inbound_email bucket; another /64 has its own [T-0421]', () => {
    const mw = rateLimitMiddleware(new FixedWindowLimiter(policy, () => 1_000_000));
    expect(run(mw, '/webhooks/ses/inbound', '2001:db8:0:7::1')).toBe(200);
    expect(run(mw, '/webhooks/ses/inbound', '2001:db8:0:7:ffff:1:2:3')).toBe(429);
    expect(run(mw, '/webhooks/mailgun/messages.mime', '2001:db8:0:7::9')).toBe(429);
    expect(run(mw, '/webhooks/postmark/inbound', '2001:db8:0:8::1')).toBe(200);
  });

  it('SS-PLAT-401 AC-1 IPv4 stays per address in every class; auth, writes and webhooks stay per IPv6 address [T-0421]', () => {
    const mw = rateLimitMiddleware(new FixedWindowLimiter(policy, () => 1_000_000));
    expect(run(mw, '/webhooks/sendgrid/inbound', '198.51.100.1')).toBe(200);
    expect(run(mw, '/webhooks/sendgrid/inbound', '198.51.100.2')).toBe(200);
    expect(run(mw, '/webhooks/sendgrid/inbound', '::ffff:198.51.100.1')).toBe(429);
    // Offices behind one /64 keep their own sign-in, write and Stripe-webhook buckets (ADR-0054).
    for (const path of ['/t/acme/auth/login', '/invoices', '/webhooks/stripe']) {
      expect(run(mw, path, '2001:db8:0:9::1')).toBe(200);
      expect(run(mw, path, '2001:db8:0:9::2')).toBe(200);
      expect(run(mw, path, '2001:db8:0:9::1')).toBe(429);
    }
  });

  it('SS-PLAT-401 the inbound key is the certificate budget key of the resolved client address [T-0421]', () => {
    const key = (ip: string | undefined) => inboundClientKey({ ip } as unknown as Request);
    expect(key('2001:db8:0:7::1')).toBe('2001:db8:0:7::/64');
    expect(key('[2001:DB8:0:7::abcd]')).toBe('2001:db8:0:7::/64');
    expect(key('::ffff:192.0.2.10')).toBe('192.0.2.10');
    expect(key('192.0.2.10')).toBe('192.0.2.10');
    expect(key(undefined)).toBe('unknown');
  });
});
