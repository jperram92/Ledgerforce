/**
 * The worker's lf_app connection pool (apps/worker/src/main.ts). Back to the pre-T-0390 size: a
 * render holds no connection while Chromium runs (T-0438, RQ-0252 F5, DL-1604), so the two render
 * slots only take one briefly to load and to store, like any other consumer.
 */
export const WORKER_DB_POOL_SIZE = 4;
