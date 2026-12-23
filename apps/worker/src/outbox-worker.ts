/**
 * The outbox consumer (ADR-0008 rule 2, apps/worker AGENTS.md, T-0071). Runs on a runtime
 * (lf_app) pg-boss instance and settles each job itself (`perJobResults`, RQ-0044):
 *  - delivered → `completed`;
 *  - a retryable failure → `failed`: pg-boss retries with backoff (1 min to 6 h) and, after the
 *    tenth retry, moves the job to the dead-letter queue;
 *  - a permanent failure (`retryable === false`) → `deadletter` at once, no retries.
 * Each failed attempt is logged in app.outbox_delivery_failure (tenant transaction, after the
 * attempt rolled back); the job output is only `{ handler, failureId }` (no tenant data in
 * pg-boss). The dead-letter worker (sync-issue-worker.ts) turns dead letters into Sync issues.
 * A worker that dies holding a job loses it for `expireInSeconds`; the owner's supervise pass
 * then puts it back.
 */
import { withTenant, type Database } from '@ledgerforce/db';
import {
  deliver,
  describeFailure,
  OUTBOX_QUEUE,
  parseDeliveryJob,
  recordDeliveryFailure,
  type DeliveryJob,
  type DeliveryResult,
  type FailureOutput,
  type HandlerRegistry,
} from '@ledgerforce/outbox';
import type { Kysely } from 'kysely';
import type { Job, JobResult, PgBoss } from 'pg-boss';
import { safeJobHandler } from './job-errors.ts';

export interface OutboxWorkerOptions {
  boss: PgBoss;
  /** Kysely as lf_app; every delivery runs in withTenant transactions. */
  db: Kysely<Database>;
  registry: HandlerRegistry;
  /**
   * The delivery queue to consume: `outbox.deliver` by default; `outbox.render` for renders
   * (T-0390, DL-1572, DL-1582), with `OUTBOX_RENDER_WORK` (two at once, at most one per tenant in
   * this process).
   */
  queue?: string;
  /** pg-boss workers for this queue in this process (default 1). */
  localConcurrency?: number;
  /** At most this many jobs of one group (tenant) active across all workers (default: no limit). */
  groupConcurrency?: number;
  /**
   * At most this many jobs of one group (tenant) active in this process, counted in memory before
   * any handler runs; holds when workers fetch at the same moment (DL-1582). pg-boss refuses it
   * together with `groupConcurrency`.
   */
  localGroupConcurrency?: number;
  /** Seconds between polls when the queue is empty (pg-boss default 2). */
  pollingIntervalSeconds?: number;
  /** Observability hook, called after a delivery's effects committed (before completion). */
  onDelivered?: (job: Job<DeliveryJob>, result: DeliveryResult) => void;
  /** Observability hook: the disposition handed to pg-boss for each job (before settlement). */
  onResult?: (job: Job<DeliveryJob>, result: JobResult) => void;
}

/** Deliver one job and decide its disposition; never throws for a delivery error. */
export async function processDelivery(
  db: Kysely<Database>,
  registry: HandlerRegistry,
  job: Job<DeliveryJob>,
  onDelivered?: OutboxWorkerOptions['onDelivered'],
): Promise<JobResult> {
  let failedHandler: string | null = null;
  try {
    const data = parseDeliveryJob(job.data);
    const result = await deliver(db, registry, data, {
      onHandlerError: (handler) => {
        failedHandler = handler;
      },
    });
    onDelivered?.(job, result);
    return { id: job.id, status: 'completed' };
  } catch (error) {
    const failure = describeFailure(error);
    if (failedHandler === null) {
      // Not a handler's error (malformed job, event not found, database down): let pg-boss retry.
      return { id: job.id, status: 'failed', output: { error: failure.errorName } };
    }
    const handler: string = failedHandler;
    const data = parseDeliveryJob(job.data);
    const failureId = await withTenant(db, data.tenantId, (trx) =>
      recordDeliveryFailure(trx, {
        eventId: data.eventId,
        handler,
        attempt: job.retryCount + 1,
        failure,
      }),
    );
    const output: FailureOutput = { handler, failureId };
    return { id: job.id, status: failure.retryable ? 'failed' : 'deadletter', output };
  }
}

/** Start consuming an outbox delivery queue; returns the pg-boss worker id (for `offWork`). */
export async function startOutboxWorker(opts: OutboxWorkerOptions): Promise<string> {
  const options = {
    batchSize: 1,
    pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2,
    perJobResults: true,
    ...(opts.localConcurrency === undefined ? {} : { localConcurrency: opts.localConcurrency }),
    ...(opts.groupConcurrency === undefined ? {} : { groupConcurrency: opts.groupConcurrency }),
    ...(opts.localGroupConcurrency === undefined
      ? {}
      : { localGroupConcurrency: opts.localGroupConcurrency }),
  } as const;
  const queue = opts.queue ?? OUTBOX_QUEUE;
  return opts.boss.work<DeliveryJob, JobResult[], typeof options>(
    queue,
    options,
    // T-0479: an error escaping processDelivery (its failure could not be recorded) is stored as
    // class and code only; the per-job results, `deadletter` included, are returned unchanged.
    safeJobHandler(queue, async (jobs) => {
      const results: JobResult[] = [];
      for (const job of jobs) {
        const r = await processDelivery(opts.db, opts.registry, job, opts.onDelivered);
        opts.onResult?.(job, r);
        results.push(r);
      }
      return results;
    }),
  );
}
