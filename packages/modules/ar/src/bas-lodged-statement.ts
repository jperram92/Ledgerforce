/**
 * Lodgement statements (T-0464, RQ-0257, DL-1739, DL-1740, ADR-0140 amendment A10).
 *
 * `recordLodgedBasStatement` stores a new version of a lodged BAS record, which supersedes the
 * previous one (the snapshot stored with the lodgement or confirmation is version 0):
 * - `entered`: what the BAS as lodged reported (labels and the decreases it claimed), when it
 *   differs from the stored record, or to state the stored claims are what was lodged (this
 *   settles STORED_CLAIM_AFTER_LODGEMENT_DAY, which replays only records stored at lodgement);
 * - `revision`: the BAS was revised with the ATO on `revisedOn`;
 * - `correction`: the record was mistyped (the lodgement day, or the decreases ticked).
 * Nothing is updated or deleted; the latest version is the effective record that carry-forward and
 * the lodged-BAS warnings read. A decrease is claimed by at most one effective record
 * (ALREADY_CLAIMED; the database checks it again at commit). The same statement again is a replay.
 *
 * Refusals: UNKNOWN_LODGEMENT, INVALID_STATEMENT (reason, kind, days, labels), NOT_A_CANDIDATE,
 * ALREADY_CLAIMED. Nothing posts; no ledger table is written.
 */
import type { Database } from '@ledgerforce/db';
import { closeBasRecordingFence } from '@ledgerforce/ledger';
import { Money } from '@ledgerforce/shared/money';
import { BAS_LABELS, type BasLabel } from '@ledgerforce/tax';
import { sql, type Transaction } from 'kysely';
import { companyToday } from './adjustment-notes.ts';
import { LodgedBasError, type LodgedBasErrorCode } from './bas-lodged-snapshot.ts';
import { lodgedBasSnapshot, type LodgedBasSnapshot } from './bas-snapshot-read.ts';
import { ADJUSTMENT_NOTE_REQUIRED_OVER } from './single-supply-bas.ts';

type Trx = Transaction<Database>;

export type LodgedBasStatementKind = 'entered' | 'revision' | 'correction';

export interface RecordLodgedBasStatement {
  readonly companyId: string;
  readonly lodgementId: string;
  readonly kind: LodgedBasStatementKind;
  /** Why the record is restated (1 to 500 characters). */
  readonly reason: string;
  /** Correction only: the day the BAS was actually lodged. */
  readonly lodgedOn?: string;
  /** Revision only (required): the day the BAS was revised with the ATO. */
  readonly revisedOn?: string;
  /** The labels as lodged or revised; labels left out keep the stored amount (or 0). */
  readonly labels?: Readonly<Record<string, string>>;
  /** The decreases with GST over $75 the BAS claimed (in its period or carried in). */
  readonly claimed: readonly { sourceType: string; sourceId: string }[];
  readonly recordedBy?: string;
}

const KINDS: readonly string[] = ['entered', 'revision', 'correction'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (d: string) => DAY.test(d) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);

const fail = (code: LodgedBasErrorCode, message: string): never => {
  throw new LodgedBasError(code, message);
};

/** A decimal string for a label amount, NUMERIC(19,4); refused otherwise. */
function amountOf(label: string, v: string): string {
  if (!/^-?\d{1,15}(\.\d{1,4})?$/.test(v)) {
    return fail('INVALID_STATEMENT', `label ${label} must be an amount, for example 1234.56`);
  }
  return Money.of(v, 'AUD').toNumericString();
}

interface Candidate {
  source_type: string;
  source_id: string;
  contract_id: string;
  reference: string;
  entry_id: string;
  entry_date: string;
  net: string;
  tax: string;
  note_no: string | null;
  twins: string;
}

