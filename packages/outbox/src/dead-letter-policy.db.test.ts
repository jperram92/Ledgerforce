/**
 * T-0461 security review L-1 (DL-1659): the dead-letter queue `outbox.deliver.dead` is what turns
 * an exhausted delivery into a Sync issue. With pg-boss's defaults (2 retries, no delay) a busy pool
 * (three 30 s acquire timeouts, about 90 s) marked the dead letter `failed` and no Sync issue was
 * ever recorded. It now retries with a delay and backoff for hours, and `installOutboxQueues`
 * applies that policy to a queue created by an earlier install, not only to a fresh one.
 * Real PostgreSQL; the owner pg-boss instance of the outbox harness.
 *
 * SS-PLAT-466 — after install, and after re-install over a queue that still has the old defaults,
 *   the dead-letter queue and the jobs sent to it carry OUTBOX_DEAD_LETTER_QUEUE_OPTIONS (retry
 *   limit ≥ 10, delay ≥ 30 s, backoff, cap); the retries span more than an hour.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installOutboxQueues } from './install.ts';
import { OUTBOX_DEAD_LETTER_QUEUE, OUTBOX_DEAD_LETTER_QUEUE_OPTIONS } from './queue.ts';
import { createOutboxHarness, type OutboxHarness } from './testing/harness.ts';

let f: LedgerFixture;
let h: OutboxHarness;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000046140');
  h = await createOutboxHarness(f.tdb);
}, 120_000);

afterAll(async () => {
  for (const j of (await h?.owner.findJobs(OUTBOX_DEAD_LETTER_QUEUE, { queued: true })) ?? []) {
    await h.owner.cancel(OUTBOX_DEAD_LETTER_QUEUE, j.id);
  }
  await h?.close();
  await f?.close();
});

/** Total wait over all retries, using pg-boss's backoff without jitter (delay · 2^n, capped). */
function retryWindowSeconds(o: typeof OUTBOX_DEAD_LETTER_QUEUE_OPTIONS): number {
  let span = 0;
  for (let n = 0; n < o.retryLimit; n++) span += Math.min(o.retryDelay * 2 ** n, o.retryDelayMax);
  return span;
}

async function jobPolicy(id: string) {
  const { rows } = await f.admin.query<{
    retry_limit: number;
    retry_delay: number;
    retry_backoff: boolean;
    retry_delay_max: number | null;
  }>(
    `SELECT retry_limit, retry_delay, retry_backoff, retry_delay_max
       FROM pgboss.job WHERE name = $1 AND id = $2`,
    [OUTBOX_DEAD_LETTER_QUEUE, id],
  );
  return rows[0];
}

describe('SS-PLAT-466 the dead-letter queue retries long enough to survive a busy pool [T-0461]', () => {
  it('SS-PLAT-466 the policy retries with delay and backoff for more than an hour', () => {
    expect(OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryLimit).toBeGreaterThanOrEqual(10);
    expect(OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryDelay).toBeGreaterThanOrEqual(30);
    expect(OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryBackoff).toBe(true);
    expect(retryWindowSeconds(OUTBOX_DEAD_LETTER_QUEUE_OPTIONS)).toBeGreaterThan(60 * 60);
    expect('deadLetter' in OUTBOX_DEAD_LETTER_QUEUE_OPTIONS).toBe(false);
  });

  it('SS-PLAT-466 a fresh install gives the queue and its jobs the policy', async () => {
    expect(await h.owner.getQueue(OUTBOX_DEAD_LETTER_QUEUE)).toMatchObject(
      OUTBOX_DEAD_LETTER_QUEUE_OPTIONS,
    );
    const id = await h.owner.send(OUTBOX_DEAD_LETTER_QUEUE, {
      tenantId: f.tenantId,
      eventId: randomUUID(),
    });
    expect(await jobPolicy(id ?? '')).toEqual({
      retry_limit: OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryLimit,
      retry_delay: OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryDelay,
      retry_backoff: true,
      retry_delay_max: OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryDelayMax,
    });
  }, 60_000);

  it('SS-PLAT-466 re-installing over a queue with the old defaults upgrades it', async () => {
    // The queue as installs before T-0461 left it: pg-boss defaults (2 retries, no delay).
    await h.owner.updateQueue(OUTBOX_DEAD_LETTER_QUEUE, {
      retryLimit: 2,
      retryDelay: 0,
      retryBackoff: false,
    });
    expect(await h.owner.getQueue(OUTBOX_DEAD_LETTER_QUEUE)).toMatchObject({ retryLimit: 2 });

    await installOutboxQueues(h.owner);

    expect(await h.owner.getQueue(OUTBOX_DEAD_LETTER_QUEUE)).toMatchObject(
      OUTBOX_DEAD_LETTER_QUEUE_OPTIONS,
    );
    const id = await h.owner.send(OUTBOX_DEAD_LETTER_QUEUE, {
      tenantId: f.tenantId,
      eventId: randomUUID(),
    });
    expect(await jobPolicy(id ?? '')).toMatchObject({
      retry_limit: OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryLimit,
      retry_backoff: true,
    });
  }, 60_000);
});
