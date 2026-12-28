/**
 * BAS lodgement record (T-0419, RQ-0247, DL-1561, DL-1562, ADR-0140 amendment A2).
 *
 * `recordBasLodgement` records that the BAS of one company and period (inclusive from..to) was
 * lodged on a given day. The record is the anchor for "held at lodgement": single-supply BAS
 * preparation counts an adjustment note as held for a lodged period only when the note was
 * recorded on or before the lodgement day, so a note made after lodgement and dated back cannot
 * clear the lodged period (ADR-0140 R6, review finding m7 of T-0293).
 *
 * - The period is validated like BAS preparation (`checkBasPeriod`, INVALID_PERIOD).
 * - The lodgement day is a valid date after the period end and not later than today in the
 *   company's report time zone (INVALID_LODGEMENT).
 * - One record per company and period: a repeat with the same day returns it (`replayed`); another
 *   day is ALREADY_LODGED; a different period that overlaps a recorded one is
 *   PERIOD_OVERLAPS_LODGEMENT. Serialised per company on a transaction advisory lock.
 * - The row is immutable (UPDATE/DELETE raise) and tenant-owned (RLS). Nothing posts.
 * - T-0465 (RQ-0268, ADR-0140 A12, migration `ar_bas_lodged_period_changes`): in the same transaction, under the fence, it
 *   stores what the period's labels are computed from (`basInputs`), so a later change to the
 *   lodged period is found by what the record did not include, whatever the commit order.
 */
import { closeBasRecordingFence, type Database } from '@ledgerforce/db';
import { DomainError } from '@ledgerforce/shared';
import { sql, type Transaction } from 'kysely';
import { basInputs } from './bas.ts';
import { basisForPeriod, checkBasPeriod } from './bas-preparation.ts';
import { BasPreparationError } from './bas-presentation.ts';
import { basisChangedMessage } from './tax-settings.ts';

type Trx = Transaction<Database>;

export type BasLodgementErrorCode =
  | 'INVALID_LODGEMENT'
  | 'ALREADY_LODGED'
  | 'PERIOD_OVERLAPS_LODGEMENT'
  // T-0499 (DL-1786, DL-1809, DL-1837): the settings change the GST basis on or before the period's
  // end (only a direct write can; a defence).
  | 'BASIS_CHANGED';

export class BasLodgementError extends DomainError {
  declare readonly code: BasLodgementErrorCode;
}

export interface BasLodgement {
  readonly lodgementId: string;
  readonly companyId: string;
  readonly from: string;
  readonly to: string;
  /** The day the BAS was lodged (YYYY-MM-DD). */
  readonly lodgedOn: string;
  readonly reference: string | null;
  readonly recordedBy: string | null;
  /** When the lodgement was recorded (ISO 8601). */
  readonly recordedAt: string;
  readonly replayed: boolean;
}

export interface RecordBasLodgement {
  readonly companyId: string;
  readonly from: string;
  readonly to: string;
  readonly lodgedOn: string;
  readonly reference?: string;
  readonly recordedBy?: string;
  /**
   * T-0465 (ADR-0140 A12): the changes of earlier lodged periods this BAS includes, read under the
   * exclusive recording fence (so no answer commits in between) and stored with its inputs.
   */
  readonly includedInputs?: (trx: Trx) => Promise<readonly IncludedInput[]>;
}

/** A change of an earlier lodged period that a BAS includes (T-0465). */
export interface IncludedInput {
  readonly kind: 'entry' | 'allocation';
  readonly inputId: string;
  readonly sourceLodgementId: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (d: string) =>
  DATE.test(d) &&
  !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) &&
  new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);

const fail = (code: BasLodgementErrorCode, message: string): never => {
  throw new BasLodgementError(code, message);
};

interface Row {
  id: string;
  company_id: string;
  period_from: string;
  period_to: string;
  lodged_on: string;
  reference: string | null;
  recorded_by: string | null;
  created_at: string;
}

