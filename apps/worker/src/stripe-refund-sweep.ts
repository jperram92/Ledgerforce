/**
 * The nightly sweep for Stripe refunds that no refund document records (T-0208, ADR-0103,
 * RQ-0185), following the daily fan-out of ADR-0062.
 *
 * Owner side, as lf_migrator, in the scheduler:
 * - `installStripeRefundSweepSchedule` stores the nightly schedule (UTC) and creates the queues.
 * - `fanOutStripeRefundSweep` sends one `stripe.refunds.sweep` job per active tenant and UTC day;
 *   the job id is derived from queue, tenant and day, so a second fan-out that day adds nothing.
 *
 * Application side, as lf_app, in the worker (only when Stripe is configured; without the key the
 * worker consumes nothing and unclaimed jobs are removed by retention, T-0480):
 * - `runTenantStripeRefundSweep` lists each company's candidates in one tenant transaction, then
 *   sweeps each document in its own tenant transaction (`sweepStripeRefund`: party lock, read-only
 *   lookup, one `ar.refund.stripe_unrecorded` event per stray document). It records nothing and
 *   creates nothing at Stripe. The event's read-only handler turns it into a Sync issue.
 *   T-0253: it also sweeps paid Stripe documents of the last 120 days (`sweepStripeRefundFailure`)
 *   and publishes one `ar.refund.stripe_failure_unseen` per recorded refund Stripe now reports
 *   failed or canceled; that handler reverses it like the webhook (GP-053), never creating.
 *   A document whose lookup fails (Stripe unreachable) does not stop the others; the job then
 *   fails so pg-boss retries it, and the retry is idempotent (open reports are not repeated).
 *   A database error while planning fails the job with class and code only (T-0459).
 *
 * STRIPE_REFUND_SWEEP_CRON (15:35 UTC) is 01:35 or 02:35 in Sydney, after the daily reminders.
 */
import type { DocumentOutbox } from '@ledgerforce/ar';
import {
  errorSummary,
  stripeFailureSweepCandidates,
  stripeRefundFailedHandler,
  stripeRefundFailureNotPostableHandler,
  stripeRefundFailureUnseenHandler,
  stripeRefundSendHandler,
  stripeRefundUnrecordedHandler,
  stripeRefundSweepCandidates,
  sweepStripeRefund,
  sweepStripeRefundFailure,
  type StripeClient,
  type UnrecordedFinding,
} from '@ledgerforce/connector-stripe';
import { withTenant, type Database } from '@ledgerforce/db';
import type { PostOptions } from '@ledgerforce/ledger';
import type { OutboxHandler } from '@ledgerforce/outbox';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { activeTenantIds, jobId, parseTenantJob } from './daily-jobs.ts';
import { JobFailure, safeJobHandler } from './job-errors.ts';

/**
 * The worker's Stripe refund handlers (security review r14 M1). The read-only checks and notices
 * are registered with or without a Stripe key: without one the re-check
 * (`stripe.refund.unrecorded_check`) and the failure sweep check fail permanently with
 * STRIPE_NOT_CONFIGURED, so their reports become Sync issues instead of completing unanswered
 * (which would hold a customer's bank refunds for good, ADR-0113). The send handler too (T-0257):
 * without a key an approval whose send did not happen at approval fails permanently with
 * STRIPE_NOT_CONFIGURED, so it becomes a Sync issue (retried once the key is set, or the refund is
 * cancelled under the usual SEND_NOT_FINISHED rules) instead of completing with nothing sent.
 */
export function stripeRefundHandlers(deps: {
  client: StripeClient | null;
  outbox: DocumentOutbox;
  posting: PostOptions;
}): OutboxHandler[] {
  const out: OutboxHandler[] = [
    stripeRefundFailedHandler(),
    stripeRefundFailureNotPostableHandler(),
    stripeRefundUnrecordedHandler({ client: deps.client }),
    stripeRefundFailureUnseenHandler({
      client: deps.client,
      outbox: deps.outbox,
      posting: deps.posting,
    }),
    stripeRefundSendHandler({ client: deps.client, posting: deps.posting }),
  ] as OutboxHandler[];
  return out;
}

export const STRIPE_REFUND_SWEEP_FANOUT_QUEUE = 'stripe.refunds.sweep.fanout';
export const STRIPE_REFUND_SWEEP_QUEUE = 'stripe.refunds.sweep';
export const STRIPE_REFUND_SWEEP_CRON = '35 15 * * *';

/** Owner instance only (lf_migrator): the queues and the nightly schedule. Idempotent. */
export async function installStripeRefundSweepSchedule(owner: PgBoss): Promise<void> {
  for (const name of [STRIPE_REFUND_SWEEP_FANOUT_QUEUE, STRIPE_REFUND_SWEEP_QUEUE]) {
    if (!(await owner.getQueue(name))) {
      await owner.createQueue(name, { retryLimit: 3, retryDelay: 600, retryBackoff: true });
    }
  }
  await owner.schedule(
    STRIPE_REFUND_SWEEP_FANOUT_QUEUE,
    STRIPE_REFUND_SWEEP_CRON,
    {},
    { tz: 'UTC' },
  );
}

