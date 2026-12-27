/**
 * The nightly Stripe payout catch-up sweep (T-0402, ADR-0142, RQ-0248, DL-1566).
 *
 * Owner side, as lf_migrator, in the scheduler:
 * - `installStripePayoutSweepSchedule` creates the queue and stores the nightly schedule (UTC). The
 *   deployment has one payout owner (DL-1486), so the schedule's job is the sweep itself: no
 *   per-tenant fan-out, and the job carries no data (pg-boss tables have no RLS).
 *
 * Application side, as lf_app, in the worker (only when LF_STRIPE_SECRET_KEY and the payout owner
 * LF_STRIPE_PAYOUT_TENANT_ID / LF_STRIPE_PAYOUT_COMPANY_ID are set):
 * - `runStripePayoutSweep` lists the owner's paid and failed payouts of the last 30 days (GET only)
 *   and runs each through the webhook's own path (`sweepStripePayouts`): GP-027 for a missed paid
 *   payout, GP-061 for a missed failure, each once. A Stripe or posting error fails the job so
 *   pg-boss retries it (3 times, backoff from 10 minutes); the retry is idempotent.
 *
 * STRIPE_PAYOUT_SWEEP_CRON (16:05 UTC) is 02:05 or 03:05 in Sydney, after the refund sweep.
 *
 * T-0448 (security review L3, L4, I2):
 * - On the job's final attempt (`isFinalSweepAttempt`) each payout that still throws is reported
 *   once per status as a Sync issue (connector-stripe payout-not-posted.ts); earlier attempts only
 *   fail the job. Errors reach the log and the job's stored error as class and code only, never
 *   their text, and the job error carries no `cause` (security review F2).
 * - Without the Stripe key or the payout owner the worker consumes nothing (T-0486, DL-1719): the
 *   unclaimed nightly job is removed by the queue's 20 h retention, 20 to 44 h after it was sent.
 * - T-0493 (DL-1732): the owner's nightly check (`stripe.payouts.sweep.check`, 16:00 UTC) logs a
 *   count when the previous 24 hours' job was never claimed, so a skipped night is visible daily.
 * - T-0500 (security review F3, DL-1806; re-review 2 L2, DL-1816): after every sweep, also one that
 *   fails, with the worker's outbox, the job runs the late-match recheck (`recheckPayoutLateMatches`) in the owner's company: a late match
 *   that never got a Sync issue (an event an older worker completed without a handler) is raised
 *   the next night. Stripe payouts exist only for the payout owner (DL-1486), so this covers them.
 */
import {
  errorSummary,
  recheckPayoutLateMatches,
  sweepStripePayouts,
  type PayoutNotPostedOutbox,
  type PayoutSweepResult,
  type StripeClient,
} from '@ledgerforce/connector-stripe';
import { withTenant, type Database } from '@ledgerforce/db';
import type { PostOptions } from '@ledgerforce/ledger';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { JobFailure, safeJobHandler } from './job-errors.ts';

export const STRIPE_PAYOUT_SWEEP_QUEUE = 'stripe.payouts.sweep';
export const STRIPE_PAYOUT_SWEEP_CRON = '5 16 * * *';
/**
 * T-0493 (T-0486 security review L4, DL-1732): the owner's nightly check that the previous night's
 * payout sweep job was claimed, five minutes before the schedule sends the next one.
 */
export const STRIPE_PAYOUT_SWEEP_CHECK_QUEUE = 'stripe.payouts.sweep.check';
export const STRIPE_PAYOUT_SWEEP_CHECK_CRON = '0 16 * * *';
/**
 * How long the nightly job waits for a configured worker before pg-boss's maintenance may remove it
 * (T-0486, DL-1719): 20 hours, the refund sweep's figure (DL-1689). pg-boss maintains a queue at
 * most once a day, so an unclaimed job is removed 20 to 44 h after it was sent (DL-1692), never
 * failed; a running sweep is never removed. Set on the queue, since the schedule sends the job.
 */
export const STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS = 20 * 3600;

