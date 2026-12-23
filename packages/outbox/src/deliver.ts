/**
 * Consumer side of the transactional outbox (ADR-0008 rule 2, RQ-0033, DL-0152).
 *
 * pg-boss delivers each job at least once. `deliver` makes each handler's effect happen once:
 * per handler, one tenant transaction inserts the inbox row (event, handler) with ON CONFLICT DO
 * NOTHING and runs the handler only if the row is new. The effect and the inbox row commit
 * together; a redelivery finds the row and skips; a failure rolls both back and the job retries.
 * A concurrent second delivery waits on the first's uncommitted inbox row, then skips.
 * Handlers must do their work in `trx`; an effect outside the database (e.g. a Salesforce upsert)
 * must itself be keyed by the event id.
 *
 * Slow pure work (T-0438, RQ-0252, DL-1603): a handler may also have `prepare`, which `deliver` runs
 * before the inbox transaction with no transaction or pooled connection held (it reads through
 * `ctx.read`, a tenant transaction of its own). Its result is passed to `handle` in the inbox
 * transaction, which still does the effect. A short check skips the whole handler when its inbox row
 * already exists; a concurrent delivery may prepare twice, and the loser's inbox insert conflicts and
 * skips, so `prepare` must have no effect. `deliver` enforces that (T-0461, security review L-2,
 * DL-1647, corrected by DL-1661): every `ctx.read` transaction is READ ONLY
 * (`transaction_read_only = on` right after the tenant is set), so a write in `prepare` fails with
 * SQLSTATE 25006 and SET cannot switch the transaction back to read-write. Ending the transaction
 * is guarded too: `commitAndContinue` is refused in a read-only transaction, and if `fn` returns in
 * another transaction than it was given (a raw `COMMIT; BEGIN`), `ctx.read` fails permanently and
 * that transaction is rolled back. Not guarded: any write committed after a raw `COMMIT` stays,
 * although `ctx.read` then fails (for example a `COMMIT` followed by a self-committing statement
 * batch, or a write, `COMMIT`, `BEGIN READ ONLY`) — deliberate code, which review must catch
 * (re-review I-2, DL-1670).
 */
import { withTenant, type Database } from '@ledgerforce/db';
import { sql, type Kysely, type Transaction } from 'kysely';
import { resolveRetriedIssues } from './sync-issues.ts';

export interface DeliveryJob {
  tenantId: string;
  eventId: string;
}

export interface OutboxEvent {
  id: string;
  tenantId: string;
  companyId: string | null;
  topic: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}

/**
 * What `prepare` may use: tenant-scoped reads, each in a READ ONLY transaction that ends before it
 * returns (a write fails; T-0461, DL-1647).
 */
export interface PrepareContext {
  read<T>(fn: (trx: Transaction<Database>) => Promise<T>): Promise<T>;
}

export interface OutboxHandler {
  /** Stable name; the inbox key. Renaming a handler makes it see old events as new. */
  name: string;
  topics: readonly string[];
  /**
   * The effect, in the inbox transaction. `prepared` is what `prepare` returned when the handler
   * has one and `deliver` ran it; it is undefined when the handler is called directly.
   */
  handle(trx: Transaction<Database>, event: OutboxEvent, prepared?: unknown): Promise<void>;
  /**
   * Optional slow, effect-free work run before the inbox transaction with no connection held
   * (T-0438, DL-1603). It may run more than once for one (event, handler).
   */
  prepare?(ctx: PrepareContext, event: OutboxEvent): Promise<unknown>;
}

export interface DeliveryResult {
  /** Handlers whose effect committed in this delivery. */
  handled: string[];
  /** Handlers that had already processed the event (redelivery). */
  skipped: string[];
}

// Same rules as the CHECK constraints of migration 0024.
const HANDLER_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/;
const TOPIC_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class HandlerRegistry {
  readonly #handlers: OutboxHandler[] = [];

  register(handler: OutboxHandler): this {
    if (!HANDLER_RE.test(handler.name) || handler.name.length > 100) {
      throw new TypeError(`outbox: invalid handler name ${JSON.stringify(handler.name)}`);
    }
    if (handler.topics.length === 0 || handler.topics.some((t) => !TOPIC_RE.test(t))) {
      throw new TypeError(`outbox: handler ${handler.name} needs dotted lower-case topics`);
    }
    if (this.#handlers.some((h) => h.name === handler.name)) {
      throw new Error(`outbox: handler ${handler.name} is already registered`);
    }
    this.#handlers.push(handler);
    return this;
  }

  forTopic(topic: string): readonly OutboxHandler[] {
    return this.#handlers.filter((h) => h.topics.includes(topic));
  }
}

/** The job payload is exactly `{ tenantId, eventId }` (ids only; no tenant data in pg-boss). */
export function parseDeliveryJob(data: unknown): DeliveryJob {
  const d = data as Partial<Record<string, unknown>> | null;
  const keys = d && typeof d === 'object' ? Object.keys(d).sort().join(',') : '';
  if (
    keys !== 'eventId,tenantId' ||
    typeof d?.['tenantId'] !== 'string' ||
    typeof d['eventId'] !== 'string' ||
    !UUID_RE.test(d['tenantId']) ||
    !UUID_RE.test(d['eventId'])
  ) {
    throw new TypeError(`outbox: malformed delivery job ${JSON.stringify(data)}`);
  }
  return { tenantId: d['tenantId'], eventId: d['eventId'] };
}

