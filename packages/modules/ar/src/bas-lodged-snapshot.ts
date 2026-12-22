/**
 * Recording a lodged BAS with an immutable snapshot of what it reported (T-0457, RQ-0254,
 * DL-1633..DL-1636, ADR-0140 amendment A4; T-0427 accounting review M1).
 *
 * - `recordLodgedBas` records the lodgement (the tax module's `recordBasLodgement`: validation,
 *   replay, ALREADY_LODGED, PERIOD_OVERLAPS_LODGEMENT, per-company advisory lock) and, in the same
 *   transaction, the snapshot (origin `at_lodgement`): the reported labels (`reportedRaw`) and the
 *   decreases with GST over $75 it dealt with — each of its own period claimed (note held) or left
 *   out, and each carried in. It returns the lodged-BAS warnings of the period (late or backdated
 *   record, attribution that differs from the claims, earlier periods without a record). A late
 *   record is never refused (RQ-0254 Finding 3). A replay returns the stored snapshot (null for a
 *   lodgement recorded without one).
 * - `confirmLodgedBasDecreases` stores a `preparer_confirmed` snapshot for a lodgement recorded
 *   without one: the preparer names which listed decreases that BAS claimed (RQ-0254 Finding 5).
 *   UNKNOWN_LODGEMENT, ALREADY_CONFIRMED, NOT_A_CANDIDATE, ALREADY_CLAIMED.
 *
 * Nothing posts; no ledger table is written. The database refuses a second claim of a decrease.
 */
import type { Database } from '@ledgerforce/db';
import { DomainError } from '@ledgerforce/shared';
import {
  BAS_LABELS,
  recordBasLodgement,
  type BasLodgement,
  type RecordBasLodgement,
} from '@ledgerforce/tax';
import { sql, type Transaction } from 'kysely';
import { lodgedBasSnapshot, type LodgedBasSnapshot } from './bas-snapshot-read.ts';
import {
  prepareSingleSupplyBas,
  type LodgedBasWarning,
  type SingleSupplyBasPreparation,
} from './single-supply-bas.ts';

export { lodgedBasSnapshot, type LodgedBasSnapshot } from './bas-snapshot-read.ts';

type Trx = Transaction<Database>;

export type LodgedBasErrorCode =
  'UNKNOWN_LODGEMENT' | 'ALREADY_CONFIRMED' | 'NOT_A_CANDIDATE' | 'ALREADY_CLAIMED';

export class LodgedBasError extends DomainError {
  declare readonly code: LodgedBasErrorCode;
}

export interface LodgedBas {
  readonly lodgement: BasLodgement;
  /** The stored snapshot; null only for a replay of a lodgement recorded without one. */
  readonly snapshot: LodgedBasSnapshot | null;
  readonly warnings: readonly LodgedBasWarning[];
}

const lock = (trx: Trx, companyId: string) =>
  sql`SELECT pg_advisory_xact_lock(hashtextextended(${'lf.bas-lodgement:' + companyId}, 0))`.execute(
    trx,
  );

interface Row {
  treatment: 'excluded' | 'claimed_in_period' | 'carried_in';
  sourceType: string;
  sourceId: string;
  entryId: string;
  decreaseNet: string;
  decreaseTax: string;
}

async function insertSnapshot(
  trx: Trx,
  s: {
    companyId: string;
    lodgementId: string;
    origin: 'at_lodgement' | 'preparer_confirmed';
    recordedBy: string | null;
    labels: SingleSupplyBasPreparation['reportedRaw'] | null;
    rows: readonly Row[];
  },
): Promise<void> {
  const id =
    (
      await sql<{ id: string }>`
        INSERT INTO app.bas_lodgement_snapshot (company_id, lodgement_id, origin, recorded_by)
        VALUES (${s.companyId}::uuid, ${s.lodgementId}::uuid, ${s.origin}, ${s.recordedBy}::uuid)
        RETURNING id::text`.execute(trx)
    ).rows[0]?.id ?? '';
  if (s.labels) {
    const labels = s.labels;
    await sql`
      INSERT INTO app.bas_lodgement_snapshot_label (snapshot_id, label, amount)
      VALUES ${sql.join(BAS_LABELS.map((l) => sql`(${id}::uuid, ${l}, ${labels[l]}::numeric)`))}`.execute(
      trx,
    );
  }
  for (const r of s.rows) {
    await sql`
      INSERT INTO app.bas_lodgement_snapshot_decrease
        (company_id, snapshot_id, treatment, source_type, source_id, entry_id, decrease_net, decrease_tax)
      VALUES (${s.companyId}::uuid, ${id}::uuid, ${r.treatment}, ${r.sourceType}, ${r.sourceId}::uuid,
              ${r.entryId}::uuid, ${r.decreaseNet}::numeric, ${r.decreaseTax}::numeric)`.execute(
      trx,
    );
  }
}

