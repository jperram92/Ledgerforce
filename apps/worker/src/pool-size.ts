/**
 * The worker's lf_app connection pool (apps/worker/src/main.ts). Back to the pre-T-0390 size: a
 * render holds no connection while Chromium runs (T-0438, RQ-0252 F5, DL-1604), so the two render
 * slots only take one briefly to load and to store, like any other consumer.
 *
 * Acquire timeout (T-0461, T-0438 security review L-3, DL-1649): some consumers hold a connection
 * across network I/O (an SMTP send inside the delivery transaction), so every connection can be
 * busy for as long as the SMTP timeouts allow. A checkout then fails after
 * WORKER_DB_ACQUIRE_TIMEOUT_MS with pg-pool's "timeout exceeded when trying to connect", a plain
 * error the outbox retries (1 min → 6 h, then a Sync issue), instead of waiting for ever.
 */
import { createDb, type Database } from '@ledgerforce/db';
import type { Kysely } from 'kysely';

export const WORKER_DB_POOL_SIZE = 4;

/** 30 s: far above a normal checkout, below pg-boss's 5 min job expiry (DL-1649). */
export const WORKER_DB_ACQUIRE_TIMEOUT_MS = 30_000;

/** The worker's pool: WORKER_DB_POOL_SIZE connections with the acquire timeout. */
export function createWorkerDb(
  url: string,
  opts: { acquireTimeoutMs?: number } = {},
): Kysely<Database> {
  return createDb(url, WORKER_DB_POOL_SIZE, {
    acquireTimeoutMs: opts.acquireTimeoutMs ?? WORKER_DB_ACQUIRE_TIMEOUT_MS,
  });
}
