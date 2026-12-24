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
 * A re-bind of a system role (`rebindSystemRole` in packages/modules/gl, which changes
 * `account_system_role`, the GST accounts the BAS reads) holds the fence in SHARE mode as its first
 * statement (T-0482, DL-1746). A write by direct SQL as lf_app is not fenced: that is a module rule.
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
 *
 * The functions live in `@ledgerforce/db` since T-0482 (DL-1746), so that `@ledgerforce/gl` can use
 * them without a dependency cycle; they are re-exported here unchanged.
 */
export {
  basRecordingLockKey,
  closeBasRecordingFence,
  holdBasRecordingFence,
} from '@ledgerforce/db';
