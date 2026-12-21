/**
 * The worker's lf_app connection pool (apps/worker/src/main.ts).
 * Two render deliveries may each hold a connection for up to the render timeout (T-0390).
 */
export const WORKER_DB_POOL_SIZE = 6;
