/**
 * Limits on the bills mailbox routes (T-0237 security review r13 F1, F6; ADR-0111 addendum;
 * DL-0997, DL-0999). In this process (the compose MVP runs one API process, like rate-limit.ts):
 * - Test connection holds its request's pool connection while it talks to the mail server, so
 *   at most `maxConcurrentTests` run at once and one per company; beyond that 429
 *   `test_in_progress`.
 * - Per company, Tests and saves are limited per fixed 60-second window, so a manager cannot use
 *   the deployment's address to guess passwords at someone else's mail server; beyond that 429
 *   `rate_limited` with Retry-After.
 * The window map is bounded (the oldest window is evicted).
 */
export interface MailboxLimitPolicy {
  maxConcurrentTests: number;
  testsPerMinute: number;
  savesPerMinute: number;
  maxKeys: number;
}

export const DEFAULT_MAILBOX_LIMITS: MailboxLimitPolicy = {
  maxConcurrentTests: 2,
  testsPerMinute: 6,
  savesPerMinute: 6,
  maxKeys: 10_000,
};

const WINDOW_MS = 60_000;

export type LimitHit = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export class MailboxLimits {
  readonly policy: MailboxLimitPolicy;
  #running = 0;
  readonly #companies = new Set<string>();
  // Insertion order = window start order, so the first key is the oldest.
  readonly #windows = new Map<string, { start: number; count: number }>();

  constructor(
    policy: Partial<MailboxLimitPolicy> = {},
    private readonly now: () => number = Date.now,
  ) {
    this.policy = { ...DEFAULT_MAILBOX_LIMITS, ...policy };
  }

  get running(): number {
    return this.#running;
  }

  get size(): number {
    return this.#windows.size;
  }

  /** A slot for one Test of `companyId`, or null when full; the release frees it once. */
  startTest(companyId: string): (() => void) | null {
    if (this.#running >= this.policy.maxConcurrentTests || this.#companies.has(companyId)) {
      return null;
    }
    this.#running += 1;
    this.#companies.add(companyId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#running -= 1;
      this.#companies.delete(companyId);
    };
  }

  hit(kind: 'test' | 'save', companyId: string): LimitHit {
    const limit = kind === 'test' ? this.policy.testsPerMinute : this.policy.savesPerMinute;
    const key = `${kind} ${companyId}`;
    const t = this.now();
    const w = this.#windows.get(key);
    if (!w || t - w.start >= WINDOW_MS) {
      this.#windows.delete(key);
      this.#windows.set(key, { start: t, count: 1 });
      while (this.#windows.size > this.policy.maxKeys) {
        const oldest = this.#windows.keys().next().value;
        if (oldest === undefined) break;
        this.#windows.delete(oldest);
      }
      return { allowed: true };
    }
    if (w.count < limit) {
      w.count += 1;
      return { allowed: true };
    }
    return { allowed: false, retryAfterSeconds: Math.ceil((w.start + WINDOW_MS - t) / 1000) };
  }
}
