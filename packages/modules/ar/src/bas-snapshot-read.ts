/**
 * Reading what a lodged BAS reported (T-0457, RQ-0254, DL-1633, ADR-0140 amendment A4): the
 * snapshot stored by `recordLodgedBas` or `confirmLodgedBasDecreases` (migration 0116). Read-only;
 * every query filters on the company and runs under RLS.
 */
import type { Database } from '@ledgerforce/db';
import { BAS_LABELS, presentBas, type BasLabel } from '@ledgerforce/tax';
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
  /** Review 1 M5: the labels this version stored (see LodgedBasSnapshot.labels), or null. */
  readonly labels: Readonly<Record<string, string>> | null;
  readonly labelForm: LabelForm | null;
  /** The labels as presented on the BAS (raw figures presented with presentBas), or null. */
  readonly presentedLabels: Readonly<Record<string, string>> | null;
  /** Revision: confirmed by the preparer as lodged with the ATO (review 1 M6). */
  readonly lodgedWithAto: boolean;
  readonly atoReference: string | null;
  /** Re-review 2 R4: revision checked as the latest the ATO holds. */
  readonly latestConfirmed: boolean;
}

/**
 * Re-review 2 R1/R2 (ADR-0140 A13): GST of an earlier lodged BAS this record says it paid back or
 * corrected. `amount` is the GST payable this BAS reports for it (positive = more GST).
 */
export type IncludedCorrection =
  | {
      readonly kind: 'double_claim';
      readonly sourceLodgementId: string;
      readonly sourceType: SnapshotDecrease['sourceType'];
      readonly sourceId: string;
      readonly amount: string;
    }
  | { readonly kind: 'labels'; readonly sourceLodgementId: string; readonly amount: string }
  | {
      readonly kind: 'entry' | 'allocation';
      readonly sourceLodgementId: string;
      readonly sourceId: string;
    };

/**
 * How a record's labels are stored (review 1 B1, ADR-0140 A11): `raw`, the signed figures of
 * LedgerForce's preparation (every BAS label, recorded at lodgement); `presented`, the figures as
 * presented on the BAS (G7 and G18 included, never negative), only the labels the preparer gave.
 */
export type LabelForm = 'raw' | 'presented';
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
  /** Review 1 M3: answered by the preparer (a preparer confirmation answers every row). */
  readonly checked: boolean;
}

export interface LodgedBasSnapshot {
  readonly snapshotId: string;
  readonly lodgementId: string;
  readonly origin: SnapshotOrigin;
  /**
   * The stored labels: for `raw`, every BAS label (`reportedRaw` when lodged); for `presented`
   * (statements), the labels given, as presented on the BAS. Null when none were stored (a
   * confirmed snapshot, a statement without labels): never filled in.
   */
  readonly labels: Readonly<Record<string, string>> | null;
  readonly labelForm: LabelForm | null;
  /** The stored labels as presented on the BAS, or null (review 1 B1). */
  readonly presentedLabels: Readonly<Record<string, string>> | null;
  readonly lodgedWithAto: boolean;
  readonly atoReference: string | null;
  readonly decreases: readonly SnapshotDecrease[];
  /** Re-review 2: corrections of earlier lodged BASs this effective record includes. */
  readonly corrections: readonly IncludedCorrection[];
  /** Re-review 2 R4: revision checked as the latest the ATO holds. */
  readonly latestConfirmed: boolean;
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

/** Raw labels as presented on the BAS; null if they cannot be presented (a negative with no move). */
function presentedOf(
  raw: Readonly<Record<BasLabel, string>>,
): Readonly<Record<string, string>> | null {
  try {
    return presentBas(raw).labels;
  } catch {
    return null;
  }
}

/** A stored correction row as an IncludedCorrection (item keys: migration `ar_bas_lodgement_statement`). */
export function correctionOf(r: {
  source_lodgement_id: string;
  item_key: string;
  amount: string | null;
}): IncludedCorrection {
  const [kind, a, b] = r.item_key.split(':');
  if (kind === 'decrease') {
    return {
      kind: 'double_claim',
      sourceLodgementId: r.source_lodgement_id,
      sourceType: a as SnapshotDecrease['sourceType'],
      sourceId: b ?? '',
      amount: numeric(r.amount ?? '0'),
    };
  }
  if (kind === 'entry' || kind === 'allocation') {
    return { kind, sourceLodgementId: r.source_lodgement_id, sourceId: a ?? '' };
  }
  return {
    kind: 'labels',
    sourceLodgementId: r.source_lodgement_id,
    amount: numeric(r.amount ?? '0'),
  };
}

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
      label_form: LabelForm;
      lodged_with_ato: boolean;
      ato_reference: string | null;
      latest_confirmed: boolean;
    }>`
      SELECT id::text, lodgement_id::text, version, origin, label_form, lodged_with_ato, ato_reference,
             latest_confirmed,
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
    await sql<{ snapshot_id: string; label: string; amount: string }>`
      SELECT snapshot_id::text, label, amount::text FROM app.bas_lodgement_record_label
       WHERE lodgement_id = ${q.lodgementId.toLowerCase()}::uuid
         AND snapshot_id = ANY(${sql.val(versions.map((v) => v.id))}::uuid[])`.execute(trx)
  ).rows;
  const labelsOf = (v: (typeof versions)[number]) => {
    const rows = labelRows.filter((r) => r.snapshot_id === v.id);
    if (rows.length === 0) return { labels: null, labelForm: null, presentedLabels: null };
    if (v.label_form === 'presented') {
      const labels = Object.fromEntries(rows.map((r) => [r.label, numeric(r.amount)]));
      return { labels, labelForm: 'presented' as const, presentedLabels: labels };
    }
    const raw = Object.fromEntries(
      BAS_LABELS.map((l) => [l, numeric(rows.find((r) => r.label === l)?.amount ?? '0')]),
    ) as Record<BasLabel, string>;
    return {
      labels: raw,
      labelForm: 'raw' as const,
      presentedLabels: presentedOf(raw),
    };
  };
  const headLabels = labelsOf(head);
  const decreases = (
    await sql<{
      source_type: SnapshotDecrease['sourceType'];
      source_id: string;
      entry_id: string;
      treatment: SnapshotTreatment;
      decrease_net: string;
      decrease_tax: string;
      checked: boolean;
    }>`
      SELECT source_type, source_id::text, entry_id::text, treatment, decrease_net::text,
             decrease_tax::text, checked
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
    checked: r.checked,
  }));
  const corrections = (
    await sql<{ source_lodgement_id: string; item_key: string; amount: string | null }>`
      SELECT source_lodgement_id::text, item_key, amount::text
        FROM app.bas_lodgement_included_correction
       WHERE company_id = ${companyId}::uuid AND record_id = ${head.id}::uuid
       ORDER BY source_lodgement_id, item_key`.execute(trx)
  ).rows.map(correctionOf);
  return {
    snapshotId: head.id,
    corrections,
    latestConfirmed: head.latest_confirmed,
    lodgementId: head.lodgement_id,
    origin: head.origin,
    ...headLabels,
    lodgedWithAto: head.lodged_with_ato,
    atoReference: head.ato_reference,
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
      ...labelsOf(v),
      lodgedWithAto: v.lodged_with_ato,
      atoReference: v.ato_reference,
      latestConfirmed: v.latest_confirmed,
    })),
  };
}
