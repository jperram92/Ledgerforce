/**
 * T-0461 security review L-1 (DL-1659): the dead-letter queue `outbox.deliver.dead` is what turns
 * an exhausted delivery into a Sync issue. With pg-boss's defaults (2 retries, no delay) a busy pool
 * (three 30 s acquire timeouts, about 90 s) marked the dead letter `failed` and no Sync issue was
 * ever recorded. It now retries at a fixed 300 s for about 24 h (DL-1669 replaced DL-1659's backoff,
 * whose cap pg-boss does not copy into real dead letters; SS-PLAT-475 checks a real one), and
 * `installOutboxQueues` applies that policy to a queue created by an earlier install, not only to a
 * fresh one.
 * Real PostgreSQL; the owner pg-boss instance of the outbox harness.
 *
 * SS-PLAT-466 — after install, and after re-install over a queue that still has the old defaults,
 *   the dead-letter queue and the jobs sent to it carry OUTBOX_DEAD_LETTER_QUEUE_OPTIONS (fixed
 *   delay, no backoff); the retries span at least 24 h, no gap longer than 5 min.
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

/** Total wait over all retries with a fixed delay (no backoff, so no cap is needed). */
function retryWindowSeconds(o: typeof OUTBOX_DEAD_LETTER_QUEUE_OPTIONS): number {
  return o.retryLimit * o.retryDelay;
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
  it('SS-PLAT-466 the policy retries every 5 min at most, for at least 24 h, without backoff', () => {
    expect(OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryBackoff).toBe(false);
    expect(OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryDelay).toBeLessThanOrEqual(300);
    expect(retryWindowSeconds(OUTBOX_DEAD_LETTER_QUEUE_OPTIONS)).toBeGreaterThanOrEqual(
      24 * 60 * 60,
    );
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
    expect(await jobPolicy(id ?? '')).toMatchObject({
      retry_limit: OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryLimit,
      retry_delay: OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryDelay,
      retry_backoff: false,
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
      retry_delay: OUTBOX_DEAD_LETTER_QUEUE_OPTIONS.retryDelay,
      retry_backoff: false,
    });
  }, 60_000);

  it('SS-PLAT-466 re-installing over the DL-1659 backoff policy turns the backoff off', async () => {
    await h.owner.updateQueue(OUTBOX_DEAD_LETTER_QUEUE, {
      retryLimit: 20,
      retryDelay: 30,
      retryBackoff: true,
      retryDelayMax: 3600,
    });
    await installOutboxQueues(h.owner);
    expect(await h.owner.getQueue(OUTBOX_DEAD_LETTER_QUEUE)).toMatchObject(
      OUTBOX_DEAD_LETTER_QUEUE_OPTIONS,
    );
  }, 60_000);
});
