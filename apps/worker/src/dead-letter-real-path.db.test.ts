/**
 * T-0461 security re-review L-1 (DL-1669): when pg-boss 12.37.1 dead-letters a failed delivery it
 * copies the dead-letter queue's retry_limit, retry_backoff and retry_delay into the new job but
 * not retry_delay_max, so a backoff policy is uncapped on real dead letters (the wait doubled to
 * days). The dead-letter queue therefore uses a fixed delay. This test dead-letters a real delivery
 * through `startOutboxWorker` (not `owner.send`, which copies the cap) and reads the job pg-boss
 * created. Real PostgreSQL, the outbox harness's pg-boss clock.
 *
 * SS-PLAT-475 — a delivery that fails permanently is dead-lettered as a job with a fixed 300 s delay
 *   (no backoff) and 288 retries: about 24 h of attempts with no gap longer than 5 min, whatever
 *   pg-boss copies.
 */
import { withTenant } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import {
  enqueue,
  HandlerRegistry,
  OUTBOX_DEAD_LETTER_QUEUE,
  OUTBOX_QUEUE,
  type OutboxHandler,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import type { JobResult, PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startOutboxWorker } from './outbox-worker.ts';

let f: LedgerFixture;
let h: OutboxHarness;
let publisher: PgBoss;
const TOPIC = 'probe.t0461.dead_letter';

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000046150');
  h = await createOutboxHarness(f.tdb);
  publisher = await h.startRuntime();
}, 120_000);

afterAll(async () => {
  for (const q of [OUTBOX_QUEUE, OUTBOX_DEAD_LETTER_QUEUE]) {
    for (const j of (await h?.owner.findJobs(q, { queued: true })) ?? [])
      await h.owner.cancel(q, j.id);
  }
  await h?.close();
  await f?.close();
});

describe('SS-PLAT-475 a real dead letter retries at a fixed interval [T-0461]', () => {
  it('SS-PLAT-475 a permanently failing delivery is dead-lettered with 288 retries every 300 s and no backoff', async () => {
    const eventId = await withTenant(h.app, f.tenantId, (trx) =>
      enqueue(trx, publisher, {
        companyId: f.companyId,
        topic: TOPIC,
        aggregateType: 'probe',
        aggregateId: f.companyId,
        payload: {},
      }),
    );
    const failing: OutboxHandler = {
      name: 'probe.permanent_failure',
      topics: [TOPIC],
      async handle() {
        throw Object.assign(new Error('permanent'), { retryable: false });
      },
    };
    const worker = await h.startRuntime();
    let settle: (r: JobResult) => void = () => {};
    const settled = new Promise<JobResult>((r) => {
      settle = r;
    });
    await startOutboxWorker({
      boss: worker,
      db: h.app,
      registry: new HandlerRegistry().register(failing),
      onResult: (j, r) => {
        if (j.id === eventId) settle(r);
      },
    });
    expect((await settled).status).toBe('deadletter');
    await worker.stop({ graceful: true, timeout: 5_000 });

    const { rows } = await f.admin.query<{
      retry_limit: number;
      retry_delay: number;
      retry_backoff: boolean;
      retry_delay_max: number | null;
    }>(
      `SELECT retry_limit, retry_delay, retry_backoff, retry_delay_max
         FROM pgboss.job WHERE name = $1 AND data->>'eventId' = $2`,
      [OUTBOX_DEAD_LETTER_QUEUE, eventId],
    );
    expect(rows).toHaveLength(1);
    const dl = rows[0];
    expect({
      retryLimit: dl?.retry_limit,
      retryDelay: dl?.retry_delay,
      retryBackoff: dl?.retry_backoff,
    }).toEqual({ retryLimit: 288, retryDelay: 300, retryBackoff: false });
    // pg-boss leaves the cap out of a dead letter; a fixed delay does not need one.
    expect(dl?.retry_backoff === false || dl?.retry_delay_max !== null).toBe(true);
  }, 60_000);
});
