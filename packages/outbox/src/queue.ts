/**
 * pg-boss configuration for the outbox (ADR-0008, RQ-0033, DL-0153).
 *
 *  - Schema `pgboss` is created by migration 0024, owned by lf_migrator. pg-boss's own tables are
 *    installed into it by `installOutboxQueues` on an *owner* instance (lf_migrator), right after
 *    the SQL migrations: its construction SQL contains DROP statements our runner rejects, so it
 *    cannot be a plain migration.
 *  - The application (lf_app) uses *runtime* instances: no install, no supervision, no cron,
 *    no instance registry. lf_app holds SELECT/INSERT/UPDATE on the pgboss tables only.
 *  - Supervision (expiring jobs of crashed workers, retention, stats partitions, reindex) is DDL,
 *    so it runs on an owner instance.
 */
import type { ConstructorOptions, Queue } from 'pg-boss';

export const PGBOSS_SCHEMA = 'pgboss';
/** One delivery job per outbox event; the job id is the event id. */
export const OUTBOX_QUEUE = 'outbox.deliver';
/** Exhausted deliveries land here; the Sync issues inbox reads it (design §5.6, follow-up). */
export const OUTBOX_DEAD_LETTER_QUEUE = 'outbox.deliver.dead';

/** Retries back off exponentially from 1 minute, capped at 6 hours (apps/worker AGENTS.md). */
export const OUTBOX_QUEUE_OPTIONS = Object.freeze({
  retryLimit: 10,
  retryDelay: 60,
  retryBackoff: true,
  retryDelayMax: 6 * 60 * 60,
  // A worker that dies holding a job loses it for at most this long (then supervise retries it).
  expireInSeconds: 5 * 60,
  deadLetter: OUTBOX_DEAD_LETTER_QUEUE,
} satisfies Omit<Queue, 'name'>);

/**
 * The dead-letter queue's own retries (T-0461 security review L-1, DL-1659; re-review L-1, DL-1669).
 * Its consumer records the Sync issue in a tenant transaction, so it needs a pooled connection;
 * with pg-boss's defaults (2 retries, no delay) three 30 s acquire timeouts in a row (a busy worker
 * pool, a short database outage) marked the dead letter `failed` and the Sync issue was never
 * recorded. A fixed 300 s delay, 288 retries: about 24 h of attempts, never more than 5 min apart.
 * Not a backoff: when pg-boss 12.37.1 dead-letters a job it copies retry_limit, retry_backoff and
 * retry_delay from this queue but not retry_delay_max, so a backoff would be uncapped on real dead
 * letters. No dead letter of its own: a dead letter that still fails stays `failed` and pg-boss
 * deletes it after the job's deletion_seconds (7 days by default), not the queue's retention; the
 * failure rows in app.outbox_delivery_failure remain.
 */
export const OUTBOX_DEAD_LETTER_QUEUE_OPTIONS = Object.freeze({
  retryLimit: 288,
  retryDelay: 300,
  retryBackoff: false,
} satisfies Omit<Queue, 'name'>);

/**
 * Renders have their own delivery queue (T-0390, RQ-0249 F2, DL-1572, security review M-2): a
 * render holds its consumer for up to 30 s, so it must not hold `outbox.deliver`. Same job shape,
 * retry policy and dead-letter queue as `outbox.deliver`, so Sync issues and one-click retry work
 * unchanged. Each render job is grouped by tenant (pg-boss `group.id` = the tenant id, an id like
 * the job data's) and consumed with `OUTBOX_RENDER_WORK`: two renders at once per worker process, at
 * most one per tenant in that process, so one tenant's backlog cannot starve the others.
 *
 * Security review M-1 (DL-1582): pg-boss's global `groupConcurrency` is a probe inside each fetch
 * statement with no lock on the group, so two workers fetching at the same moment both see no active
 * job of the tenant and both claim one (both slots to one tenant). `localGroupConcurrency` counts in
 * memory before any handler runs and puts a job over the limit back (`restore`, same retry count), so
 * it holds within one process. pg-boss refuses both options together. It does NOT hold across worker
 * processes: running more than one worker container (T-0393) must revisit this (a global mechanism,
 * e.g. a per-tenant advisory lock or one render fetcher per deployment).
 */
export const OUTBOX_RENDER_QUEUE = 'outbox.render';
export const OUTBOX_RENDER_QUEUE_OPTIONS = OUTBOX_QUEUE_OPTIONS;
export const OUTBOX_RENDER_WORK = Object.freeze({ localConcurrency: 2, localGroupConcurrency: 1 });

/**
 * Stripe payment-link work (T-0501 security review M3, DL-1795): the link request, the check and
 * the switch-off of one link. Its own queue, so a worker of a release without the link handlers
 * (which does not consume this queue) never takes such an event. `deliver` counts an event with no
 * handler as delivered, so that worker would otherwise lose the invoice email. The jobs wait here
 * until a worker that has the handlers runs. Same policy and dead letter as `outbox.deliver`.
 */
export const OUTBOX_PAYMENT_LINK_QUEUE = 'outbox.payment_link';
export const OUTBOX_PAYMENT_LINK_QUEUE_OPTIONS = OUTBOX_QUEUE_OPTIONS;

/** Topics delivered through a queue other than `outbox.deliver`; grouped by tenant. */
const TOPIC_QUEUES: Readonly<Record<string, string>> = Object.freeze({
  'documents.invoice_pdf.requested': OUTBOX_RENDER_QUEUE,
  'stripe.payment_link.requested': OUTBOX_PAYMENT_LINK_QUEUE,
  'stripe.payment_link.check': OUTBOX_PAYMENT_LINK_QUEUE,
  'stripe.payment_link.switch_off': OUTBOX_PAYMENT_LINK_QUEUE,
});

export interface DeliveryRoute {
  queue: string;
  group?: { id: string };
}

/** Where the delivery job of an event of `topic` goes (enqueue and one-click retry). */
export function deliveryRoute(topic: string, tenantId: string): DeliveryRoute {
  const queue = Object.hasOwn(TOPIC_QUEUES, topic) ? TOPIC_QUEUES[topic] : undefined;
  return queue ? { queue, group: { id: tenantId } } : { queue: OUTBOX_QUEUE };
}

type Extra = Omit<ConstructorOptions, 'connectionString' | 'schema'>;

/** An lf_app instance: send, fetch, work, complete. Never installs, supervises or schedules. */
export function runtimeBossOptions(
  connectionString: string,
  extra: Extra = {},
): ConstructorOptions {
  return {
    connectionString,
    schema: PGBOSS_SCHEMA,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
    ...extra,
  };
}

/** An lf_migrator instance: installs/upgrades pg-boss's tables and runs maintenance. */
export function ownerBossOptions(connectionString: string, extra: Extra = {}): ConstructorOptions {
  return {
    connectionString,
    schema: PGBOSS_SCHEMA,
    migrate: true,
    createSchema: false,
    supervise: false,
    schedule: false,
    ...extra,
  };
}