/** Owner instance only (lf_migrator): the queue and the nightly schedule. Idempotent. */
export async function installStripePayoutSweepSchedule(owner: PgBoss): Promise<void> {
  if (!(await owner.getQueue(STRIPE_PAYOUT_SWEEP_QUEUE))) {
    await owner.createQueue(STRIPE_PAYOUT_SWEEP_QUEUE, {
      retryLimit: 3,
      retryDelay: 600,
      retryBackoff: true,
      retentionSeconds: STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS,
    });
  } else {
    // Queues installed before T-0486 kept pg-boss's 14-day default.
    await owner.updateQueue(STRIPE_PAYOUT_SWEEP_QUEUE, {
      retentionSeconds: STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS,
    });
  }
  await owner.schedule(STRIPE_PAYOUT_SWEEP_QUEUE, STRIPE_PAYOUT_SWEEP_CRON, {}, { tz: 'UTC' });
  if (!(await owner.getQueue(STRIPE_PAYOUT_SWEEP_CHECK_QUEUE))) {
    await owner.createQueue(STRIPE_PAYOUT_SWEEP_CHECK_QUEUE, { retryLimit: 1, retryDelay: 600 });
  }
  await owner.schedule(
    STRIPE_PAYOUT_SWEEP_CHECK_QUEUE,
    STRIPE_PAYOUT_SWEEP_CHECK_CRON,
    {},
    { tz: 'UTC' },
  );
}

const DAY_MS = 86_400_000;

/** The check's scheduled time: the last 16:00 UTC at or before `at` (T-0486 re-review 1 R1). */
export function stripePayoutSweepCheckSlot(at: Date): Date {
  const d = new Date(at.getTime());
  const slot = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 16, 0);
  return new Date(slot <= at.getTime() ? slot : slot - DAY_MS);
}

/**
 * Owner instance (T-0493, DL-1732; window DL-1748): how many payout sweep jobs of the night before
 * the check's scheduled 16:00 no worker claimed, logged as one warn line `{level, event:
 * 'stripe.payout_sweep_unclaimed', day, jobs}` (a count and the UTC day only) when not zero. The
 * window is the 24 hours before the last 16:00 UTC at or before `at`; pass the check job's creation
 * time, so a check that runs late (the scheduler stopped after queueing it, or a retry) gives the
 * on-time answer and never counts tonight's job (sent at 16:05). A job still waiting counts; when
 * no job of that window is left at all, the night counts as one: a claimed job stays for days
 * (completed or failed), while an unclaimed one may already be removed by retention (20 to 44 h,
 * DL-1692). A first night after install is counted once too, as for refunds (DL-1693). Reads
 * pg-boss only; returns the count.
 */
export async function checkStripePayoutSweepClaimed(
  owner: PgBoss,
  at: Date,
  log: (line: Record<string, unknown>) => void = (line) => console.log(JSON.stringify(line)),
): Promise<number> {
  const to = stripePayoutSweepCheckSlot(at).getTime();
  const from = to - DAY_MS;
  const recent = (await owner.findJobs(STRIPE_PAYOUT_SWEEP_QUEUE)).filter((j) => {
    const t = new Date(j.createdOn).getTime();
    return t >= from && t < to;
  });
  const waiting = recent.filter((j) => j.state === 'created').length;
  const jobs = recent.length === 0 ? 1 : waiting;
  if (jobs > 0) {
    log({
      level: 'warn',
      event: 'stripe.payout_sweep_unclaimed',
      day: new Date(from).toISOString().slice(0, 10),
      jobs,
    });
  }
  return jobs;
}

/**
 * Owner instance: consume `stripe.payouts.sweep.check` (the check schedule's job). The window is
 * taken from the job's creation time (its scheduled 16:00), not from when it runs (DL-1748).
 */
export async function startStripePayoutSweepCheckWorker(
  owner: PgBoss,
  opts: { readonly log?: (line: Record<string, unknown>) => void } = {},
): Promise<string> {
  return owner.work(
    STRIPE_PAYOUT_SWEEP_CHECK_QUEUE,
    { batchSize: 1, includeMetadata: true },
    safeJobHandler(STRIPE_PAYOUT_SWEEP_CHECK_QUEUE, async (jobs) => {
      for (const job of jobs) {
        await checkStripePayoutSweepClaimed(owner, new Date(job.createdOn), opts.log);
      }
    }),
  );
}

export interface StripePayoutSweepDeps {
  readonly client: Pick<
    StripeClient,
    'listPayouts' | 'listPayoutBalanceTransactions' | 'retrieveBalanceTransaction'
  >;
  readonly mode: 'test' | 'live';
  readonly owner: { readonly tenantId: string; readonly companyId: string };
  readonly posting: PostOptions;
  readonly log: (line: Record<string, unknown>) => void;
  /** T-0448: where a payout that never posts is reported (the worker's outbox). */
  readonly outbox?: PayoutNotPostedOutbox | undefined;
}

/** T-0448: the attempt pg-boss will not retry (retryCount has reached retryLimit). */
export function isFinalSweepAttempt(job: {
  readonly retryCount: number;
  readonly retryLimit: number;
}): boolean {
  return job.retryCount >= job.retryLimit;
}

