/**
 * T-0461 AC-3 (T-0438 security review L-3, DL-1649): the worker's lf_app pool has an acquire
 * timeout. When every connection is held (for example by consumers sending SMTP inside their
 * transaction), a further transaction fails after `acquireTimeoutMs` with an error the outbox
 * treats as retryable, instead of waiting for ever. Real PostgreSQL as lf_app.
 *
 * SS-PLAT-458 — with all WORKER_DB_POOL_SIZE connections held, the next `withTenant` on
 *   `createWorkerDb` rejects within the bound with pg-pool's acquire timeout, which
 *   `isPermanentFailure` classes as retryable; once a holder releases, the pool serves again.
 */
import { withTenant } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { isPermanentFailure } from '@ledgerforce/outbox';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkerDb, WORKER_DB_POOL_SIZE } from './pool-size.ts';

let f: LedgerFixture;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000046130');
}, 120_000);

afterAll(async () => {
  await f?.close();
});

describe('SS-PLAT-458 the worker pool has an acquire timeout [T-0461]', () => {
  it('SS-PLAT-458 with every connection held, a further transaction fails retryably within the bound instead of waiting for ever', async () => {
    const db = createWorkerDb(f.tdb.url('lf_app'), { acquireTimeoutMs: 300 });
    try {
      let releaseAll: () => void = () => {};
      const released = new Promise<void>((r) => {
        releaseAll = r;
      });
      let holding = 0;
      let allHeld: () => void = () => {};
      const held = new Promise<void>((r) => {
        allHeld = r;
      });
      // Holders, like a consumer sending SMTP inside its transaction.
      const holders = Array.from({ length: WORKER_DB_POOL_SIZE }, () =>
        withTenant(db, f.tenantId, async (trx) => {
          await trx.selectNoFrom((eb) => eb.lit(1).as('one')).execute();
          if (++holding === WORKER_DB_POOL_SIZE) allHeld();
          await released;
        }),
      );
      await held;

      const started = Date.now();
      const waitedForever = Symbol('waited for ever');
      const outcome = await Promise.race([
        withTenant(db, f.tenantId, async () => 'got a connection').catch((e: unknown) => e),
        new Promise((r) => setTimeout(() => r(waitedForever), 5_000)),
      ]);
      const elapsed = Date.now() - started;
      releaseAll();
      await Promise.all(holders);

      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toMatch(/timeout exceeded when trying to connect/);
      expect(isPermanentFailure(outcome)).toBe(false);
      expect(elapsed).toBeLessThan(3_000);
      // The pool serves again once the holders are gone.
      expect(await withTenant(db, f.tenantId, async () => 'served')).toBe('served');
    } finally {
      await db.destroy();
    }
  }, 60_000);
});
