/**
 * Limits on the bills mailbox routes (T-0237 security review r13 F1, F6; ADR-0111 addendum;
 * DL-0997, DL-0999). In this process (the compose MVP runs one API process, like rate-limit.ts):
 * - Test connection holds its request's pool connection while it talks to the mail server, so
 *   at most `maxConcurrentTests` run at once and one per tenant (T-0265 R3, so one tenant with
 *   two companies cannot hold the process cap); beyond that 429 `test_in_progress`.
 * - Per tenant and company, Tests and saves are limited per fixed 60-second window, so a manager
 *   cannot use the deployment's address to guess passwords at someone else's mail server; beyond
 *   that 429 `rate_limited` with Retry-After. The tenant is the request's verified tenant, so a
 *   manager of another tenant who names the company's UUID fills only its own bucket (T-0265 R1,
 *   RQ-0201 Q1).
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
  readonly #tenants = new Set<string>();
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

  /**
   * A slot for one Test in `tenantId`, or null when the process is full or the tenant
   * already runs one (so one per company too); the release frees it once.
   */
  startTest(tenantId: string): (() => void) | null {
    if (this.#running >= this.policy.maxConcurrentTests || this.#tenants.has(tenantId)) {
      return null;
    }
    this.#running += 1;
    this.#tenants.add(tenantId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#running -= 1;
      this.#tenants.delete(tenantId);
    };
  }

  hit(kind: 'test' | 'save', tenantId: string, companyId: string): LimitHit {
    const limit = kind === 'test' ? this.policy.testsPerMinute : this.policy.savesPerMinute;
    // JSON keeps the parts apart: no tenant/company pair can spell another one's key.
    const key = JSON.stringify([kind, tenantId, companyId]);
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
