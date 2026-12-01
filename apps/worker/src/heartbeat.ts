/**
 * The scheduler's health check (T-0147; pool robustness T-0275, RQ-0204, DL-1122).
 *
 * One connection (lf_migrator) runs `SELECT 1`; on success the heartbeat file is touched and the
 * compose healthcheck sees a fresh file. The pool comes from createPool with
 * `connectionErrors: 'log'`: a connection the server drops (restart, failover,
 * pg_terminate_backend) is logged and replaced, the check that hit it fails (no heartbeat), and
 * the process keeps running. end() drains within a bound (T-0247, T-0278).
 */
import { writeFileSync } from 'node:fs';
import { createPool, type DrainingPool, type PoolLogger } from '@ledgerforce/db';

export function heartbeatPool(url: string, logger?: PoolLogger): DrainingPool {
  return createPool(
    { connectionString: url, max: 1 },
    { connectionErrors: 'log', ...(logger ? { logger } : {}) },
  );
}

/** Runs the check; true when the database answered and the heartbeat file was written. */
export async function beat(pool: DrainingPool, file: string): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    writeFileSync(file, new Date().toISOString());
    return true;
  } catch (error) {
    console.error(`scheduler health check failed: ${(error as Error).message}`);
    return false;
  }
}
