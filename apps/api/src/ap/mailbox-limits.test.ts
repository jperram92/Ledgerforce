/**
 * SS-PLAT-207 — limits on the bills mailbox routes (T-0237 security review r13 F1, F6; ADR-0111
 * addendum; DL-0997, DL-0999): at most N Tests run at once in the process and one per company;
 * per company, Tests and saves are limited per minute (fixed window).
 */
import { describe, expect, it } from 'vitest';
import { MailboxLimits } from './mailbox-limits.ts';

describe('SS-PLAT-207: Test connection concurrency', () => {
  it('SS-PLAT-207 one Test per company and at most maxConcurrentTests in the process; a slot is freed once', () => {
    const l = new MailboxLimits({ maxConcurrentTests: 2 }, () => 0);
    const a = l.startTest('co-a');
    expect(a).not.toBeNull();
    expect(l.startTest('co-a')).toBeNull();
    const b = l.startTest('co-b');
    expect(b).not.toBeNull();
    expect(l.startTest('co-c')).toBeNull();
    a?.();
    a?.(); // a second release is harmless: it frees one slot only
    const c = l.startTest('co-c');
    expect(c).not.toBeNull();
    expect(l.startTest('co-a')).toBeNull(); // the process is full again (b and c)
    b?.();
    c?.();
    expect(l.running).toBe(0);
  });
});

describe('SS-PLAT-207: per-company rate limits', () => {
  it('SS-PLAT-207 allows perMinute per company and kind, then answers how long to wait', () => {
    let now = 1_000;
    const l = new MailboxLimits({ testsPerMinute: 3, savesPerMinute: 2 }, () => now);
    for (let i = 0; i < 3; i++) expect(l.hit('test', 'co-a')).toEqual({ allowed: true });
    expect(l.hit('test', 'co-a')).toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(l.hit('test', 'co-b')).toEqual({ allowed: true });
    expect(l.hit('save', 'co-a')).toEqual({ allowed: true });
    expect(l.hit('save', 'co-a')).toEqual({ allowed: true });
    now += 30_500;
    expect(l.hit('save', 'co-a')).toEqual({ allowed: false, retryAfterSeconds: 30 });
    now += 30_000;
    expect(l.hit('test', 'co-a')).toEqual({ allowed: true });
  });

  it('SS-PLAT-207 defaults: 2 Tests at once, 6 Tests and 6 saves a minute per company; the key map is bounded', () => {
    const l = new MailboxLimits({ maxKeys: 3 }, () => 0);
    expect(l.policy).toEqual({
      maxConcurrentTests: 2,
      testsPerMinute: 6,
      savesPerMinute: 6,
      maxKeys: 3,
    });
    for (const co of ['a', 'b', 'c', 'd', 'e']) l.hit('test', co);
    expect(l.size).toBeLessThanOrEqual(3);
  });
});
