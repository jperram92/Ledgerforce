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
 */
import { closeBasRecordingFence, type Database } from '@ledgerforce/db';
import { DomainError } from '@ledgerforce/shared';
import { sql, type Transaction } from 'kysely';
import { checkBasPeriod } from './bas-preparation.ts';
import { BASIS_CHANGE_REASON } from './tax-settings.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 2026-10-01 → "1 Oct 2026". */
const longDate = (d: string) =>
  `${String(Number.parseInt(d.slice(8, 10), 10))} ${MONTHS[Number.parseInt(d.slice(5, 7), 10) - 1] ?? ''} ${d.slice(0, 4)}`;

type Trx = Transaction<Database>;

export type BasLodgementErrorCode =
  | 'INVALID_LODGEMENT'
  | 'ALREADY_LODGED'
  | 'PERIOD_OVERLAPS_LODGEMENT'
  // T-0499 (DL-1786): the company's GST basis changed on or before the period's end.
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
    FROM app.bas_lodgement`;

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
  const changedOn = (
    await sql<{ d: string | null }>`
      SELECT to_char(app.tax_basis_changed_on(${companyId}::uuid, ${c.to}::date), 'YYYY-MM-DD') AS d`.execute(
      trx,
    )
  ).rows[0]?.d;
  if (changedOn) {
    fail(
      'BASIS_CHANGED',
      `This BAS cannot be recorded: the company's GST basis changed on ${longDate(changedOn)}. ` +
        BASIS_CHANGE_REASON,
    );
  }
  const inserted = await sql<{ id: string }>`
    INSERT INTO app.bas_lodgement (company_id, period_from, period_to, lodged_on, reference, recorded_by)
    VALUES (${companyId}::uuid, ${c.from}::date, ${c.to}::date, ${c.lodgedOn}::date,
            ${reference === '' ? null : reference}, ${c.recordedBy ?? null}::uuid)
    RETURNING id::text`.execute(trx);
  const id = inserted.rows[0]?.id ?? '';
  const row = (await sql<Row>`${SELECT} WHERE id = ${id}::uuid`.execute(trx)).rows[0];
  if (!row) throw new Error('bas_lodgement row not found after insert');
  return view(row, false);
}
