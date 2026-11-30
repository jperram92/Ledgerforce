/**
 * SS-PLAT-207 — limits on the bills mailbox routes (T-0237 security review r13 F1, F6; ADR-0111
 * addendum; DL-0997, DL-0999): at most N Tests run at once in the process and one per company;
 * per company, Tests and saves are limited per minute (fixed window).
 * SS-PLAT-221 / SS-PLAT-223 (T-0265, RQ-0201): the windows are keyed by tenant and company, and
 * the concurrency slot by tenant (one Test per tenant at a time).
 */
import { describe, expect, it } from 'vitest';
import { MailboxLimits } from './mailbox-limits.ts';

describe('SS-PLAT-207: Test connection concurrency', () => {
  it('SS-PLAT-207 one Test per tenant (so per company) and at most maxConcurrentTests in the process; a slot is freed once', () => {
    const l = new MailboxLimits({ maxConcurrentTests: 2 }, () => 0);
    const a = l.startTest('t-a');
    expect(a).not.toBeNull();
    expect(l.startTest('t-a')).toBeNull();
    const b = l.startTest('t-b');
    expect(b).not.toBeNull();
    expect(l.startTest('t-c')).toBeNull();
    a?.();
    a?.(); // a second release is harmless: it frees one slot only
    const c = l.startTest('t-c');
    expect(c).not.toBeNull();
    expect(l.startTest('t-a')).toBeNull(); // the process is full again (b and c)
    b?.();
    c?.();
    expect(l.running).toBe(0);
  });
});

describe('SS-PLAT-207: per-company rate limits', () => {
  it('SS-PLAT-207 allows perMinute per company and kind, then answers how long to wait', () => {
    let now = 1_000;
    const l = new MailboxLimits({ testsPerMinute: 3, savesPerMinute: 2 }, () => now);
    for (let i = 0; i < 3; i++) expect(l.hit('test', 't-a', 'co-a')).toEqual({ allowed: true });
    expect(l.hit('test', 't-a', 'co-a')).toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(l.hit('test', 't-a', 'co-b')).toEqual({ allowed: true });
    expect(l.hit('save', 't-a', 'co-a')).toEqual({ allowed: true });
    expect(l.hit('save', 't-a', 'co-a')).toEqual({ allowed: true });
    now += 30_500;
    expect(l.hit('save', 't-a', 'co-a')).toEqual({ allowed: false, retryAfterSeconds: 30 });
    now += 30_000;
    expect(l.hit('test', 't-a', 'co-a')).toEqual({ allowed: true });
  });

  it('SS-PLAT-207 defaults: 2 Tests at once, 6 Tests and 6 saves a minute per company; the key map is bounded', () => {
    const l = new MailboxLimits({ maxKeys: 3 }, () => 0);
    expect(l.policy).toEqual({
      maxConcurrentTests: 2,
      testsPerMinute: 6,
      savesPerMinute: 6,
      maxKeys: 3,
      maxKeysPerTenant: 200,
    });
    for (const co of ['a', 'b', 'c', 'd', 'e']) l.hit('test', 't-a', co);
    expect(l.size).toBeLessThanOrEqual(3);
  });
});

describe('SS-PLAT-221: the per-minute limits are keyed by tenant and company (T-0265 R1)', () => {
  it('SS-PLAT-221 another tenant naming the same company UUID fills only its own bucket', () => {
    const l = new MailboxLimits({ testsPerMinute: 2, savesPerMinute: 2 }, () => 0);
    for (let i = 0; i < 5; i++) l.hit('test', 'tenant-intruder', 'co-a');
    for (let i = 0; i < 5; i++) l.hit('save', 'tenant-intruder', 'co-a');
    expect(l.hit('test', 'tenant-intruder', 'co-a').allowed).toBe(false);
    expect(l.hit('test', 'tenant-owner', 'co-a')).toEqual({ allowed: true });
    expect(l.hit('save', 'tenant-owner', 'co-a')).toEqual({ allowed: true });
  });

  it('SS-PLAT-221 a tenant and company that only concatenate alike are different keys', () => {
    const l = new MailboxLimits({ testsPerMinute: 1 }, () => 0);
    expect(l.hit('test', 'a b', 'c').allowed).toBe(true);
    expect(l.hit('test', 'a', 'b c').allowed).toBe(true);
  });
});

describe('SS-PLAT-223: at most one concurrent Test per tenant (T-0265 R3)', () => {
  it('SS-PLAT-223 a tenant with two companies runs one Test at a time; another tenant still gets the second process slot', () => {
    const l = new MailboxLimits({ maxConcurrentTests: 2 }, () => 0);
    const first = l.startTest('t-a');
    expect(first).not.toBeNull();
    expect(l.startTest('t-a')).toBeNull();
    const other = l.startTest('t-b');
    expect(other).not.toBeNull();
    expect(l.running).toBe(2);
    first?.();
    const again = l.startTest('t-a');
    expect(again).not.toBeNull();
    // A slot of another tenant is not affected by t-a's release.
    expect(l.startTest('t-b')).toBeNull();
    again?.();
    other?.();
    expect(l.running).toBe(0);
  });

  it('SS-PLAT-223 the same company UUID under another tenant does not block the owner', () => {
    const l = new MailboxLimits({ maxConcurrentTests: 2 }, () => 0);
    const intruder = l.startTest('t-intruder');
    expect(intruder).not.toBeNull();
    expect(l.startTest('t-owner')).not.toBeNull();
  });
});

describe('SS-PLAT-221 r15 L4: spraying keys cannot reset a live window', () => {
  it('SS-PLAT-221 L4 a live window is never evicted: expired ones are dropped, and a full table refuses new keys until one expires', () => {
    let now = 0;
    const l = new MailboxLimits({ testsPerMinute: 1, maxKeys: 3 }, () => now);
    expect(l.hit('test', 't-a', 'old').allowed).toBe(true);
    now = 30_000;
    expect(l.hit('test', 't-owner', 'co').allowed).toBe(true); // live, now exhausted
    expect(l.hit('test', 't-b', 'x').allowed).toBe(true);
    now = 61_000; // 'old' expired; co and x live
    expect(l.hit('test', 't-c', 'y').allowed).toBe(true); // takes the expired slot
    // The table is full of live windows: a new key waits instead of evicting one.
    expect(l.hit('test', 't-c', 'z')).toEqual({ allowed: false, retryAfterSeconds: 29 });
    expect(l.size).toBe(3);
    expect(l.hit('test', 't-owner', 'co').allowed).toBe(false); // not reset by the spray
    now = 90_000; // co and x expired
    expect(l.hit('test', 't-c', 'z').allowed).toBe(true);
    expect(l.hit('test', 't-owner', 'co').allowed).toBe(true); // its new minute
  });

  it('SS-PLAT-221 L4 one tenant may hold at most maxKeysPerTenant live windows; beyond that it is limited, others are not', () => {
    const l = new MailboxLimits({ maxKeysPerTenant: 3 }, () => 0);
    for (const co of ['a', 'b', 'c']) expect(l.hit('test', 't-spray', co).allowed).toBe(true);
    expect(l.hit('test', 't-spray', 'd')).toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(l.hit('test', 't-spray', 'a').allowed).toBe(true); // its existing windows still count
    expect(l.hit('test', 't-other', 'a').allowed).toBe(true);
    expect(l.policy.maxKeysPerTenant).toBe(3);
    expect(new MailboxLimits().policy.maxKeysPerTenant).toBe(200);
  });
});