/** Owner instance only: one sweep job per active tenant for the UTC day of `now`. */
export async function fanOutStripeRefundSweep(
  owner: PgBoss,
  ownerUrl: string,
  now: Date,
  log: (line: Record<string, unknown>) => void = (line) => console.log(JSON.stringify(line)),
): Promise<{ tenants: string[]; sent: number; unclaimed: number }> {
  const tenants = await activeTenantIds(ownerUrl);
  const day = now.toISOString().slice(0, 10);
  // T-0480 security review L2: count the previous night's jobs no worker claimed, so a deployment
  // whose workers have no Stripe key (or are down) is visible every night. A job still waiting
  // counts, and so does one that is gone: a claimed job stays (completed or failed) for days,
  // while an unclaimed one may already have been removed by retention (20 to 44 h, DL-1692). A
  // tenant activated since the previous fan-out, or a first night, is counted once too (DL-1693).
  const previous = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  let unclaimed = 0;
  for (const tenantId of tenants) {
    const job = await owner.getJobById(
      STRIPE_REFUND_SWEEP_QUEUE,
      jobId(STRIPE_REFUND_SWEEP_QUEUE, tenantId, previous),
    );
    if (!job || job.state === 'created') unclaimed += 1;
  }
  if (unclaimed > 0) {
    log({ level: 'warn', event: 'stripe.refund_sweep_unclaimed', day: previous, jobs: unclaimed });
  }
  let sent = 0;
  for (const tenantId of tenants) {
    const id = await owner.send(
      STRIPE_REFUND_SWEEP_QUEUE,
      { tenantId },
      // T-0480: a job no keyed worker claims is removed, never failed, by pg-boss maintenance
      // 20 to 44 h after it was sent (DL-1692).
      {
        id: jobId(STRIPE_REFUND_SWEEP_QUEUE, tenantId, day),
        retentionSeconds: STRIPE_REFUND_SWEEP_RETENTION_SECONDS,
      },
    );
    if (id) sent += 1;
  }
  return { tenants, sent, unclaimed };
}

/** What the sweep reported for one document (T-0253 adds failures Stripe reports late). */
export type SweepFinding = UnrecordedFinding | 'failed_at_stripe';

export interface TenantStripeRefundSweep {
  readonly companies: {
    companyId: string;
    swept: number;
    reported: { refundId: string; finding: SweepFinding }[];
    failed: number;
  }[];
}

/** Worker (lf_app): sweep every company of one tenant; one tenant transaction per document. */
export async function runTenantStripeRefundSweep(
  db: Kysely<Database>,
  deps: {
    client: StripeClient;
    outbox: DocumentOutbox;
    /** T-0479: where a document that could not be checked is logged (default: stdout JSON). */
    log?: ((line: Record<string, unknown>) => void) | undefined;
  },
  tenant: unknown,
): Promise<TenantStripeRefundSweep> {
  const { tenantId } = parseTenantJob({ tenantId: tenant });
  const log = deps.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  // T-0479 (review I3): each document that could not be checked is logged with ids, class and
  // code only, so a failed night can be diagnosed without raw error text.
  const documentFailed = (
    check: 'unrecorded' | 'failure',
    companyId: string,
    refundId: string,
    error: unknown,
  ) => {
    const { errorClass, errorCode } = errorSummary(error);
    log({
      level: 'warn',
      event: 'stripe.refund_sweep_document_failed',
      tenantId,
      companyId,
      refundId,
      check,
      errorClass,
      errorCode,
    });
  };
  let plan: { companyId: string; ids: string[]; paid: string[] }[];
  try {
    plan = await withTenant(db, tenantId, async (trx) => {
      const companies = await trx.selectFrom('app.company').select('id').orderBy('id').execute();
      const out: { companyId: string; ids: string[]; paid: string[] }[] = [];
      for (const c of companies) {
        out.push({
          companyId: c.id,
          ids: await stripeRefundSweepCandidates(trx, c.id),
          paid: await stripeFailureSweepCandidates(trx, c.id),
        });
      }
      return out;
    });
  } catch (error) {
    const { errorClass, errorCode } = errorSummary(error);
    // Class and code only, and no `cause`: pg-boss stores a failed job's error with
    // serialize-error (cause, message and stack) in pgboss.job.output, which has no RLS
    // (T-0459, T-0448 security re-review, DL-1652; as DL-1629 for the payout sweep).
    throw new JobFailure(
      `stripe refund sweep: planning the sweep failed (${errorClass}${errorCode ? ` ${errorCode}` : ''}); the job is retried`,
    );
  }
  const companies: TenantStripeRefundSweep['companies'] = [];
  const errors: unknown[] = [];
  for (const p of plan) {
    const reported: { refundId: string; finding: SweepFinding }[] = [];
    let failed = 0;
    for (const refundId of p.ids) {
      try {
        const r = await withTenant(db, tenantId, (trx) =>
          sweepStripeRefund(trx, deps.client, deps.outbox, { companyId: p.companyId, refundId }),
        );
        if (r.published && r.finding) reported.push({ refundId, finding: r.finding });
      } catch (error) {
        failed += 1;
        errors.push(error);
        documentFailed('unrecorded', p.companyId, refundId, error);
      }
    }
    // T-0253: paid documents whose recorded Stripe refund Stripe failed or canceled.
    for (const refundId of p.paid) {
      try {
        const r = await withTenant(db, tenantId, (trx) =>
          sweepStripeRefundFailure(trx, deps.client, deps.outbox, {
            companyId: p.companyId,
            refundId,
          }),
        );
        if (r.published && r.finding) reported.push({ refundId, finding: r.finding });
      } catch (error) {
        failed += 1;
        errors.push(error);
        documentFailed('failure', p.companyId, refundId, error);
      }
    }
    companies.push({
      companyId: p.companyId,
      swept: p.ids.length + p.paid.length,
      reported,
      failed,
    });
  }
  if (errors.length > 0) {
    throw new JobFailure(
      `stripe refund sweep: ${String(errors.length)} document(s) could not be checked with Stripe; the job is retried`,
    );
  }
  return { companies };
}

