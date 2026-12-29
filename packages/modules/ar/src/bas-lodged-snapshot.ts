/**
 * Recording a lodged BAS with an immutable snapshot of what it reported (T-0457, RQ-0254,
 * DL-1633..DL-1636, ADR-0140 amendment A4; T-0427 accounting review M1).
 *
 * - `recordLodgedBas` records the lodgement (the tax module's `recordBasLodgement`: validation,
 *   replay, ALREADY_LODGED, PERIOD_OVERLAPS_LODGEMENT, the BAS recording fence, closeBasRecordingFence) and, in the same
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
  recordBooksStartAtLodgement,
  type BasLodgement,
  type RecordBasLodgement,
} from '@ledgerforce/tax';
import { closeBasRecordingFence } from '@ledgerforce/ledger';
import { sql, type Transaction } from 'kysely';
import { pendingIncludedInputs } from './bas-lodged-changes.ts';
import { insertLodgementStatement } from './bas-lodged-statement.ts';
import { lodgedBasSnapshot, type LodgedBasSnapshot } from './bas-snapshot-read.ts';
import {
  lodgedBasWarningsOf,
  prepareSingleSupplyBas,
  type LodgedBasWarning,
  type SingleSupplyBasPreparation,
} from './single-supply-bas.ts';

export { lodgedBasSnapshot, type LodgedBasSnapshot } from './bas-snapshot-read.ts';

type Trx = Transaction<Database>;

export type LodgedBasErrorCode =
  | 'UNKNOWN_LODGEMENT'
  | 'ALREADY_CONFIRMED'
  | 'NOT_A_CANDIDATE'
  | 'ALREADY_CLAIMED'
  | 'INVALID_STATEMENT';

export class LodgedBasError extends DomainError {
  declare readonly code: LodgedBasErrorCode;
}

export interface LodgedBas {
  readonly lodgement: BasLodgement;
  /** The stored snapshot; null only for a replay of a lodgement recorded without one. */
  readonly snapshot: LodgedBasSnapshot | null;
  readonly warnings: readonly LodgedBasWarning[];
}

/**
 * The company's lodgement lock, which is also the BAS recording fence (DL-1667): taken before the
 * first read of the preparation, it waits for postings and notes in flight and holds new ones
 * until commit, so every statement of the recording sees the same ledger.
 */
const lock = (trx: Trx, companyId: string) => closeBasRecordingFence(trx, companyId);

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
  // T-0464 (migration `ar_bas_lodgement_statement`, ADR-0140 A10): a decrease released by a statement of another
  // lodgement may still be listed as claimed by that lodgement's superseded 0116 snapshot, which
  // the 0116 one-claim index counts. Such a record is stored as a statement of its own origin.
  const claimedRows = s.rows.filter((r) => r.treatment !== 'excluded');
  const listed =
    claimedRows.length > 0 &&
    (
      await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM app.bas_lodgement_snapshot_decrease x
         WHERE x.company_id = ${s.companyId}::uuid AND x.treatment <> 'excluded'
           AND (x.source_type || ':' || x.source_id::text)
               IN (${sql.join(claimedRows.map((r) => sql`${`${r.sourceType}:${r.sourceId}`}`))})`.execute(
        trx,
      )
    ).rows[0]?.n !== 0;
  if (listed) {
    const day =
      (
        await sql<{ d: string }>`
          SELECT to_char(lodged_on, 'YYYY-MM-DD') AS d FROM app.bas_lodgement_effective
           WHERE company_id = ${s.companyId}::uuid AND id = ${s.lodgementId}::uuid`.execute(trx)
      ).rows[0]?.d ?? '';
    await insertLodgementStatement(trx, {
      companyId: s.companyId,
      lodgementId: s.lodgementId,
      version: 1,
      kind: s.origin,
      lodgedOn: day,
      revisedOn: null,
      reason: null,
      labels: s.labels,
      rows: s.rows.map((r) => ({ ...r, net: r.decreaseNet, tax: r.decreaseTax })),
      recordedBy: s.recordedBy,
    });
    return;
  }
  const id =
    (
      await sql<{ id: string }>`
        INSERT INTO app.bas_lodgement_snapshot
          (company_id, lodgement_id, origin, recorded_by, label_count, decrease_count)
        VALUES (${s.companyId}::uuid, ${s.lodgementId}::uuid, ${s.origin}, ${s.recordedBy}::uuid,
                ${s.labels ? BAS_LABELS.length : 0}, ${s.rows.length})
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

/**
 * Record a lodged BAS and what it reported (DL-1633). The tax module's recordBasLodgement takes
 * the company's lodgement lock (the BAS recording fence, DL-1667) before anything is read; the
 * preparation then runs once (L3), and each decrease's treatment comes from the "note held" flag
 * read with it (never inferred from absence).
 */
export async function recordLodgedBas(trx: Trx, c: RecordBasLodgement): Promise<LodgedBas> {
  const companyId = c.companyId.toLowerCase();
  // T-0465 (ADR-0140 A12, condition c): the changes of earlier lodged periods answered as
  // included in this BAS are stored once with its inputs, under the recording fence.
  const lodgement = await recordBasLodgement(trx, {
    ...c,
    includedInputs: (t) => pendingIncludedInputs(t, { companyId, from: c.from, to: c.to }),
  });
  const q = { companyId, from: lodgement.from, to: lodgement.to };
  if (lodgement.replayed) {
    const again = await prepareSingleSupplyBas(trx, q);
    return { lodgement, snapshot: again.snapshot, warnings: again.lodgedBasWarnings };
  }
  await lock(trx, companyId);
  const prep = await prepareSingleSupplyBas(trx, q);
  // T-0528 AC-3 (SS-PLAT-584): the days not in LedgerForce, kept with the record (a warning).
  await recordBooksStartAtLodgement(trx, { ...q, lodgementId: lodgement.lodgementId });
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
          : m.heldAtLodgement && m.claimedIn === null
            ? 'claimed_in_period'
            : 'excluded',
      sourceType: m.sourceType,
      sourceId: m.sourceId,
      entryId: m.entryId,
      decreaseNet: m.decreaseNet,
      decreaseTax: m.decreaseTax,
    })),
  });
  const snapshot = await lodgedBasSnapshot(trx, {
    companyId,
    lodgementId: lodgement.lodgementId,
  });
  if (!snapshot) throw new Error('bas_lodgement_snapshot not found after insert');
  const warnings = await lodgedBasWarningsOf(trx, {
    ...q,
    lodgement: prep.lodgement ?? lodgement,
    snapshot,
    confirmationCandidates: [],
    carriedIn: prep.carriedIn,
    assumed: [],
    asAt: prep.asAt,
  });
  return { lodgement, snapshot, warnings };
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

