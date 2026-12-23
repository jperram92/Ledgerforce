/**
 * The BAS recording fence (T-0457 security review 1, finding M1; DL-1667, ADR-0140 amendment A5).
 *
 * Recording a lodged BAS (`recordLodgedBas`, `confirmLodgedBasDecreases` in packages/modules/ar,
 * and the tax module's `recordBasLodgement`) stores an immutable snapshot computed by many
 * statements in a READ COMMITTED transaction. A posting that committed between two of them would
 * make the snapshot permanently inconsistent. So the recorder holds a per-company advisory lock
 * in EXCLUSIVE mode for its whole transaction, and these writers of what the BAS preparation reads
 * hold the same lock in SHARE mode until they commit: each journal post and reversal and each
 * allocation and allocation reversal here (allocations feed cash-basis labels; T-0457 security
 * re-review L-B, DL-1674), and each adjustment note in packages/modules/ar.
 *
 * Not every input is fenced: a change to `account_system_role` (which recognises the GST
 * accounts) or a write by direct SQL as lf_app is not; those are module rules, carded in T-0482.
 * A replayed recording or confirmation writes nothing and answers before taking the lock (L-A).
 *
 * The fence never makes writers wait for each other (posts of one company already serialise on
 * the hash-chain tip until commit, 0009_ledger_hash_chain.sql). A recorder waits for writers in
 * flight to commit, then no writer commits until the recorder does, so every statement of the
 * recording sees the same postings, allocations and notes. Writers take the fence before any
 * open-item or idempotency lock, the order a flow that posts and then allocates already has. A
 * transaction that posts and then records a lodgement can deadlock with another doing the same
 * (one is aborted with 40P01); no product code does both. REPEATABLE READ was not used: the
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