interface EventRow {
  id: string;
  tenant_id: string;
  company_id: string | null;
  topic: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
  created_at: Date;
}

async function loadEvent(trx: Transaction<Database>, eventId: string): Promise<OutboxEvent> {
  const { rows } = await sql<EventRow>`
    SELECT id, tenant_id, company_id, topic, aggregate_type, aggregate_id, payload, created_at
      FROM app.outbox_event WHERE id = ${eventId}`.execute(trx);
  const r = rows[0];
  // Under RLS another tenant's event is simply not there.
  if (!r) throw new Error(`outbox: event ${eventId} not found for this tenant`);
  return {
    id: r.id,
    tenantId: r.tenant_id,
    companyId: r.company_id,
    topic: r.topic,
    aggregateType: r.aggregate_type,
    aggregateId: r.aggregate_id,
    payload: r.payload,
    createdAt: r.created_at,
  };
}

async function inboxRowExists(
  trx: Transaction<Database>,
  eventId: string,
  handler: string,
): Promise<boolean> {
  const { rows } = await sql<{ one: number }>`
    SELECT 1 AS one FROM app.outbox_inbox WHERE event_id = ${eventId} AND handler = ${handler}`.execute(
    trx,
  );
  return rows.length > 0;
}

/** `prepare` ended the read-only transaction it was given (DL-1661); permanent, rolled back. */
export class PrepareTransactionEndedError extends Error {
  readonly retryable = false;
  constructor() {
    super('outbox: prepare ended its read-only transaction; prepare must only read');
    this.name = 'PrepareTransactionEndedError';
  }
}

/**
 * The current transaction's start time and access mode: changes when the transaction does. The
 * start is an epoch value, so session formatting (TimeZone, DateStyle) set in `prepare` does not
 * change it (re-review I-3, DL-1670).
 */
async function transactionMark(trx: Transaction<Database>): Promise<string | undefined> {
  const { rows } = await sql<{ mark: string }>`
    SELECT extract(epoch FROM now())::numeric::text || '/' ||
           current_setting('transaction_read_only') AS mark`.execute(trx);
  return rows[0]?.mark;
}

/**
 * `ctx.read` of `prepare`: a tenant transaction made read-only before `fn` runs (DL-1647), checked
 * after `fn` to be the same read-only transaction (DL-1661).
 */
function readOnlyContext(db: Kysely<Database>, tenantId: string): PrepareContext {
  return {
    read: (fn) =>
      withTenant(db, tenantId, async (trx) => {
        await sql`SET LOCAL transaction_read_only = on`.execute(trx);
        const before = await transactionMark(trx);
        const result = await fn(trx);
        if ((await transactionMark(trx)) !== before) throw new PrepareTransactionEndedError();
        return result;
      }),
  };
}

/** One handler, at most once: true if its effect committed now, false if it had already run. */
async function deliverToHandler(
  db: Kysely<Database>,
  tenantId: string,
  event: OutboxEvent,
  handler: OutboxHandler,
): Promise<boolean> {
  let prepared: unknown;
  if (handler.prepare) {
    if (await withTenant(db, tenantId, (trx) => inboxRowExists(trx, event.id, handler.name))) {
      return false;
    }
    // No transaction and no pooled connection are held here (RQ-0252 F2).
    prepared = await handler.prepare(readOnlyContext(db, tenantId), event);
  }
  return withTenant(db, tenantId, async (trx) => {
    const { rows } = await sql<{ handler: string }>`
      INSERT INTO app.outbox_inbox (event_id, handler) VALUES (${event.id}, ${handler.name})
      ON CONFLICT DO NOTHING RETURNING handler`.execute(trx);
    if (rows.length === 0) return false;
    await (handler.prepare ? handler.handle(trx, event, prepared) : handler.handle(trx, event));
    return true;
  });
}

export interface DeliverHooks {
  /** Called when a handler's transaction rolled back, before the error is rethrown. */
  onHandlerError?: (handler: string, error: unknown) => void;
}

/**
 * Deliver one event to every handler of its topic, each effect at most once. When every handler
 * has succeeded (now or before), the event's `retried` Sync issues are resolved (T-0071).
 */
export async function deliver(
  db: Kysely<Database>,
  registry: HandlerRegistry,
  job: DeliveryJob,
  hooks: DeliverHooks = {},
): Promise<DeliveryResult> {
  const { tenantId, eventId } = parseDeliveryJob(job);
  const event = await withTenant(db, tenantId, (trx) => loadEvent(trx, eventId));
  const result: DeliveryResult = { handled: [], skipped: [] };
  for (const handler of registry.forTopic(event.topic)) {
    const ran = await deliverToHandler(db, tenantId, event, handler).catch((error: unknown) => {
      hooks.onHandlerError?.(handler.name, error);
      throw error;
    });
    (ran ? result.handled : result.skipped).push(handler.name);
  }
  await withTenant(db, tenantId, (trx) => resolveRetriedIssues(trx, eventId));
  return result;
}