const view = (r: Row, replayed: boolean): BasLodgement => ({
  lodgementId: r.id,
  companyId: r.company_id,
  from: r.period_from,
  to: r.period_to,
  lodgedOn: r.lodged_on,
  reference: r.reference,
  recordedBy: r.recorded_by,
  recordedAt: r.created_at,
  replayed,
});

const SELECT = sql`
  SELECT id::text, company_id::text, to_char(period_from, 'YYYY-MM-DD') AS period_from,
         to_char(period_to, 'YYYY-MM-DD') AS period_to,
         to_char(lodged_on, 'YYYY-MM-DD') AS lodged_on, reference, recorded_by::text,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
    FROM app.bas_lodgement_effective`;

/** The recorded lodgement of exactly this company and period, or null. */
export async function basLodgementFor(
  trx: Trx,
  q: { companyId: string; from: string; to: string },
): Promise<BasLodgement | null> {
  checkBasPeriod(q);
  const r = await sql<Row>`${SELECT}
     WHERE company_id = ${q.companyId.toLowerCase()}::uuid
       AND period_from = ${q.from}::date AND period_to = ${q.to}::date`.execute(trx);
  return r.rows[0] ? view(r.rows[0], false) : null;
}

/** Record that the BAS of a period was lodged (DL-1562). */
export async function recordBasLodgement(trx: Trx, c: RecordBasLodgement): Promise<BasLodgement> {
  checkBasPeriod(c);
  const companyId = c.companyId.toLowerCase();
  if (!isDate(c.lodgedOn))
    fail('INVALID_LODGEMENT', 'the lodgement day is a valid YYYY-MM-DD date');
  if (c.lodgedOn <= c.to) {
    fail(
      'INVALID_LODGEMENT',
      `the lodgement day ${c.lodgedOn} must be after the period end ${c.to}`,
    );
  }
  const reference = c.reference?.trim() ?? '';
  if (reference.length > 100) fail('INVALID_LODGEMENT', 'the reference is at most 100 characters');
  const today =
    (
      await sql<{ d: string }>`
        SELECT to_char(now() AT TIME ZONE app.sod_report_timezone(), 'YYYY-MM-DD') AS d`.execute(
        trx,
      )
    ).rows[0]?.d ?? '';
  if (c.lodgedOn > today) {
    fail(
      'INVALID_LODGEMENT',
      `the lodgement day ${c.lodgedOn} is later than today ${today} (company time zone)`,
    );
  }
  // A replay (the same period and lodgement day already recorded) writes nothing, so it returns
  // before the exclusive lock and never holds the company's postings (T-0457 security re-review
  // L-A, DL-1674). The check is repeated under the lock below for requests that race.
  const stored = (
    await sql<Row>`${SELECT}
       WHERE company_id = ${companyId}::uuid
         AND period_from = ${c.from}::date AND period_to = ${c.to}::date`.execute(trx)
  ).rows[0];
  if (stored?.lodged_on === c.lodgedOn) return view(stored, true);
  // Also the BAS recording fence (packages/ledger bas-recording-fence.ts, DL-1667): postings and
  // adjustment notes of the company hold this key in SHARE mode, so none commits until this
  // transaction does, and a snapshot taken after this point sees one ledger.
  // The same key as every writer, with the tenant (DL-1769).
  await closeBasRecordingFence(trx, companyId);
  const overlapping = (
    await sql<Row>`${SELECT}
       WHERE company_id = ${companyId}::uuid
         AND period_from <= ${c.to}::date AND period_to >= ${c.from}::date
       ORDER BY period_from`.execute(trx)
  ).rows;
  const same = overlapping.find((r) => r.period_from === c.from && r.period_to === c.to);
  if (same) {
    if (same.lodged_on === c.lodgedOn) return view(same, true);
    return fail(
      'ALREADY_LODGED',
      `the BAS for ${c.from}..${c.to} was recorded as lodged on ${same.lodged_on}`,
    );
  }
  const other = overlapping[0];
  if (other) {
    fail(
      'PERIOD_OVERLAPS_LODGEMENT',
      `${c.from}..${c.to} overlaps the lodged BAS period ${other.period_from}..${other.period_to}`,
    );
  }
  const changed = (
    await sql<{ d: string | null }>`
      SELECT to_char(app.tax_basis_changed_on(${companyId}::uuid, ${c.to}::date), 'YYYY-MM-DD') AS d`.execute(
      trx,
    )
  ).rows[0];
  if (changed?.d) fail('BASIS_CHANGED', basisChangedMessage('recorded', changed.d));
  const inserted = await sql<{ id: string }>`
    INSERT INTO app.bas_lodgement (company_id, period_from, period_to, lodged_on, reference, recorded_by)
    VALUES (${companyId}::uuid, ${c.from}::date, ${c.to}::date, ${c.lodgedOn}::date,
            ${reference === '' ? null : reference}, ${c.recordedBy ?? null}::uuid)
    RETURNING id::text`.execute(trx);
  const id = inserted.rows[0]?.id ?? '';
  await storeInputs(trx, companyId, id, c.from, c.to, (await c.includedInputs?.(trx)) ?? []);
  const row = (await sql<Row>`${SELECT} WHERE id = ${id}::uuid`.execute(trx)).rows[0];
  if (!row) throw new Error('bas_lodgement row not found after insert');
  return view(row, false);
}

