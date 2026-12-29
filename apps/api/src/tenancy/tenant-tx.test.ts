/**
 * SS-PLAT-212 (unit part) — TenantTx.run on an @OwnTransactions route (T-0256 AC-3/AC-5, security
 * review r13 L1 and I2, RQ-0196 F2/F5): each run publishes what its own access check found
 * (permissions, step-up) to the handler, and a run started from inside another run is refused
 * (it would wait for a second pooled connection while holding the first). Parallel runs started by
 * the handler stay allowed. No database: the transaction opener and the check are fakes.
 */
import 'reflect-metadata';
import type { Database } from '@ledgerforce/db';
import type { Permission } from '@ledgerforce/shared/rbac';
import type { Transaction } from 'kysely';
import { describe, expect, it } from 'vitest';
import { AuditTrail, runOutsideTenantTx, scope, TenantTx, type RunAccess } from './tenant-tx.ts';

const fakeTrx = (n: number) => ({ n }) as unknown as Transaction<Database>;

function harness(results: RunAccess[]) {
  let opened = 0;
  const open = async <T>(fn: (trx: Transaction<Database>) => Promise<T>): Promise<T> => {
    opened += 1;
    return fn(fakeTrx(opened));
  };
  let checks = 0;
  const authorize = async (): Promise<RunAccess> => {
    const r = results[checks];
    checks += 1;
    if (!r) throw new Error('no more fake checks');
    return r;
  };
  return { open, authorize, opened: () => opened, checks: () => checks };
}

const access = (perms: Permission[], stepUp: number | null): RunAccess => ({
  access: { userId: 'u1', permissions: new Set(perms) },
  stepUpVerified: stepUp,
});

describe('SS-PLAT-212: TenantTx.run refreshes the access view and refuses nesting', () => {
  const tx = new TenantTx();

  it('SS-PLAT-212 a run replaces the permissions and step-up seen by the handler with its own check', async () => {
    const h = harness([access(['settings.read'], null)]);
    const seen = await runOutsideTenantTx(
      h.open,
      h.authorize,
      access(['settings.read', 'settings.setup.manage'], 300),
      async () => {
        const before = {
          manage: scope().access.permissions.has('settings.setup.manage'),
          stepUp: tx.stepUpVerified(300),
        };
        const inside = await tx.run(async () => ({
          manage: scope().access.permissions.has('settings.setup.manage'),
          stepUp: tx.stepUpVerified(300),
        }));
        const after = {
          manage: scope().access.permissions.has('settings.setup.manage'),
          stepUp: tx.stepUpVerified(300),
        };
        return { before, inside, after };
      },
    );
    expect(seen).toEqual({
      before: { manage: true, stepUp: true },
      inside: { manage: false, stepUp: false },
      after: { manage: false, stepUp: false },
    });
  });

  it('SS-PLAT-212 a fresher check is published too (step-up met only in the later run)', async () => {
    const h = harness([access(['settings.read'], 300)]);
    const seen = await runOutsideTenantTx(
      h.open,
      h.authorize,
      access(['settings.read'], null),
      async () => {
        const before = tx.stepUpVerified(300);
        await tx.run(async () => null);
        return { before, after: tx.stepUpVerified(300) };
      },
    );
    expect(seen).toEqual({ before: false, after: true });
  });

  it('SS-PLAT-212 a run inside a run is refused before it opens a transaction or checks access', async () => {
    const h = harness([access([], null), access([], null)]);
    let innerRan = false;
    const outcome = runOutsideTenantTx(h.open, h.authorize, access([], null), () =>
      tx.run(() =>
        tx.run(async () => {
          innerRan = true;
        }),
      ),
    );
    await expect(outcome).rejects.toThrow(/TenantTx\.run cannot be nested/);
    expect(innerRan).toBe(false);
    expect(h.opened()).toBe(1);
    expect(h.checks()).toBe(1);
  });

  it('SS-PLAT-212 parallel runs from the handler are each checked and allowed', async () => {
    const h = harness([access([], null), access([], null)]);
    const out = await runOutsideTenantTx(h.open, h.authorize, access([], null), () =>
      Promise.all([tx.run(async () => 1), tx.run(async () => 2)]),
    );
    expect(out).toEqual([1, 2]);
    expect(h.opened()).toBe(2);
    expect(h.checks()).toBe(2);
  });

  it('SS-PLAT-212 TenantTx.get still throws inside a run (handlers use the run’s trx argument)', async () => {
    const h = harness([access([], null)]);
    await expect(
      runOutsideTenantTx(h.open, h.authorize, access([], null), () => tx.run(async () => tx.get())),
    ).rejects.toThrow(/use run\(\)/);
  });
});

describe('DL-1855 (security review 2 L1): a mutating own-transactions request counts as audited only once the run that wrote the row has committed [T-0518]', () => {
  const audit = new AuditTrail();
  const tx = new TenantTx();

  it('a run that writes the row and then fails to commit does not count; a committed one does', async () => {
    const h = harness([access([], null), access([], null)]);
    let written = 0;
    let committed = 0;
    let failNext = true;
    // The opener runs the work, then "commits": the first commit fails.
    const open = async <T>(fn: (trx: Transaction<Database>) => Promise<T>): Promise<T> => {
      const r = await h.open(fn);
      if (failNext) {
        failNext = false;
        throw new Error('commit failed');
      }
      return r;
    };
    const extra = {
      recordAudit: async () => {
        written += 1;
      },
      auditCommitted: () => {
        committed += 1;
      },
    };
    await runOutsideTenantTx(
      open,
      h.authorize,
      access([], null),
      async () => {
        // A handler that catches the failed run and goes on.
        await tx.run((trx) => audit.record(trx, { entityType: 'x' })).catch(() => undefined);
        expect({ written, committed }).toEqual({ written: 1, committed: 0 });
        await tx.run((trx) => audit.record(trx, { entityType: 'x' }));
      },
      extra,
    );
    expect({ written, committed }).toEqual({ written: 2, committed: 1 });
  });
});
