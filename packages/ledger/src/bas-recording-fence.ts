/**
 * The BAS recording fence (T-0457 security review 1, finding M1; DL-1667, ADR-0140 amendment A5).
 *
 * Recording a lodged BAS (`recordLodgedBas`, `confirmLodgedBasDecreases` in packages/modules/ar,
 * and the tax module's `recordBasLodgement`) stores an immutable snapshot computed by many
 * statements in a READ COMMITTED transaction. A posting that committed between two of them would
 * make the snapshot permanently inconsistent. So the recorder holds a per-company advisory lock
 * in EXCLUSIVE mode for its whole transaction, and every writer of something the BAS preparation
 * reads (each journal post and reversal here; an adjustment note in packages/modules/ar) holds the
 * same lock in SHARE mode until it commits. Writers never wait for each other; a recorder waits
 * for writers in flight to commit, then no writer commits until the recorder does, so every
 * statement of the recording sees the same postings and notes. REPEATABLE READ was not used: the
 * posting engine and its guards are written for READ COMMITTED, and the request transaction is
 * already open when the recorder runs.
 */
import type { Database } from '@ledgerforce/db';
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
