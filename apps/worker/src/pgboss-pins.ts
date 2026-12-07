/**
 * Placeholder for T-0331 (RED step): the read-only pgboss pin check. Not implemented yet.
 */
import type pg from 'pg';

export interface UnpinnedPgBossFunction {
  name: string;
  searchPath: string | null;
}

export async function findUnpinnedPgBossFunctions(
  _client: Pick<pg.ClientBase, 'query'>,
): Promise<UnpinnedPgBossFunction[]> {
  return [];
}

export async function checkPgBossPins(
  _url: string,
  _log: (line: string) => void = console.error,
): Promise<UnpinnedPgBossFunction[] | null> {
  return [];
}