/**
 * Store the inputs of the period's labels with the lodgement (T-0465, ADR-0140 A12). Called under
 * the exclusive BAS recording fence, so no posting or allocation commits in between. A period with
 * no GST basis in force (no tax settings, or a basis change inside it) stores none; readers then
 * fall back to the time and say so.
 */
async function storeInputs(
  trx: Trx,
  companyId: string,
  lodgementId: string,
  from: string,
  to: string,
  included: readonly IncludedInput[],
) {
  let basis: 'accrual' | 'cash';
  try {
    basis = (await basisForPeriod(trx, { companyId, from, to })).basis;
  } catch (e) {
    if (e instanceof BasPreparationError) return;
    throw e;
  }
  const inputs = await basInputs(trx, { companyId, basis, from, to });
  await sql`
    INSERT INTO app.bas_lodgement_input_set
      (company_id, lodgement_id, basis, entry_count, allocation_count, included_count)
    VALUES (${companyId}::uuid, ${lodgementId}::uuid, ${basis}, ${inputs.entryIds.length},
            ${inputs.allocationIds.length}, ${included.length})`.execute(trx);
  if (included.length > 0) {
    await sql`
      INSERT INTO app.bas_lodgement_input (company_id, lodgement_id, kind, input_id, source_lodgement_id)
      SELECT ${companyId}::uuid, ${lodgementId}::uuid, k, i, s
        FROM unnest(${sql.val(included.map((r) => r.kind))}::text[],
                    ${sql.val(included.map((r) => r.inputId))}::uuid[],
                    ${sql.val(included.map((r) => r.sourceLodgementId))}::uuid[]) AS x(k, i, s)`.execute(
      trx,
    );
  }
  const rows = [
    ...inputs.entryIds.map((id) => ['entry', id] as const),
    ...inputs.allocationIds.map((id) => ['allocation', id] as const),
  ];
  if (rows.length === 0) return;
  await sql`
    INSERT INTO app.bas_lodgement_input (company_id, lodgement_id, kind, input_id)
    SELECT ${companyId}::uuid, ${lodgementId}::uuid, k, i
      FROM unnest(${sql.val(rows.map((r) => r[0]))}::text[], ${sql.val(rows.map((r) => r[1]))}::uuid[]) AS x(k, i)`.execute(
    trx,
  );
}