/** Worker (lf_app): consume `stripe.refunds.sweep`, one tenant per job. */
export async function startStripeRefundSweepWorker(opts: {
  boss: PgBoss;
  db: Kysely<Database>;
  client: StripeClient;
  outbox: DocumentOutbox;
  log?: (line: Record<string, unknown>) => void;
}): Promise<string> {
  return opts.boss.work(
    STRIPE_REFUND_SWEEP_QUEUE,
    { batchSize: 1 },
    safeJobHandler(STRIPE_REFUND_SWEEP_QUEUE, async (jobs) => {
      for (const job of jobs) {
        const { tenantId } = parseTenantJob(job.data);
        await runTenantStripeRefundSweep(opts.db, opts, tenantId);
      }
    }),
  );
}

/**
 * How long an unclaimed tenant sweep job waits before pg-boss's maintenance may remove it (T-0480):
 * 20 hours. pg-boss maintains a queue at most once a day (its default maintenance interval), so a
 * job is removed at the first maintenance after that: 20 to 44 h after it was sent, which is not
 * always before the next night's fan-out (security review L1, DL-1692). A keyless deployment
 * therefore holds at most two waiting jobs per tenant, never failed. A job is removed only while it
 * is still waiting (created or retry); a running sweep is never touched. The nightly fan-out logs
 * how many of the previous night's jobs were never claimed (DL-1693).
 */
export const STRIPE_REFUND_SWEEP_RETENTION_SECONDS = 20 * 3600;

/**
 * The worker's refund sweep consumer, chosen by its Stripe configuration (T-0480, DL-1689). With a
 * client it runs the sweep. Without one it consumes nothing and logs one warn line: a keyless
 * worker beside a keyed one must not complete sweeps the keyed one would run (review L1; T-0459's
 * no-op consumer completed about half of them). Unclaimed jobs are removed by retention
 * (`STRIPE_REFUND_SWEEP_RETENTION_SECONDS`), never failed. Returns the pg-boss worker id, or null.
 */
export async function startStripeRefundSweepConsumer(opts: {
  boss: PgBoss;
  db: Kysely<Database>;
  client: StripeClient | null;
  outbox: DocumentOutbox;
  log: (line: Record<string, unknown>) => void;
}): Promise<string | null> {
  if (opts.client) {
    return startStripeRefundSweepWorker({ ...opts, client: opts.client });
  }
  opts.log({
    level: 'warn',
    event: 'stripe.refund_sweep_not_configured',
    retentionSeconds: STRIPE_REFUND_SWEEP_RETENTION_SECONDS,
  });
  return Promise.resolve(null);
}

/** Owner instance: consume `stripe.refunds.sweep.fanout` (the schedule's job) by fanning out. */
export async function startStripeRefundSweepFanOutWorker(
  owner: PgBoss,
  ownerUrl: string,
): Promise<string> {
  return owner.work(
    STRIPE_REFUND_SWEEP_FANOUT_QUEUE,
    { batchSize: 1 },
    safeJobHandler(STRIPE_REFUND_SWEEP_FANOUT_QUEUE, async () => {
      await fanOutStripeRefundSweep(owner, ownerUrl, new Date());
    }),
  );
}
