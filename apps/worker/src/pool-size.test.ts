/**
 * T-0461 AC-3 (DL-1649): the worker's pool bound and that main.ts builds its pool through
 * `createWorkerDb` (size and acquire timeout), not a bare `createDb` without a timeout.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { WORKER_DB_ACQUIRE_TIMEOUT_MS, WORKER_DB_POOL_SIZE } from './pool-size.ts';

describe('SS-PLAT-458 worker pool settings [T-0461]', () => {
  it('SS-PLAT-458 the acquire timeout is finite and longer than a normal wait, and main.ts uses createWorkerDb', () => {
    expect(WORKER_DB_POOL_SIZE).toBe(4);
    expect(WORKER_DB_ACQUIRE_TIMEOUT_MS).toBe(30_000);
    const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
    expect(main).toMatch(/createWorkerDb\(url\)/);
    expect(main).not.toMatch(/\bcreateDb\(/);
  });
});
