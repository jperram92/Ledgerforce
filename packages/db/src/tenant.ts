/**
 * Tenant context (design §6.7). Every tenant-scoped unit of work runs inside
 * `withTenant(db, tenantId, fn)`: one transaction whose first statement is
 * `set_config('app.tenant_id', <id>, true)` (the function form of SET LOCAL, which accepts a bind
 * parameter). RLS policies read it with current_setting('app.tenant_id', true); it vanishes at
 * COMMIT/ROLLBACK, so a pooled connection never leaks one tenant's context to the next request.
 *
 * Fail closed (RQ-0013): a *session-level* value (SET app.tenant_id / set_config(..., false))
 * survives the transaction and would become the context for the next user of the connection.
 * Before setting the local value, withTenant checks that none is present and refuses to run if
 * one is. lint rule lf/no-session-tenant-context stops such code being written at all.
 */
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import { createPool, type PoolLogger } from './pool.ts';
import type { Database } from './schema.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function withTenant<DB, T>(
  db: Kysely<DB>,
  tenantId: string,
  fn: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  if (!UUID_RE.test(tenantId)) {
    throw new TypeError(`withTenant: tenantId must be a UUID, got ${JSON.stringify(tenantId)}`);
  }
  return db.transaction().execute(async (trx) => {
    await enterTenant(trx, tenantId);
    return fn(trx);
  });
}

/** The first statements of every tenant transaction: the leak guard, then the local tenant. */
async function enterTenant<DB>(trx: Transaction<DB>, tenantId: string): Promise<void> {
  const leaked = await sql<{ t: string | null }>`
    SELECT nullif(current_setting('app.tenant_id', true), '') AS t`.execute(trx);
  if (leaked.rows[0]?.t) {
    throw new TenantContextLeakError();
  }
  await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
}

/**
 * A commit point inside a `withTenant` transaction (T-0265, ADR-0119): makes everything so far
 * durable, then goes on in a new transaction **on the same connection**, started exactly like
 * `withTenant` (leak guard, local tenant). No second pooled connection is taken (review r13 F1).
 *
 * Security review r15 L1: the probe, COMMIT, BEGIN, the leak guard and the tenant are sent as ONE
 * simple-protocol batch, so no statement queued concurrently on the same connection can run
 * between them (outside a transaction or without a tenant). PostgreSQL stops a batch at the first
 * error: an aborted transaction fails the probe (25P02) and nothing is committed; a session-level
 * tenant found after BEGIN raises in the new transaction, which the caller's rollback ends. The
 * tenant id is inlined only after the UUID check (no parameters in a multi-statement batch).
 * Every other transaction-local setting ends at the commit; the caller sets any it still needs.
 * `withTenant`'s final COMMIT or ROLLBACK then acts on the new transaction. Open savepoints are
 * not visible here: callers refuse those themselves (TenantTx.commit).
 *
 * Refused in a READ ONLY transaction (T-0461 security review L-4, DL-1661): the new transaction would
 * be read-write, so a commit point would let read-only work (the outbox's `prepare`) write. The check
 * runs in the same batch before COMMIT, so nothing is committed when it fails.
 */
export async function commitAndContinue<DB>(trx: Transaction<DB>, tenantId: string): Promise<void> {
  if (!UUID_RE.test(tenantId)) {
    throw new TypeError(
      `commitAndContinue: tenantId must be a UUID, got ${JSON.stringify(tenantId)}`,
    );
  }
  const id = tenantId.toLowerCase();
  try {
    await sql
      .raw(
        `SELECT 1; ` +
          `DO $lf$ BEGIN IF current_setting('transaction_read_only') = 'on' THEN ` +
          `RAISE EXCEPTION USING ERRCODE = '${READ_ONLY_SQLSTATE}', MESSAGE = 'commit point in a read-only transaction'; END IF; END $lf$; ` +
          `COMMIT; BEGIN; ` +
          `DO $lf$ BEGIN IF nullif(current_setting('app.tenant_id', true), '') IS NOT NULL THEN ` +
          `RAISE EXCEPTION USING ERRCODE = '${LEAK_SQLSTATE}', MESSAGE = 'tenant context leak'; END IF; END $lf$; ` +
          `SELECT set_config('app.tenant_id', '${id}', true)`,
      )
      .execute(trx);
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (code === LEAK_SQLSTATE) throw new TenantContextLeakError();
    if (code === READ_ONLY_SQLSTATE) throw new ReadOnlyTransactionError();
    throw e;
  }
}

/** SQLSTATE the commit point's leak guard raises (user-defined class LF). */
const LEAK_SQLSTATE = 'LF001';
/** SQLSTATE the commit point raises in a read-only transaction (DL-1661). */
const READ_ONLY_SQLSTATE = 'LF002';

/** `commitAndContinue` was called in a READ ONLY transaction; nothing was committed (DL-1661). */
export class ReadOnlyTransactionError extends Error {
  readonly retryable = false;
  constructor() {
    super(
      'commitAndContinue: refused in a read-only transaction (it would start a read-write one)',
    );
    this.name = 'ReadOnlyTransactionError';
  }
}

/** A session-level app.tenant_id was found on a pooled connection; tenant work was refused. */
export class TenantContextLeakError extends Error {
  constructor() {
    super(
      'withTenant: a session-level app.tenant_id is set on this connection (it would leak across ' +
        'pooled requests); refusing to run. Only set_config(..., true) inside withTenant is allowed.',
    );
    this.name = 'TenantContextLeakError';
  }
}

/**
 * Kysely instance over a pg Pool. Callers own `destroy()`, which resolves only after every
 * connection has closed, within a bound (createPool, T-0247, T-0278). A connection the server
 * drops (idle or checked out) is logged and replaced, never an uncaught exception: the work on
 * it fails and the next checkout reconnects (T-0275, RQ-0204, DL-1121).
 */
export function createDb(
  connectionString: string,
  poolSize = 10,
  options: {
    logger?: PoolLogger;
    /**
     * How long a checkout may wait for a free (or new) connection before it fails with pg-pool's
     * "timeout exceeded when trying to connect" (pg `connectionTimeoutMillis`). Unset: no bound
     * (T-0461, DL-1649).
     */
    acquireTimeoutMs?: number;
  } = {},
): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: createPool(
        {
          connectionString,
          max: poolSize,
          ...(options.acquireTimeoutMs === undefined
            ? {}
            : { connectionTimeoutMillis: options.acquireTimeoutMs }),
        },
        { connectionErrors: 'log', ...(options.logger ? { logger: options.logger } : {}) },
      ),
    }),
  });
}
