/**
 * Queue administration as the pgboss schema owner, lf_migrator (ADR-0008 rule 5, RQ-0033,
 * DL-0153). Never run these with lf_app credentials.
 *
 *  - installQueue: at deploy, right after `pnpm --filter @ledgerforce/db migrate`. Installs or
 *    upgrades pg-boss's tables in schema pgboss (created by migration 0024) and the outbox queues,
 *    then pins the search_path of every pgboss function (T-0330, RQ-0220).
 *  - startMaintenance: a long-running owner instance with pg-boss supervision on: it expires jobs
 *    of crashed workers (so they are redelivered), applies retention, keeps stats partitions.
 *    Its credentials are a security consideration (open question to the product owner).
 */
import { installOutboxQueues, ownerBossOptions, PGBOSS_SCHEMA } from '@ledgerforce/outbox';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { BATCH_RUN_QUEUE } from './batch-jobs.ts';
import { AR_REMINDERS_QUEUE, DAILY_FANOUT_QUEUE } from './daily-jobs.ts';
import { installSecurityNoticeQueues } from './security-notices.ts';

async function assertOwnerRole(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ u: string }>('SELECT current_user AS u');
    if (rows[0]?.u !== 'lf_migrator') {
      throw new Error(`pg-boss is administered as lf_migrator, not ${rows[0]?.u ?? '?'}`);
    }
  } finally {
    await client.end();
  }
}

/**
 * The worker's job queues (T-0120). They are installed at deploy time with the outbox queues,
 * so a worker never consumes a queue that does not exist yet, whichever service starts first.
 * Idempotent.
 */
export async function installJobQueues(owner: PgBoss): Promise<void> {
  for (const name of [DAILY_FANOUT_QUEUE, AR_REMINDERS_QUEUE, BATCH_RUN_QUEUE]) {
    if (!(await owner.getQueue(name))) {
      await owner.createQueue(name, { retryLimit: 3, retryDelay: 300, retryBackoff: true });
    }
  }
  // Security notice delivery (T-0197, ADR-0092): no pg-boss retries, the next minute retries.
  await installSecurityNoticeQueues(owner);
}

/**
 * The one pgboss function left without a pinned search_path (RQ-0220, DL-1341): pg-boss's clock,
 * `pgboss.job_now()`, while its body is exactly the shipped `SELECT pg_catalog.now();` in a
 * SECURITY INVOKER SQL function. That body names no relation, type or operator and calls one
 * schema-qualified function, so no search_path can redirect it. A SET clause would stop the
 * planner from inlining it into the ~100 pg-boss queries that filter on it (a per-row call with a
 * GUC save and restore; 10x slower on a 200k-row scan in the T-0330 measurement). Any other body
 * (a later pg-boss, a TestClock override) is pinned like every other function.
 */
export const PGBOSS_CLOCK_BODY = 'SELECT pg_catalog.now();';

/**
 * Pins `search_path = pg_catalog, pg_temp` on every function in schema pgboss that does not
 * already have exactly that, except the clock above (T-0330, RQ-0220, DL-1340). pg-boss creates
 * its functions without a SET clause and its upgrade migrations re-create them with CREATE OR
 * REPLACE, which resets the setting, so this runs after every install or upgrade instead of once
 * in a SQL migration. The functions name every pgboss relation with its schema, so the pinned
 * path changes no lookup. Idempotent; runs as lf_migrator, which owns the functions. Returns the
 * functions it pinned.
 */
export async function pinPgBossSearchPath(ownerUrl: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ fn: string }>(
      `SELECT p.oid::regprocedure::text AS fn
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         JOIN pg_language l ON l.oid = p.prolang
        WHERE n.nspname = $1 AND p.prokind IN ('f', 'p')
          AND p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
          AND NOT (p.proname = 'job_now' AND p.pronargs = 0 AND l.lanname = 'sql'
                   AND NOT p.prosecdef AND p.proconfig IS NULL
                   AND btrim(regexp_replace(p.prosrc, '\\s+', ' ', 'g')) = $2)
        ORDER BY 1`,
      [PGBOSS_SCHEMA, PGBOSS_CLOCK_BODY],
    );
    for (const { fn } of rows) {
      // fn is regprocedure output: schema-qualified, quoted where needed, argument types only.
      await client.query(`ALTER ROUTINE ${fn} SET search_path = pg_catalog, pg_temp`);
    }
    return rows.map((r) => r.fn);
  } finally {
    await client.end();
  }
}

export async function installQueue(ownerUrl: string): Promise<void> {
  await assertOwnerRole(ownerUrl);
  const boss = new PgBoss(ownerBossOptions(ownerUrl));
  await boss.start();
  try {
    await installOutboxQueues(boss);
    await installJobQueues(boss);
  } finally {
    await boss.stop({ graceful: false });
  }
  await pinPgBossSearchPath(ownerUrl);
}

export async function startMaintenance(
  ownerUrl: string,
  opts: { schedule?: boolean } = {},
): Promise<PgBoss> {
  await assertOwnerRole(ownerUrl);
  // schedule: true runs pg-boss's cron timekeeper (the daily fan-out, ADR-0062, T-0147).
  return new PgBoss(
    ownerBossOptions(ownerUrl, {
      migrate: false,
      supervise: true,
      schedule: opts.schedule ?? false,
    }),
  ).start();
}
