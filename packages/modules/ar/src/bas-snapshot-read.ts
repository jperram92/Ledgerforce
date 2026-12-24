/**
 * Reading what a lodged BAS reported (T-0457, RQ-0254, DL-1633, ADR-0140 amendment A4): the
 * snapshot stored by `recordLodgedBas` or `confirmLodgedBasDecreases` (migration 0116). Read-only;
 * every query filters on the company and runs under RLS.
 */
import type { Database } from '@ledgerforce/db';
import { BAS_LABELS, type BasLabel } from '@ledgerforce/tax';
import { Money } from '@ledgerforce/shared/money';
import { sql, type Transaction } from 'kysely';

type Trx = Transaction<Database>;

/**
 * How the effective record of a lodged BAS was stored: at lodgement (the preparation when
 * recorded), confirmed by the preparer, or a lodgement statement (T-0464, ADR-0140 A10): entered
 * (as lodged), a revision with the ATO, or a correction of a mistyped record.
 */
export type SnapshotOrigin =
  'at_lodgement' | 'preparer_confirmed' | 'entered' | 'revision' | 'correction';

/** One version of a lodged BAS record, oldest first (T-0464). */
export interface LodgedBasRecordVersion {
  readonly version: number;
  readonly origin: SnapshotOrigin;
  readonly lodgedOn: string;
  readonly revisedOn: string | null;
  readonly reason: string | null;
  readonly recordedBy: string | null;
  /** ISO 8601. */
  readonly recordedAt: string;
  readonly recordedOn: string;
  readonly superseded: boolean;
}
export type SnapshotTreatment = 'excluded' | 'claimed_in_period' | 'carried_in';

export interface SnapshotDecrease {
  readonly sourceType:
    | 'single_supply_cancellation'
    | 'single_supply_refund'
    | 'single_supply_final_invoice'
    | 'single_supply_variation';
  readonly sourceId: string;
  readonly entryId: string;
  /** excluded: left out of its own period; claimed_in_period / carried_in: claimed in this BAS. */
  readonly treatment: SnapshotTreatment;
  readonly decreaseNet: string;
  readonly decreaseTax: string;
}

export interface LodgedBasSnapshot {
  readonly snapshotId: string;
  readonly lodgementId: string;
  readonly origin: SnapshotOrigin;
  /** The reported labels (`reportedRaw`) when lodged; null for a confirmed snapshot. */
  readonly labels: Record<BasLabel, string> | null;
  readonly decreases: readonly SnapshotDecrease[];
  readonly recordedBy: string | null;
  /** ISO 8601. */
  readonly recordedAt: string;
  /**
   * The day it was recorded in the company's report time zone (YYYY-MM-DD). Later than the
   * lodgement day: the stored figures are LedgerForce's preparation on this day, which may differ
   * from what was lodged (T-0457 accounting review M3, DL-1665).
   */
  readonly recordedOn: string;
  /** T-0464: the version (0 for the snapshot stored with the lodgement or confirmation). */
  readonly version: number;
  /** The effective lodgement day (a correction may change it). */
  readonly lodgedOn: string;
  /** The day the BAS was revised with the ATO (revision only). */
  readonly revisedOn: string | null;
  readonly reason: string | null;
  /** Every version, oldest first; all but the last are superseded. */
  readonly history: readonly LodgedBasRecordVersion[];
}

const numeric = (v: string) => Money.of(v, 'AUD').toNumericString();

/** The snapshot of one lodgement of the company, or null when none was stored. */
export async function lodgedBasSnapshot(
  trx: Trx,
  q: { companyId: string; lodgementId: string },
): Promise<LodgedBasSnapshot | null> {
  const companyId = q.companyId.toLowerCase();
  if (!/^[0-9a-f-]{36}$/i.test(q.lodgementId)) return null;
  const versions = (
    await sql<{
      id: string;
      lodgement_id: string;
      version: number;
      origin: SnapshotOrigin;
      lodged_on: string;
      revised_on: string | null;
      reason: string | null;
      recorded_by: string | null;
      created_at: string;
      recorded_on: string;
    }>`
      SELECT id::text, lodgement_id::text, version, origin,
             to_char(lodged_on, 'YYYY-MM-DD') AS lodged_on,
             to_char(revised_on, 'YYYY-MM-DD') AS revised_on, reason, recorded_by::text,
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
             to_char((created_at AT TIME ZONE app.sod_report_timezone())::date, 'YYYY-MM-DD') AS recorded_on
        FROM app.bas_lodgement_record
       WHERE company_id = ${companyId}::uuid AND lodgement_id = ${q.lodgementId.toLowerCase()}::uuid
       ORDER BY version`.execute(trx)
  ).rows;
  const head = versions.at(-1);
  if (!head) return null;
  const labelRows = (
    await sql<{ label: string; amount: string }>`
      SELECT label, amount::text FROM app.bas_lodgement_record_label_effective
       WHERE snapshot_id = ${head.id}::uuid`.execute(trx)
  ).rows;
  const labels =
    labelRows.length === 0
      ? null
      : (Object.fromEntries(
          BAS_LABELS.map((l) => [l, numeric(labelRows.find((r) => r.label === l)?.amount ?? '0')]),
        ) as Record<BasLabel, string>);
  const decreases = (
    await sql<{
      source_type: SnapshotDecrease['sourceType'];
      source_id: string;
      entry_id: string;
      treatment: SnapshotTreatment;
      decrease_net: string;
      decrease_tax: string;
    }>`
      SELECT source_type, source_id::text, entry_id::text, treatment, decrease_net::text,
             decrease_tax::text
        FROM app.bas_lodgement_record_decrease_effective
       WHERE company_id = ${companyId}::uuid AND snapshot_id = ${head.id}::uuid
       ORDER BY treatment, source_type, source_id`.execute(trx)
  ).rows.map((r): SnapshotDecrease => ({
    sourceType: r.source_type,
    sourceId: r.source_id,
    entryId: r.entry_id,
    treatment: r.treatment,
    decreaseNet: numeric(r.decrease_net),
    decreaseTax: numeric(r.decrease_tax),
  }));
  return {
    snapshotId: head.id,
    lodgementId: head.lodgement_id,
    origin: head.origin,
    labels,
    decreases,
    recordedBy: head.recorded_by,
    recordedAt: head.created_at,
    recordedOn: head.recorded_on,
    version: head.version,
    lodgedOn: head.lodged_on,
    revisedOn: head.revised_on,
    reason: head.reason,
    history: versions.map((v, i) => ({
      version: v.version,
      origin: v.origin,
      lodgedOn: v.lodged_on,
      revisedOn: v.revised_on,
      reason: v.reason,
      recordedBy: v.recorded_by,
      recordedAt: v.created_at,
      recordedOn: v.recorded_on,
      superseded: i < versions.length - 1,
    })),
  };
}
