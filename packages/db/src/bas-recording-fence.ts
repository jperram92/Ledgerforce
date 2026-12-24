/**
 * The BAS recording fence's lock primitives (DL-1667, ADR-0140 amendment A5). They live here, in
 * the package every module already depends on, so that `@ledgerforce/gl` (which the ledger depends
 * on) can hold the fence when a system role is re-bound (T-0482, DL-1746). The rules for who takes
 * which mode, and when, are documented in `packages/ledger/src/bas-recording-fence.ts`, which
 * re-exports these.
 */
import type { Database } from './schema.ts';
import { sql, type Transaction } from 'kysely';

/** The lock key: the same string the tax module's recordBasLodgement locks exclusively. */
export const basRecordingLockKey = (companyId: string): string =>
  `lf.bas-lodgement:${companyId.toLowerCase()}`;

/** A writer: hold the fence in SHARE mode until commit (waits only while a BAS is being recorded). */
export async function holdBasRecordingFence(
  trx: Transaction<Database>,
  companyId: string,
): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${basRecordingLockKey(companyId)}, 0))`.execute(
    trx,
  );
}

/** A recorder: hold the fence in EXCLUSIVE mode until commit (waits for writers in flight). */
export async function closeBasRecordingFence(
  trx: Transaction<Database>,
  companyId: string,
): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${basRecordingLockKey(companyId)}, 0))`.execute(
    trx,
  );
}

/**
 * A tenant-wide writer of a BAS input (the report time zone, `sod_settings`; T-0482, DL-1746):
 * hold the fence in SHARE mode for every company of the current tenant (RLS), one by one in id
 * order, until commit. It waits while any of them is recording a lodged BAS. Taken before the
 * writer's other statements, it holds only the read lock on `app.company` while it waits, which
 * a recorder never waits for; id order keeps two such writers and the recorders free of cycles
 * (a recorder takes only its own company's fence).
 */
export async function holdBasRecordingFenceForTenant(trx: Transaction<Database>): Promise<void> {
  const ids = (
    await sql<{ id: string }>`SELECT id::text AS id FROM app.company ORDER BY id`.execute(trx)
  ).rows;
  for (const { id } of ids) await holdBasRecordingFence(trx, id);
}