const SOURCE_TYPES: readonly string[] = [
  'single_supply_cancellation',
  'single_supply_refund',
  'single_supply_final_invoice',
  'single_supply_variation',
];

/**
 * Confirm which decreases a lodgement recorded without a snapshot claimed (DL-1636). Idempotent
 * (security review L2, DL-1667): the list is taken as a set (a repeated item counts once), and
 * under the lodgement lock a stored confirmation with the same set is returned as a replay.
 */
export async function confirmLodgedBasDecreases(
  trx: Trx,
  c: ConfirmLodgedBasDecreases,
): Promise<LodgedBasSnapshot & { readonly replayed: boolean }> {
  const companyId = c.companyId.toLowerCase();
  const key = (m: { sourceType: string; sourceId: string }) =>
    `${m.sourceType}:${m.sourceId.toLowerCase()}`;
  const asked = [...new Set(c.claimed.map(key))].sort();
  /** The lodgement, its snapshot, and the stored confirmation when this request replays it. */
  const look = async () => {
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
    const existing = l ? await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id }) : null;
    const replay =
      existing?.origin === 'preparer_confirmed' &&
      existing.decreases
        .filter((d) => d.treatment !== 'excluded')
        .map(key)
        .sort()
        .join(',') === asked.join(',');
    return { l, existing, replay };
  };
  // A replay writes nothing: answered before the exclusive lock, so it never holds the company's
  // postings (security re-review L-A, DL-1674); checked again under the lock for racing requests.
  const before = await look();
  if (before.existing && before.replay) return { ...before.existing, replayed: true };
  await lock(trx, companyId);
  const { l, existing, replay } = await look();
  if (!l) return fail('UNKNOWN_LODGEMENT', `BAS lodgement ${c.lodgementId} not found`);
  if (existing && replay) return { ...existing, replayed: true };
  if (existing) {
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
  const candidates = new Map(prep.confirmationCandidates.map((m) => [key(m), m]));
  const claimed = new Set<string>();
  for (const k of c.claimed) {
    if (!SOURCE_TYPES.includes(k.sourceType)) {
      fail('NOT_A_CANDIDATE', 'source_type is not one of the four decrease sources');
    }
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
        FROM app.bas_lodgement_record_decrease_effective x
        JOIN app.bas_lodgement l ON l.tenant_id = x.tenant_id AND l.id = x.lodgement_id
       WHERE x.company_id = ${companyId}::uuid AND x.source_type = ${r.sourceType}
         AND x.source_id = ${r.sourceId}::uuid AND x.treatment <> 'excluded'`.execute(trx);
    const o = other.rows[0];
    if (o) {
      fail(
        'ALREADY_CLAIMED',
        `${r.sourceType} ${r.sourceId} is already claimed in the BAS lodged for ${o.period_from}..${o.period_to}. ` +
          'If both BASs claimed it, enter what this BAS lodged as a lodgement statement instead: ' +
          'LedgerForce then records the double claim and warns on both BASs until one is revised ' +
          'with the ATO (T-0464 review 1 M4)',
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
  return { ...snap, replayed: false };
}
