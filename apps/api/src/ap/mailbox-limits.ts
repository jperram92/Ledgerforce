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
 * The window map is bounded: expired windows are dropped first, a live one is never evicted
 * (that would reset its bucket); a tenant holds at most `maxKeysPerTenant` live windows and a
 * full table makes new keys wait, 429 with Retry-After (security review r15 L4).
 */
export interface MailboxLimitPolicy {
  maxConcurrentTests: number;
  testsPerMinute: number;
  savesPerMinute: number;
  maxKeys: number;
  /** Live windows one tenant may hold (security review r15 L4). */
  maxKeysPerTenant: number;
}

export const DEFAULT_MAILBOX_LIMITS: MailboxLimitPolicy = {
  maxConcurrentTests: 2,
  testsPerMinute: 6,
  savesPerMinute: 6,
  maxKeys: 10_000,
  maxKeysPerTenant: 200,
};

const WINDOW_MS = 60_000;

export type LimitHit = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export class MailboxLimits {
  readonly policy: MailboxLimitPolicy;
  #running = 0;
  readonly #tenants = new Set<string>();
  // Insertion order = window start order, so the first key is the oldest.
  readonly #windows = new Map<string, { start: number; count: number; tenant: string }>();
  /** Live windows per tenant (r15 L4). */
  readonly #perTenant = new Map<string, number>();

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
    this.#dropExpired(t);
    const w = this.#windows.get(key);
    if (w) {
      if (w.count < limit) {
        w.count += 1;
        return { allowed: true };
      }
      return this.#wait(w.start, t);
    }
    // Security review r15 L4: a live window is never evicted (that would reset its bucket);
    // a tenant may hold only so many, and a full table makes new keys wait.
    if ((this.#perTenant.get(tenantId) ?? 0) >= this.policy.maxKeysPerTenant) {
      const own = [...this.#windows.values()].find((x) => x.tenant === tenantId);
      return this.#wait(own?.start ?? t, t);
    }
    if (this.#windows.size >= this.policy.maxKeys) {
      const oldest = this.#windows.values().next().value;
      return this.#wait(oldest?.start ?? t, t);
    }
    this.#windows.set(key, { start: t, count: 1, tenant: tenantId });
    this.#perTenant.set(tenantId, (this.#perTenant.get(tenantId) ?? 0) + 1);
    return { allowed: true };
  }

  #wait(start: number, t: number): LimitHit {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((start + WINDOW_MS - t) / 1000)),
    };
  }

  /** Windows are kept in start order, so the expired ones are at the front. */
  #dropExpired(t: number): void {
    for (const [key, w] of this.#windows) {
      if (t - w.start < WINDOW_MS) break;
      this.#windows.delete(key);
      const n = (this.#perTenant.get(w.tenant) ?? 1) - 1;
      if (n > 0) this.#perTenant.set(w.tenant, n);
      else this.#perTenant.delete(w.tenant);
    }
  }
}
