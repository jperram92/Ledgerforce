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
 * - Without the Stripe key or the payout owner, `startStripePayoutSweepNoopWorker` consumes the
 *   nightly job as a logged no-op, so unconsumed jobs never pile up on such deployments.
 */
import {
  errorSummary,
  sweepStripePayouts,
  type PayoutNotPostedOutbox,
  type PayoutSweepResult,
  type StripeClient,
} from '@ledgerforce/connector-stripe';
import type { Database } from '@ledgerforce/db';
import type { PostOptions } from '@ledgerforce/ledger';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { JobFailure, safeJobHandler } from './job-errors.ts';

export const STRIPE_PAYOUT_SWEEP_QUEUE = 'stripe.payouts.sweep';
export const STRIPE_PAYOUT_SWEEP_CRON = '5 16 * * *';

/** Owner instance only (lf_migrator): the queue and the nightly schedule. Idempotent. */
export async function installStripePayoutSweepSchedule(owner: PgBoss): Promise<void> {
  if (!(await owner.getQueue(STRIPE_PAYOUT_SWEEP_QUEUE))) {
    await owner.createQueue(STRIPE_PAYOUT_SWEEP_QUEUE, {
      retryLimit: 3,
      retryDelay: 600,
      retryBackoff: true,
    });
  }
  await owner.schedule(STRIPE_PAYOUT_SWEEP_QUEUE, STRIPE_PAYOUT_SWEEP_CRON, {}, { tz: 'UTC' });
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
    // Class and code only, and no `cause`: pg-boss stores a failed job's error with
    // serialize-error, which keeps `cause` (its message and stack) in pgboss.job.output, and the
    // pg-boss tables have no RLS (T-0448, security review F2, DL-1629).
    throw new JobFailure(
      `stripe payout sweep: listing the payouts failed (${errorClass}${errorCode ? ` ${errorCode}` : ''}); the job is retried`,
    );
  }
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
 * Worker without the Stripe key or the payout owner (T-0448, review I2): consume the nightly job
 * as a logged no-op so it never piles up; nothing is listed or posted.
 */
export async function startStripePayoutSweepNoopWorker(opts: {
  boss: PgBoss;
  log: (line: Record<string, unknown>) => void;
}): Promise<string> {
  return opts.boss.work(
    STRIPE_PAYOUT_SWEEP_QUEUE,
    { batchSize: 1 },
    safeJobHandler(STRIPE_PAYOUT_SWEEP_QUEUE, async (jobs) => {
      opts.log({ level: 'warn', event: 'stripe.payout_sweep_not_configured', jobs: jobs.length });
      await Promise.resolve();
    }),
  );
}
