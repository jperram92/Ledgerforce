/**
 * SS-PLAT-69 — pg-boss is installed and maintained only as the schema owner (T-0030, RQ-0033).
 * `installQueue` runs at deploy right after the SQL migrations; it must refuse any role other
 * than lf_migrator (lf_app must never create or upgrade queue objects, ADR-0008 rule 5) and be
 * safe to run again.
 */
import { createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import {
  OUTBOX_DEAD_LETTER_QUEUE,
  OUTBOX_QUEUE,
  OUTBOX_PAYMENT_LINK_QUEUE,
  OUTBOX_QUEUE_OPTIONS,
  OUTBOX_RENDER_QUEUE,
} from '@ledgerforce/outbox';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BATCH_RUN_QUEUE } from './batch-jobs.ts';
import { AR_REMINDERS_QUEUE, DAILY_FANOUT_QUEUE } from './daily-jobs.ts';
import { installQueue } from './queue-admin.ts';
import { SECURITY_NOTICES_FANOUT_QUEUE, SECURITY_NOTICES_QUEUE } from './security-notices.ts';

let tdb: TestDatabase;

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
});
afterAll(async () => {
  await tdb?.close();
});

const queues = async () =>
  (
    await tdb.admin.query<{ name: string; retry_limit: number; dead_letter: string | null }>(
      `SELECT name, retry_limit, dead_letter FROM pgboss.queue ORDER BY name`,
    )
  ).rows;

describe('SS-PLAT-69 queue install', () => {
  it('SS-PLAT-69 refuses to install as lf_app', async () => {
    await expect(installQueue(tdb.url('lf_app'))).rejects.toThrow(/lf_migrator/);
    const { rows } = await tdb.admin.query(
      `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'pgboss'`,
    );
    expect(rows[0]).toEqual({ n: 0 });
  });

  it('SS-PLAT-69 installs pg-boss, the outbox queues and the job queues (T-0120, T-0197) as lf_migrator, idempotently', async () => {
    await installQueue(tdb.url('lf_migrator'));
    await installQueue(tdb.url('lf_migrator'));
    expect(await queues()).toEqual([
      { name: BATCH_RUN_QUEUE, retry_limit: 3, dead_letter: null },
      { name: AR_REMINDERS_QUEUE, retry_limit: 3, dead_letter: null },
      { name: DAILY_FANOUT_QUEUE, retry_limit: 3, dead_letter: null },
      {
        name: OUTBOX_QUEUE,
        retry_limit: OUTBOX_QUEUE_OPTIONS.retryLimit,
        dead_letter: OUTBOX_DEAD_LETTER_QUEUE,
      },
      {
        // 288 retries every 300 s since T-0461 (DL-1659, DL-1669); was pg-boss's 2.
        name: OUTBOX_DEAD_LETTER_QUEUE,
        retry_limit: 288,
        dead_letter: null,
      },
      {
        // T-0501 security review M3 (DL-1795): payment-link work, same policy as outbox.deliver.
        name: OUTBOX_PAYMENT_LINK_QUEUE,
        retry_limit: OUTBOX_QUEUE_OPTIONS.retryLimit,
        dead_letter: OUTBOX_DEAD_LETTER_QUEUE,
      },
      // T-0390 (DL-1572): renders have their own outbox queue, same policy and dead letter.
      {
        name: OUTBOX_RENDER_QUEUE,
        retry_limit: OUTBOX_QUEUE_OPTIONS.retryLimit,
        dead_letter: OUTBOX_DEAD_LETTER_QUEUE,
      },
      // T-0197 (ADR-0092): no pg-boss retries; the next minute's job is the retry.
      { name: SECURITY_NOTICES_QUEUE, retry_limit: 0, dead_letter: null },
      { name: SECURITY_NOTICES_FANOUT_QUEUE, retry_limit: 0, dead_letter: null },
    ]);
  });
});