/** Worker (lf_app): one sweep of the configured owner's payouts; throws so the job is retried. */
export async function runStripePayoutSweep(
  db: Kysely<Database>,
  deps: StripePayoutSweepDeps,
  now: Date,
  opts: { readonly finalAttempt?: boolean } = {},
): Promise<PayoutSweepResult> {
  // T-0500 security re-review 2 L2 (DL-1816): the late-match recheck runs whatever the sweep's
  // outcome, before the job fails, so one payout that cannot be posted does not stop it every night.
  // Its own failure is logged by class and code and never hides the sweep's.
  const recheck = async () => {
    if (!deps.outbox) return;
    const outbox = deps.outbox;
    try {
      const published = await withTenant(db, deps.owner.tenantId, (trx) =>
        recheckPayoutLateMatches(trx, { companyId: deps.owner.companyId, now, outbox }),
      );
      deps.log({
        level: 'info',
        event: 'stripe.payout_late_match_recheck_done',
        published: published.length,
      });
    } catch (error) {
      const { errorClass, errorCode } = errorSummary(error);
      deps.log({
        level: 'error',
        event: 'stripe.payout_late_match_recheck_failed',
        errorClass,
        errorCode,
      });
    }
  };
  let result: PayoutSweepResult;
  try {
    result = await sweepStripePayouts(
      db,
      {
        mode: deps.mode,
        posting: deps.posting,
        log: deps.log,
        payouts: { ...deps.owner, client: deps.client },
        notPosted: opts.finalAttempt && deps.outbox ? { outbox: deps.outbox } : undefined,
      },
      now,
    );
  } catch (error) {
    const { errorClass, errorCode } = errorSummary(error);
    await recheck();
    // Class and code only, and no `cause`: pg-boss stores a failed job's error with
    // serialize-error, which keeps `cause` (its message and stack) in pgboss.job.output, and the
    // pg-boss tables have no RLS (T-0448, security review F2, DL-1629).
    throw new JobFailure(
      `stripe payout sweep: listing the payouts failed (${errorClass}${errorCode ? ` ${errorCode}` : ''}); the job is retried`,
    );
  }
  await recheck();
  if (result.failed.length > 0) {
    throw new JobFailure(
      `stripe payout sweep: ${String(result.failed.length)} payout(s) could not be posted (${result.failed
        .map((f) => f.stripePayoutId)
        .join(', ')}); the job is retried`,
    );
  }
  deps.log({
    level: 'info',
    event: 'stripe.payout_sweep_done',
    arrivalFrom: result.window.arrivalFrom,
    posted: result.outcomes.filter(
      (o) => o.kind === 'payout_posted' || o.kind === 'payout_failure_posted',
    ).length,
    listed: result.outcomes.length,
  });
  return result;
}

/** Worker (lf_app): consume `stripe.payouts.sweep`. */
export async function startStripePayoutSweepWorker(opts: {
  boss: PgBoss;
  db: Kysely<Database>;
  deps: StripePayoutSweepDeps;
}): Promise<string> {
  return opts.boss.work(
    STRIPE_PAYOUT_SWEEP_QUEUE,
    { batchSize: 1, includeMetadata: true },
    safeJobHandler(STRIPE_PAYOUT_SWEEP_QUEUE, async (jobs) => {
      for (const job of jobs) {
        await runStripePayoutSweep(opts.db, opts.deps, new Date(), {
          finalAttempt: isFinalSweepAttempt(job),
        });
      }
    }),
  );
}

/**
 * The worker's payout sweep consumer, chosen by its configuration (T-0486, DL-1719). With the
 * Stripe key and the payout owner (`deps`) it runs the sweep. Without them it consumes nothing and
 * logs one warn line: beside a configured worker, T-0448's no-op consumer completed about half the
 * jobs unswept (as T-0480 found for refunds). The unclaimed job is removed by the queue's retention
 * (`STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS`), never failed. Returns the pg-boss worker id, or null.
 */
export async function startStripePayoutSweepConsumer(opts: {
  boss: PgBoss;
  db: Kysely<Database>;
  deps: StripePayoutSweepDeps | null;
  log: (line: Record<string, unknown>) => void;
}): Promise<string | null> {
  if (opts.deps) {
    return startStripePayoutSweepWorker({ boss: opts.boss, db: opts.db, deps: opts.deps });
  }
  opts.log({
    level: 'warn',
    event: 'stripe.payout_sweep_not_configured',
    retentionSeconds: STRIPE_PAYOUT_SWEEP_RETENTION_SECONDS,
  });
  return Promise.resolve(null);
}
