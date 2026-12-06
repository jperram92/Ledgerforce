/**
 * The search_path rule every LedgerForce database function follows (T-0323, T-0330, RQ-0217,
 * RQ-0220): pg_catalog first, pg_temp last, and nothing in between except the schemas named in
 * `middle` (app and audit by default, none for the pgboss functions). A schema the application
 * role could create objects in must never appear in a pinned path.
 */

/** The SQL that extracts a pinned search_path from pg_proc (alias `p`); NULL when not pinned. */
export const PINNED_SEARCH_PATH_SQL = `(SELECT substr(c, length('search_path=') + 1)
   FROM unnest(p.proconfig) AS c WHERE c LIKE 'search\\_path=%')`;

/** The schemas LedgerForce functions may list between pg_catalog and pg_temp. */
export const SEARCH_PATH_MIDDLE_SCHEMAS: readonly string[] = ['app', 'audit'];

/**
 * Whether a function's pinned search_path (the text after `search_path=` in proconfig, or null
 * when the function inherits the caller's path) could let an object outside pg_catalog and the
 * allowed schemas shadow what the function names.
 */
export function unsafeSearchPath(
  path: string | null,
  middle: readonly string[] = SEARCH_PATH_MIDDLE_SCHEMAS,
): boolean {
  if (path === null) return true;
  const parts = path.split(',').map((s) => s.trim());
  if (parts.length < 2 || parts[0] !== 'pg_catalog' || parts.at(-1) !== 'pg_temp') return true;
  return parts.slice(1, -1).some((s) => !middle.includes(s));
}