/** Record a lodged BAS and what it reported (DL-1633). */
export async function recordLodgedBas(trx: Trx, c: RecordBasLodgement): Promise<LodgedBas> {
  const companyId = c.companyId.toLowerCase();
  const lodgement = await recordBasLodgement(trx, c);
  const q = { companyId, from: lodgement.from, to: lodgement.to };
  if (!lodgement.replayed) {
    const prep = await prepareSingleSupplyBas(trx, q);
    const missing = new Set(
      prep.missingAdjustmentNotes.map((m) => `${m.sourceType}:${m.sourceId}`),
    );
    await insertSnapshot(trx, {
      companyId,
      lodgementId: lodgement.lodgementId,
      origin: 'at_lodgement',
      recordedBy: c.recordedBy ?? null,
      labels: prep.reportedRaw,
      rows: prep.confirmationCandidates.map((m) => ({
        treatment:
          m.kind === 'carried_in'
            ? 'carried_in'
            : missing.has(`${m.sourceType}:${m.sourceId}`)
              ? 'excluded'
              : 'claimed_in_period',
        sourceType: m.sourceType,
        sourceId: m.sourceId,
        entryId: m.entryId,
        decreaseNet: m.decreaseNet,
        decreaseTax: m.decreaseTax,
      })),
    });
  }
  const after = await prepareSingleSupplyBas(trx, q);
  return { lodgement, snapshot: after.snapshot, warnings: after.lodgedBasWarnings };
}

export interface ConfirmLodgedBasDecreases {
  readonly companyId: string;
  readonly lodgementId: string;
  /** The listed decreases (`confirmationCandidates`) that the lodged BAS claimed. */
  readonly claimed: readonly { sourceType: string; sourceId: string }[];
  readonly confirmedBy?: string;
}

const fail = (code: LodgedBasErrorCode, message: string): never => {
  throw new LodgedBasError(code, message);
};

/** Confirm which decreases a lodgement recorded without a snapshot claimed (DL-1636). */
export async function confirmLodgedBasDecreases(
  trx: Trx,
  c: ConfirmLodgedBasDecreases,
): Promise<LodgedBasSnapshot> {
  const companyId = c.companyId.toLowerCase();
  await lock(trx, companyId);
  const l = /^[0-9a-f-]{36}$/i.test(c.lodgementId)
    ? (
        await sql<{ id: string; period_from: string; period_to: string }>`
          SELECT id::text, to_char(period_from, 'YYYY-MM-DD') AS period_from,
                 to_char(period_to, 'YYYY-MM-DD') AS period_to
            FROM app.bas_lodgement
           WHERE company_id = ${companyId}::uuid AND id = ${c.lodgementId.toLowerCase()}::uuid`.execute(
          trx,
        )
      ).rows[0]
    : undefined;
  if (!l) return fail('UNKNOWN_LODGEMENT', `BAS lodgement ${c.lodgementId} not found`);
  if (await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id })) {
    return fail(
      'ALREADY_CONFIRMED',
      `the decreases of the BAS lodged for ${l.period_from}..${l.period_to} are already recorded`,
    );
  }
  const prep = await prepareSingleSupplyBas(trx, {
    companyId,
    from: l.period_from,
    to: l.period_to,
  });
  const key = (m: { sourceType: string; sourceId: string }) =>
    `${m.sourceType}:${m.sourceId.toLowerCase()}`;
  const candidates = new Map(prep.confirmationCandidates.map((m) => [key(m), m]));
  const claimed = new Set<string>();
  for (const k of c.claimed) {
    if (!candidates.has(key(k))) {
      fail(
        'NOT_A_CANDIDATE',
        `${k.sourceType} ${k.sourceId} is not a decrease listed for the BAS lodged for ${l.period_from}..${l.period_to}`,
      );
    }
    claimed.add(key(k));
  }
  const rows: Row[] = [];
  for (const [k, m] of candidates) {
    const isClaimed = claimed.has(k);
    if (m.kind === 'carried_in' && !isClaimed) continue;
    rows.push({
      treatment: !isClaimed
        ? 'excluded'
        : m.kind === 'carried_in'
          ? 'carried_in'
          : 'claimed_in_period',
      sourceType: m.sourceType,
      sourceId: m.sourceId,
      entryId: m.entryId,
      decreaseNet: m.decreaseNet,
      decreaseTax: m.decreaseTax,
    });
  }
  for (const r of rows.filter((x) => x.treatment !== 'excluded')) {
    const other = await sql<{ period_from: string; period_to: string }>`
      SELECT to_char(l.period_from, 'YYYY-MM-DD') AS period_from, to_char(l.period_to, 'YYYY-MM-DD') AS period_to
        FROM app.bas_lodgement_snapshot_decrease x
        JOIN app.bas_lodgement_snapshot s ON s.tenant_id = x.tenant_id AND s.id = x.snapshot_id
        JOIN app.bas_lodgement l ON l.tenant_id = s.tenant_id AND l.id = s.lodgement_id
       WHERE x.company_id = ${companyId}::uuid AND x.source_type = ${r.sourceType}
         AND x.source_id = ${r.sourceId}::uuid AND x.treatment <> 'excluded'`.execute(trx);
    const o = other.rows[0];
    if (o) {
      fail(
        'ALREADY_CLAIMED',
        `${r.sourceType} ${r.sourceId} is already claimed in the BAS lodged for ${o.period_from}..${o.period_to}`,
      );
    }
  }
  await insertSnapshot(trx, {
    companyId,
    lodgementId: l.id,
    origin: 'preparer_confirmed',
    recordedBy: c.confirmedBy ?? null,
    labels: null,
    rows,
  });
  const snap = await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id });
  if (!snap) throw new Error('bas_lodgement_snapshot not found after insert');
  return snap;
}