/** The decreases with GST over $75 a BAS ending on `periodTo` can deal with: posted, dated up to then. */
async function candidatesOf(trx: Trx, companyId: string, periodTo: string): Promise<Candidate[]> {
  return (
    await sql<Candidate>`
      WITH decreases AS (
        SELECT 'single_supply_cancellation'::text AS source_type, x.contract_id AS source_id,
               x.contract_id, x.entry_id, x.decrease_net AS net, x.decrease_tax AS tax
          FROM app.single_supply_cancellation x
         WHERE x.company_id = ${companyId}::uuid AND x.entry_id IS NOT NULL
        UNION ALL
        SELECT 'single_supply_refund', r.contract_id, r.contract_id, r.entry_id, r.net, r.tax
          FROM app.single_supply_refund r WHERE r.company_id = ${companyId}::uuid
        UNION ALL
        SELECT 'single_supply_final_invoice', z.contract_id, z.contract_id, z.entry_id,
               -z.price_change_net, -z.price_change_tax
          FROM app.single_supply_finalisation z
         WHERE z.company_id = ${companyId}::uuid AND z.price_change_net < 0
        UNION ALL
        SELECT 'single_supply_variation', w.id, w.contract_id, w.entry_id, -w.change_net,
               -w.change_tax
          FROM app.single_supply_variation w
         WHERE w.company_id = ${companyId}::uuid AND w.entry_id IS NOT NULL AND w.change_net < 0),
      -- T-0488 DL-1755: decreases per contract reference and entry date across the company (a
      -- reference is not unique); more than one means each is named by its adjustment note.
      dated AS (
        SELECT d.*, e.entry_date, c.reference,
               count(*) OVER (PARTITION BY c.reference, e.entry_date) AS twins
          FROM decreases d
          JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
          JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id)
      SELECT d.source_type, d.source_id::text AS source_id, d.contract_id::text AS contract_id,
             d.reference, d.entry_id::text AS entry_id,
             to_char(d.entry_date, 'YYYY-MM-DD') AS entry_date, d.net::text AS net, d.tax::text AS tax,
             n.adjustment_note_no AS note_no, d.twins::text AS twins
        FROM dated d
        LEFT JOIN app.adjustment_note n
          ON n.company_id = ${companyId}::uuid AND n.source_type = d.source_type
         AND n.source_id = d.source_id
       WHERE d.entry_date <= ${periodTo}::date
         AND d.tax > ${ADJUSTMENT_NOTE_REQUIRED_OVER}::numeric
       ORDER BY d.entry_date, d.reference, d.source_type, d.source_id`.execute(trx)
  ).rows;
}

export interface StatementCandidate {
  readonly sourceType: string;
  readonly sourceId: string;
  readonly contractId: string;
  readonly reference: string;
  readonly entryId: string;
  readonly entryDate: string;
  readonly decreaseNet: string;
  readonly decreaseTax: string;
  /** Dated in the BAS's own period (claimed there or left out) or earlier (carried in). */
  readonly ownPeriod: boolean;
  /** The number of its adjustment note, if one is issued. */
  readonly adjustmentNoteNo: string | null;
  /** Another decrease of the company has the same reference and date: name it by its note. */
  readonly sharesReferenceAndDate: boolean;
}

/** What a statement for this lodgement can list (T-0464): for the statement form. */
export async function lodgedBasStatementCandidates(
  trx: Trx,
  q: { companyId: string; lodgementId: string },
): Promise<StatementCandidate[]> {
  const companyId = q.companyId.toLowerCase();
  if (!/^[0-9a-f-]{36}$/i.test(q.lodgementId)) return [];
  const l = (
    await sql<{ period_from: string; period_to: string }>`
      SELECT to_char(period_from, 'YYYY-MM-DD') AS period_from,
             to_char(period_to, 'YYYY-MM-DD') AS period_to
        FROM app.bas_lodgement_effective
       WHERE company_id = ${companyId}::uuid AND id = ${q.lodgementId.toLowerCase()}::uuid`.execute(
      trx,
    )
  ).rows[0];
  if (!l) return [];
  return (await candidatesOf(trx, companyId, l.period_to)).map((m) => ({
    sourceType: m.source_type,
    sourceId: m.source_id,
    contractId: m.contract_id,
    reference: m.reference,
    entryId: m.entry_id,
    entryDate: m.entry_date,
    decreaseNet: Money.of(m.net, 'AUD').toNumericString(),
    decreaseTax: Money.of(m.tax, 'AUD').toNumericString(),
    ownPeriod: m.entry_date >= l.period_from,
    adjustmentNoteNo: m.note_no,
    sharesReferenceAndDate: Number.parseInt(m.twins, 10) > 1,
  }));
}

