/**
 * The pgboss search_path pins (T-0330, T-0331; RQ-0220): which functions in schema pgboss lack
 * `search_path = pg_catalog, pg_temp`, and a read-only start-up check that reports them.
 *
 * One query decides both what installQueue pins (queue-admin.ts) and what the check reports, so
 * the two can never disagree: every function or procedure in pgboss whose proconfig is not exactly
 * `{search_path=pg_catalog, pg_temp}`, except the clock `pgboss.job_now()` while it is the shipped
 * unpinned SECURITY INVOKER SQL function `SELECT pg_catalog.now();` (DL-1341).
 *
 * Names are built as `schema.name(identity args)` with format('%I.%I(%s)'), so they are qualified
 * and quoted whatever the session's search_path (T-0330 review INFO-3, DL-1392).
 *
 * The check (DL-1390) runs at worker (lf_app) and scheduler (lf_migrator) start. It only reads the
 * catalog (pg_proc is readable by every role) and logs one error line per function with the
 * remedy; it never pins (lf_app could not) and never stops the process: the pins are defence in
 * depth (every pgboss function is SECURITY INVOKER and lf_app has no TEMPORARY), so refusing to
 * start would turn a low finding into an outage of the outbox and the scheduled jobs.
 */
import { PGBOSS_SCHEMA } from '@ledgerforce/outbox';
import pg from 'pg';

/** The shipped body of pg-boss's clock, the one function left unpinned (DL-1341). */
export const PGBOSS_CLOCK_BODY = 'SELECT pg_catalog.now();';

export interface UnpinnedPgBossFunction {
  /** `schema.name(identity args)`, quoted where needed; usable in ALTER ROUTINE. */
  name: string;
  /** The stored search_path, or null when the function uses the caller's. */
  searchPath: string | null;
}

type Queryable = Pick<pg.ClientBase, 'query'>;

/** How long the check waits for the TCP connect and the startup handshake (T-0359, DL-1425). */
export const PIN_CHECK_CONNECT_TIMEOUT_MS = 5_000;
/** The server-side bound on the catalog query, sent as the startup parameter statement_timeout. */
export const PIN_CHECK_STATEMENT_TIMEOUT_MS = 5_000;
/** The client-side bound on the query (a half-open socket gets no server error); just above the
 * server's, so a live server's own statement_timeout error is the one logged. */
export const PIN_CHECK_QUERY_TIMEOUT_MS = 6_000;

/**
 * The check's client settings (T-0331 security review LOW 2, DL-1425). statement_timeout is a
 * client config key, not `options: '-c statement_timeout=…'`: node-pg lets a connection string's
 * own `options` replace the config's, and this way a URL that sets options keeps them.
 */
export function pinCheckClientConfig(url: string): pg.ClientConfig {
  return {
    connectionString: url,
    connectionTimeoutMillis: PIN_CHECK_CONNECT_TIMEOUT_MS,
    statement_timeout: PIN_CHECK_STATEMENT_TIMEOUT_MS,
    query_timeout: PIN_CHECK_QUERY_TIMEOUT_MS,
    keepAlive: true,
  };
}

/** Every pgboss function installQueue pins, in name order. Read-only. */
export async function findUnpinnedPgBossFunctions(
  client: Queryable,
): Promise<UnpinnedPgBossFunction[]> {
  const { rows } = await client.query<UnpinnedPgBossFunction>(
    `SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname,
                              pg_catalog.pg_get_function_identity_arguments(p.oid)) AS name,
            (SELECT pg_catalog.substr(c, 13) FROM pg_catalog.unnest(p.proconfig) AS c
              WHERE c LIKE 'search\\_path=%') AS "searchPath"
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_catalog.pg_language l ON l.oid = p.prolang
      WHERE n.nspname = $1 AND p.prokind IN ('f', 'p')
        AND p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
        AND NOT (p.proname = 'job_now' AND p.pronargs = 0 AND l.lanname = 'sql'
                 AND NOT p.prosecdef AND p.proconfig IS NULL
                 AND pg_catalog.btrim(pg_catalog.regexp_replace(p.prosrc, '\\s+', ' ', 'g')) = $2)
      ORDER BY 1`,
    [PGBOSS_SCHEMA, PGBOSS_CLOCK_BODY],
  );
  return rows;
}

/**
 * The start-up check: logs every function installQueue would pin and returns them; [] when all
 * are pinned; null (after one log line) when the check itself could not run. Never throws.
 * Bounded (T-0359): a database that does not answer the connect, the handshake or the query
 * within PIN_CHECK_CONNECT_TIMEOUT_MS / PIN_CHECK_QUERY_TIMEOUT_MS is logged and start goes on.
 */
export async function checkPgBossPins(
  url: string,
  log: (line: string) => void = console.error,
): Promise<UnpinnedPgBossFunction[] | null> {
  const client = new pg.Client(pinCheckClientConfig(url));
  // A socket error between calls must not become an uncaught 'error' event: the awaited connect
  // or query reports it, and the check never stops the process.
  client.on('error', () => undefined);
  try {
    await client.connect();
    const found = await findUnpinnedPgBossFunctions(client);
    for (const f of found) {
      log(
        `pg-boss function ${f.name} has search_path=${f.searchPath ?? '(caller)'}, not pg_catalog, pg_temp: run install-queue as lf_migrator to pin it again (T-0331, RQ-0220)`,
      );
    }
    return found;
  } catch (error) {
    log(`pg-boss search_path check failed: ${(error as Error).message}`);
    return null;
  } finally {
    await client.end().catch(() => undefined);
  }
}
