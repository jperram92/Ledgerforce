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
import { installOutboxQueues, ownerBossOptions } from '@ledgerforce/outbox';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { BATCH_RUN_QUEUE } from './batch-jobs.ts';
import { AR_REMINDERS_QUEUE, DAILY_FANOUT_QUEUE } from './daily-jobs.ts';
import { findUnpinnedPgBossFunctions } from './pgboss-pins.ts';
import { installSecurityNoticeQueues } from './security-notices.ts';

export { PGBOSS_CLOCK_BODY } from './pgboss-pins.ts';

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
 * Pins `search_path = pg_catalog, pg_temp` on every function in schema pgboss that does not
 * already have exactly that, except the shipped clock `pgboss.job_now()` (T-0330, RQ-0220,
 * DL-1340, DL-1341; the selection is findUnpinnedPgBossFunctions in pgboss-pins.ts, shared with
 * the start-up check). pg-boss creates its functions without a SET clause and its upgrade
 * migrations re-create them with CREATE OR REPLACE, which resets the setting, so this runs after
 * every install or upgrade instead of once in a SQL migration. The functions name every pgboss
 * relation with its schema, so the pinned path changes no lookup. All or nothing: the loop runs
 * in one transaction (T-0331, review INFO-1, DL-1392). Idempotent; runs as lf_migrator, which
 * owns the functions. Returns the functions it pinned as `schema.name(identity args)`.
 */
export async function pinPgBossSearchPath(ownerUrl: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    try {
      const fns = await findUnpinnedPgBossFunctions(client);
      for (const { name } of fns) {
        // name comes from format('%I.%I(%s)', schema, name, identity args): qualified and quoted.
        await client.query(`ALTER ROUTINE ${name} SET search_path = pg_catalog, pg_temp`);
      }
      await client.query('COMMIT');
      return fns.map((f) => f.name);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    await client.end();
  }
}

/**
 * Installs or upgrades pg-boss and the queues as lf_migrator, then pins the pgboss functions.
 * If the install fails after pg-boss has re-created functions (an upgrade that committed, then a
 * queue that could not be created), the pins are still applied on a best-effort basis before the
 * install error is rethrown (T-0331, review INFO-4, DL-1393); a pin failure on that path is only
 * logged, so the error the deploy reports is the install's.
 */
export async function installQueue(ownerUrl: string): Promise<void> {
  await assertOwnerRole(ownerUrl);
  const boss = new PgBoss(ownerBossOptions(ownerUrl));
  try {
    await boss.start();
    try {
      await installOutboxQueues(boss);
      await installJobQueues(boss);
    } finally {
      await boss.stop({ graceful: false });
    }
  } catch (error) {
    await pinPgBossSearchPath(ownerUrl).catch((pinError: unknown) => {
      console.error(
        `pg-boss search_path pin after a failed install also failed: ${(pinError as Error).message}`,
      );
    });
    throw error;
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