/** Record a lodgement statement (see the file comment). */
export async function recordLodgedBasStatement(
  trx: Trx,
  c: RecordLodgedBasStatement,
): Promise<LodgedBasSnapshot & { readonly replayed: boolean }> {
  const companyId = c.companyId.toLowerCase();
  if (!KINDS.includes(c.kind))
    fail('INVALID_STATEMENT', 'kind must be entered, revision or correction');
  const reason = typeof c.reason === 'string' ? c.reason.trim() : '';
  if (reason.length < 1 || reason.length > 500) {
    fail('INVALID_STATEMENT', 'give the reason for the statement (1 to 500 characters)');
  }
  if (c.kind === 'revision' && c.revisedOn === undefined) {
    fail('INVALID_STATEMENT', 'a revision needs the day the BAS was revised with the ATO');
  }
  if (c.kind !== 'revision' && c.revisedOn !== undefined) {
    fail('INVALID_STATEMENT', 'only a revision has a revision day');
  }
  if (c.kind !== 'correction' && c.lodgedOn !== undefined) {
    fail('INVALID_STATEMENT', 'only a correction changes the lodgement day');
  }
  for (const d of [c.lodgedOn, c.revisedOn]) {
    if (d !== undefined && !isDay(d)) fail('INVALID_STATEMENT', `invalid day ${d}`);
  }
  const lodgementId = c.lodgementId.toLowerCase();
  const l = /^[0-9a-f-]{36}$/.test(lodgementId)
    ? (
        await sql<{ id: string; period_from: string; period_to: string; lodged_on: string }>`
          SELECT id::text, to_char(period_from, 'YYYY-MM-DD') AS period_from,
                 to_char(period_to, 'YYYY-MM-DD') AS period_to,
                 to_char(lodged_on, 'YYYY-MM-DD') AS lodged_on
            FROM app.bas_lodgement_effective
           WHERE company_id = ${companyId}::uuid AND id = ${lodgementId}::uuid`.execute(trx)
      ).rows[0]
    : undefined;
  if (!l) return fail('UNKNOWN_LODGEMENT', `BAS lodgement ${c.lodgementId} not found`);
  const today = await companyToday(trx);
  const lodgedOn = c.lodgedOn ?? l.lodged_on;
  if (lodgedOn <= l.period_to || lodgedOn > today) {
    fail(
      'INVALID_STATEMENT',
      `the lodgement day must be after the period end ${l.period_to} and not after today`,
    );
  }
  const revisedOn = c.revisedOn ?? null;
  if (revisedOn !== null && (revisedOn < lodgedOn || revisedOn > today)) {
    fail(
      'INVALID_STATEMENT',
      `the revision day must be on or after the lodgement day ${lodgedOn} and not after today`,
    );
  }
  for (const k of Object.keys(c.labels ?? {})) {
    if (!(BAS_LABELS as readonly string[]).includes(k))
      fail('INVALID_STATEMENT', `unknown label ${k}`);
  }

  const candidates = await candidatesOf(trx, companyId, l.period_to);
  const key = (m: { sourceType: string; sourceId: string }) =>
    `${m.sourceType}:${m.sourceId.toLowerCase()}`;
  const byKey = new Map(candidates.map((m) => [`${m.source_type}:${m.source_id}`, m]));
  const claimed = new Set<string>();
  for (const k of c.claimed) {
    if (!byKey.has(key(k))) {
      fail(
        'NOT_A_CANDIDATE',
        `${k.sourceType} ${k.sourceId} is not a decrease with GST over $75 dated up to ${l.period_to}`,
      );
    }
    claimed.add(key(k));
  }
  const rows = candidates.flatMap((m) => {
    const own = m.entry_date >= l.period_from;
    const isClaimed = claimed.has(`${m.source_type}:${m.source_id}`);
    if (!own && !isClaimed) return [];
    return [
      {
        treatment: !isClaimed ? 'excluded' : own ? 'claimed_in_period' : 'carried_in',
        sourceType: m.source_type,
        sourceId: m.source_id,
        entryId: m.entry_id,
        net: Money.of(m.net, 'AUD').toNumericString(),
        tax: Money.of(m.tax, 'AUD').toNumericString(),
      },
    ];
  });

  const labelsOf = (current: LodgedBasSnapshot | null): Record<BasLabel, string> | null => {
    if (c.labels === undefined) return current?.labels ?? null;
    const given = c.labels;
    return Object.fromEntries(
      BAS_LABELS.map((lb) => [
        lb,
        given[lb] !== undefined ? amountOf(lb, given[lb]) : (current?.labels?.[lb] ?? '0.0000'),
      ]),
    ) as Record<BasLabel, string>;
  };
  const sameAs = (current: LodgedBasSnapshot | null, labels: Record<BasLabel, string> | null) =>
    current !== null &&
    current.origin === c.kind &&
    current.lodgedOn === lodgedOn &&
    current.revisedOn === revisedOn &&
    current.reason === reason &&
    JSON.stringify(current.labels) === JSON.stringify(labels) &&
    current.decreases
      .map((d) => `${d.treatment}:${d.sourceType}:${d.sourceId}`)
      .sort()
      .join(',') ===
      rows
        .map((r) => `${r.treatment}:${r.sourceType}:${r.sourceId}`)
        .sort()
        .join(',');

  // A replay writes nothing and does not take the lock; checked again under the lock.
  const before = await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id });
  if (before && sameAs(before, labelsOf(before))) return { ...before, replayed: true };
  await closeBasRecordingFence(trx, companyId);
  const current = await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id });
  const labels = labelsOf(current);
  if (current && sameAs(current, labels)) return { ...current, replayed: true };

  for (const r of rows.filter((x) => x.treatment !== 'excluded')) {
    const other = (
      await sql<{ period_from: string; period_to: string }>`
        SELECT to_char(o.period_from, 'YYYY-MM-DD') AS period_from,
               to_char(o.period_to, 'YYYY-MM-DD') AS period_to
          FROM app.bas_lodgement_record_decrease_effective x
          JOIN app.bas_lodgement o ON o.tenant_id = x.tenant_id AND o.id = x.lodgement_id
         WHERE x.company_id = ${companyId}::uuid AND x.lodgement_id <> ${l.id}::uuid
           AND x.source_type = ${r.sourceType} AND x.source_id = ${r.sourceId}::uuid
           AND x.treatment <> 'excluded'`.execute(trx)
    ).rows[0];
    if (other) {
      fail(
        'ALREADY_CLAIMED',
        `${r.sourceType} ${r.sourceId} is claimed by the BAS lodged for ${other.period_from}..${other.period_to}: record what that BAS claimed first`,
      );
    }
  }
  await insertLodgementStatement(trx, {
    companyId,
    lodgementId: l.id,
    version: (current?.version ?? 0) + 1,
    kind: c.kind,
    lodgedOn,
    revisedOn,
    reason,
    labels,
    rows,
    recordedBy: c.recordedBy ?? null,
  });
  const snap = await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id });
  if (!snap) throw new Error('bas_lodgement_statement not found after insert');
  return { ...snap, replayed: false };
}

