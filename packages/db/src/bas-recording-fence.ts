/**
 * The BAS recording fence's lock primitives (DL-1667, ADR-0140 amendment A5). They live here, in
 * the package every module already depends on, so that `@ledgerforce/gl` (which the ledger depends
 * on) can hold the fence when a system role is re-bound (T-0482, DL-1746). The rules for who takes
 * which mode, and when, are documented in `packages/ledger/src/bas-recording-fence.ts`, which
 * re-exports these.
 */
import type { Database } from './schema.ts';
import { sql, type Transaction } from 'kysely';

/**
 * The advisory lock id of a company's fence: the key `lf.bas-lodgement:<tenant>:<company>`, hashed
 * in the database, with the tenant taken from the transaction's `app.tenant_id` (T-0482 security
 * review 1 L1, DL-1769). Both are lower-cased, so two spellings of one uuid give one key. Every
 * writer and recorder runs in its tenant's transaction, so they meet on the same key, while a
 * request naming another tenant's company locks a key of its own tenant and never waits for, or
 * delays, that tenant's recording. The key is built only here and is not exported: a key built
 * elsewhere would lock something nobody else holds (DL-1769; a test checks the text appears in
 * product code only in this file).
 */
const lockId = (companyId: string) =>
  sql`hashtextextended('lf.bas-lodgement:' || lower(coalesce(nullif(current_setting('app.tenant_id', true), ''), '-')) || ':' || ${companyId.toLowerCase()}, 0)`;

/** How long a bounded writer (re-bind, settings change) waits for a recording (DL-1769). */
export const BAS_FENCE_WAIT_MS = 10_000;

/** The message a bounded writer gives when a recording outlasts its wait. */
export const BAS_RECORDING_BUSY_MESSAGE = 'A BAS is being recorded; try again in a moment.';

/** A bounded writer waited longer than its limit for a BAS being recorded. */
export class BasRecordingBusyError extends Error {
  readonly code = 'BAS_RECORDING_IN_PROGRESS';
  constructor() {
    super(BAS_RECORDING_BUSY_MESSAGE);
    this.name = 'BasRecordingBusyError';
  }
}

/** A writer: hold the fence in SHARE mode until commit (waits only while a BAS is being recorded). */
export async function holdBasRecordingFence(
  trx: Transaction<Database>,
  companyId: string,
): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock_shared(${lockId(companyId)})`.execute(trx);
}

/** A recorder: hold the fence in EXCLUSIVE mode until commit (waits for writers in flight). */
export async function closeBasRecordingFence(
  trx: Transaction<Database>,
  companyId: string,
): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(${lockId(companyId)})`.execute(trx);
}

/**
 * A writer that may give up (T-0482 security review 1 L3, DL-1769): as `holdBasRecordingFence`, but
 * waits at most `waitMs` (the statement's lock_timeout, restored afterwards); past it the
 * transaction is aborted and BasRecordingBusyError is thrown.
 */
export async function holdBasRecordingFenceWithin(
  trx: Transaction<Database>,
  companyId: string,
  waitMs: number = BAS_FENCE_WAIT_MS,
): Promise<void> {
  const ms = Math.max(1, Math.round(waitMs));
  const prev = (await sql<{ t: string }>`SELECT current_setting('lock_timeout') AS t`.execute(trx))
    .rows[0]?.t;
  await sql`SELECT set_config('lock_timeout', ${`${String(ms)}ms`}, true)`.execute(trx);
  try {
    await holdBasRecordingFence(trx, companyId);
  } catch (e) {
    if ((e as { code?: unknown }).code === '55P03') throw new BasRecordingBusyError();
    throw e;
  }
  await sql`SELECT set_config('lock_timeout', ${prev ?? '0'}, true)`.execute(trx);
}
/**
 * A tenant-wide writer of a BAS input (the report time zone, `sod_settings`; T-0482, DL-1746):
 * hold the fence in SHARE mode for every company of the current tenant (RLS), one by one in id
 * order, until commit. It waits while any of them is recording a lodged BAS, at most `waitMs` in
 * all (BasRecordingBusyError past it; DL-1769). Taken before the
 * writer's other statements, it holds only the read lock on `app.company` while it waits, which
 * a recorder never waits for; id order keeps two such writers and the recorders free of cycles
 * (a recorder takes only its own company's fence).
 */
export async function holdBasRecordingFenceForTenant(
  trx: Transaction<Database>,
  waitMs: number = BAS_FENCE_WAIT_MS,
): Promise<void> {
  const ids = (
    await sql<{ id: string }>`SELECT id::text AS id FROM app.company ORDER BY id`.execute(trx)
  ).rows;
  // One deadline for all companies (DL-1769): the whole wait is bounded, not each company's.
  const deadline = Date.now() + waitMs;
  for (const { id } of ids) {
    const left = deadline - Date.now();
    if (left <= 0) throw new BasRecordingBusyError();
    await holdBasRecordingFenceWithin(trx, id, left);
  }
}
