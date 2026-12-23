/**
 * What a failed pg-boss job stores (T-0479, DL-1688; T-0458 security review L5).
 *
 * pg-boss 12.37.1 stores the error a job handler throws in `pgboss.job.output` through
 * serialize-error: message, stack, `cause` and every own property (a node-postgres error brings
 * its `detail`, `where`, `table`, ...). The pgboss tables have no RLS, and guard, database and
 * Stripe messages can carry company UUIDs and amounts (DL-1629, DL-1652).
 *
 * `safeJobHandler(queue, handler)` wraps every worker and owner consumer. An error that escapes the
 * handler is replaced by `JobFailure("<queue>: the job failed (<class> [<code>])")`, with class and
 * code from `errorSummary` (strict patterns) and no `cause`. A `JobFailure` thrown on purpose
 * (a message the code built from safe facts) passes through unchanged. The handler still throws,
 * so each queue's retries, retry limit and dead letter behave exactly as before; whatever the
 * handler returns (the outbox worker's per-job results, including `deadletter`) is returned as is.
 */
import { errorSummary } from '@ledgerforce/connector-stripe';

/** A job error whose message holds only safe facts (ids, counts, class and code). */
export class JobFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobFailure';
  }
}

/** The JobFailure stored for an error escaping a job on `queue`: class and code, nothing else. */
export function jobFailureOf(queue: string, error: unknown): JobFailure {
  if (error instanceof JobFailure) return error;
  const { errorClass, errorCode } = errorSummary(error);
  return new JobFailure(
    `${queue}: the job failed (${errorClass}${errorCode ? ` ${errorCode}` : ''})`,
  );
}

/** Wrap a pg-boss work handler so an escaping error is stored as class and code only. */
export function safeJobHandler<H extends (...args: never[]) => Promise<unknown>>(
  queue: string,
  handler: H,
): H {
  const wrapped = async (...args: Parameters<H>): Promise<Awaited<ReturnType<H>>> => {
    try {
      return (await handler(...args)) as Awaited<ReturnType<H>>;
    } catch (error) {
      // No `cause`: serialize-error would store it with its message and stack (DL-1688).
      throw jobFailureOf(queue, error);
    }
  };
  return wrapped as H;
}