/** Insert a statement with its label and decrease rows (migration 0120). */
export async function insertLodgementStatement(
  trx: Trx,
  s: {
    companyId: string;
    lodgementId: string;
    version: number;
    kind: LodgedBasStatementKind | 'at_lodgement' | 'preparer_confirmed';
    lodgedOn: string;
    revisedOn: string | null;
    reason: string | null;
    labels: Readonly<Record<string, string>> | null;
    rows: readonly {
      treatment: string;
      sourceType: string;
      sourceId: string;
      entryId: string;
      net: string;
      tax: string;
    }[];
    recordedBy: string | null;
  },
): Promise<string> {
  const id =
    (
      await sql<{ id: string }>`
        INSERT INTO app.bas_lodgement_statement
          (company_id, lodgement_id, version, kind, lodged_on, revised_on, reason, label_count,
           decrease_count, recorded_by)
        VALUES (${s.companyId}::uuid, ${s.lodgementId}::uuid, ${s.version}, ${s.kind},
                ${s.lodgedOn}::date, ${s.revisedOn}::date, ${s.reason},
                ${s.labels ? BAS_LABELS.length : 0}, ${s.rows.length}, ${s.recordedBy}::uuid)
        RETURNING id::text`.execute(trx)
    ).rows[0]?.id ?? '';
  if (s.labels) {
    const labels = s.labels;
    await sql`
      INSERT INTO app.bas_lodgement_statement_label (statement_id, label, amount)
      VALUES ${sql.join(BAS_LABELS.map((lb) => sql`(${id}::uuid, ${lb}, ${labels[lb] ?? '0'}::numeric)`))}`.execute(
      trx,
    );
  }
  for (const r of s.rows) {
    await sql`
      INSERT INTO app.bas_lodgement_statement_decrease
        (company_id, statement_id, treatment, source_type, source_id, entry_id, decrease_net, decrease_tax)
      VALUES (${s.companyId}::uuid, ${id}::uuid, ${r.treatment}, ${r.sourceType}, ${r.sourceId}::uuid,
              ${r.entryId}::uuid, ${r.net}::numeric, ${r.tax}::numeric)`.execute(trx);
  }
  return id;
}
