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
 * the lodged-BAS warnings read. The same statement again is a replay.
 *
 * Accounting review 1 (ADR-0140 A11, DL-1783..DL-1785): the record says what was really lodged,
 * even when that was wrong, and LedgerForce warns until the error is dealt with.
 * - Labels are as presented on the BAS (G7 and G18 included, never negative, at most cents), and
 *   only those given are stored (B1, M5, minor 3). Without labels, a statement keeps the labels of
 *   an earlier statement, never LedgerForce's prepared figures.
 * - A decrease another BAS also claims may be claimed: a real double claim is recorded and warns
 *   on both BASs until one is revised (M4). No ALREADY_CLAIMED refusal for statements.
 * - `checked` lists the decreases the preparer answered for; only those settle a warning (M3).
 * - A revision needs `lodgedWithAto` (LedgerForce sends nothing to the ATO) and may carry the ATO
 *   reference (M6); a correction keeps the revision day and cannot move the lodgement past it.
 *
 * Accounting re-review 2 (ADR-0140 A13, DL-1807, DL-1808):
 * - `corrections` (R1, R2): GST of an earlier lodged BAS this BAS paid back or corrected, stored
 *   with this version: a decrease claimed twice paid back (`double_claim`, its GST) or a GST
 *   difference of the earlier BAS's labels (`labels`, signed: positive is more GST here). Posts
 *   nothing; the earlier BAS's warning is settled once its correction is recorded here.
 * - `latestConfirmed` (R4, revision only): the preparer checked that this revision is the latest
 *   the ATO holds, although an earlier recorded revision has a later revision day.
 * - m1: a correction without `checked` or `corrections` keeps those of the version it corrects.
 * - m2: only a correction keeps earlier labels when none are given; an entered statement or a
 *   revision without labels stores none (the BAS as lodged or revised was not stated).
 *
 * Refusals: UNKNOWN_LODGEMENT, INVALID_STATEMENT (reason, kind, days, labels, ATO confirmation),
 * NOT_A_CANDIDATE. Nothing posts; no ledger table is written.
 */
import type { Database } from '@ledgerforce/db';
import { closeBasRecordingFence } from '@ledgerforce/ledger';
import { Money } from '@ledgerforce/shared/money';
import { BAS_LABELS, PRESENTED_BAS_LABELS } from '@ledgerforce/tax';
import { sql, type Transaction } from 'kysely';
import { companyToday } from './adjustment-notes.ts';
import { LodgedBasError, type LodgedBasErrorCode } from './bas-lodged-snapshot.ts';
import {
  lodgedBasSnapshot,
  type IncludedCorrection,
  type LodgedBasSnapshot,
} from './bas-snapshot-read.ts';
import { includedItemsOf, lodgedPeriodChanges } from './bas-lodged-changes.ts';
import { ADJUSTMENT_NOTE_REQUIRED_OVER, claimCountsOf, notesHeldOn } from './single-supply-bas.ts';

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
  /**
   * The labels as presented on the BAS as lodged or revised (G7 and G18 included, never negative,
   * at most cents); only these are stored. Left out: an earlier statement's labels are kept, or
   * none are stored.
   */
  readonly labels?: Readonly<Record<string, string>>;
  /** The decreases with GST over $75 the BAS claimed (in its period or carried in). */
  readonly claimed: readonly { sourceType: string; sourceId: string }[];
  /**
   * The decreases the preparer answered for: checked against the BAS as lodged, claimed (listed
   * in `claimed`) or not. Only these settle a warning about them (review 1 M3).
   */
  readonly checked?: readonly { sourceType: string; sourceId: string }[];
  /** Revision only (required true): the revision was lodged with the ATO (review 1 M6). */
  readonly lodgedWithAto?: boolean;
  /** Revision only: the ATO's reference for the revision, if known (1 to 50 characters). */
  readonly atoReference?: string;
  /** Re-review 2 R1/R2: GST of earlier lodged BASs this BAS paid back or corrected. */
  readonly corrections?: readonly CorrectionInput[];
  /** Re-review 2 R4, revision only: checked as the latest revision the ATO holds. */
  readonly latestConfirmed?: boolean;
  /**
   * T-0465 (ADR-0140 A12, T-0464 re-review 3 condition b): the changes of earlier lodged periods
   * this BAS as lodged included (`entry:<id>` / `allocation:<id>`, a change listed on that
   * period). Left out: the ones the current record includes are kept, whatever the kind, so a
   * statement never drops them by not sending them. An empty list: it included none.
   */
  readonly includedChanges?: readonly { sourceLodgementId: string; key: string }[];
  readonly recordedBy?: string;
}

/** A correction a statement includes (see IncludedCorrection; amounts in dollars and cents). */
export type CorrectionInput =
  | {
      readonly kind: 'double_claim';
      readonly sourceLodgementId: string;
      readonly sourceType: string;
      readonly sourceId: string;
      readonly amount: string;
    }
  | { readonly kind: 'labels'; readonly sourceLodgementId: string; readonly amount: string };

/** The item key a correction is stored under (migration `ar_bas_lodgement_statement`). */
export const correctionKey = (c: IncludedCorrection | CorrectionInput): string =>
  c.kind === 'labels'
    ? 'labels'
    : c.kind === 'double_claim'
      ? `decrease:${c.sourceType}:${c.sourceId.toLowerCase()}`
      : `${c.kind}:${c.sourceId.toLowerCase()}`;

const KINDS: readonly string[] = ['entered', 'revision', 'correction'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (d: string) => DAY.test(d) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);

const fail = (code: LodgedBasErrorCode, message: string): never => {
  throw new LodgedBasError(code, message);
};

/**
 * A label amount as presented on a BAS: whole dollars or dollars and cents, never negative
 * (review 1 M5); refused otherwise.
 */
function amountOf(label: string, v: unknown): string {
  if (typeof v !== 'string' || !/^\d{1,15}(\.\d{1,2})?$/.test(v)) {
    return fail(
      'INVALID_STATEMENT',
      `label ${label} must be an amount as on the BAS, in dollars or dollars and cents and not negative, for example 1234 or 1234.56`,
    );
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

/** An earlier lodged BAS a statement can name in a correction (re-review 2). */
export interface CorrectionSource {
  readonly lodgementId: string;
  readonly from: string;
  readonly to: string;
  /** The decreases its effective record claims (a double claim is paid back from these). */
  readonly claimed: readonly { sourceType: string; sourceId: string; decreaseTax: string }[];
}

/**
 * The earlier lodged BASs of the company a statement for this lodgement can correct, latest
 * first (re-review 2 R1, R2): for the statement form.
 */
export async function lodgedBasCorrectionSources(
  trx: Trx,
  q: { companyId: string; lodgementId: string },
): Promise<CorrectionSource[]> {
  const companyId = q.companyId.toLowerCase();
  if (!/^[0-9a-f-]{36}$/i.test(q.lodgementId)) return [];
  const rows = (
    await sql<{ id: string; from: string; to: string }>`
      SELECT o.id::text, to_char(o.period_from, 'YYYY-MM-DD') AS from,
             to_char(o.period_to, 'YYYY-MM-DD') AS to
        FROM app.bas_lodgement_effective o
        JOIN app.bas_lodgement_effective l ON l.tenant_id = o.tenant_id
         AND l.id = ${q.lodgementId.toLowerCase()}::uuid AND l.company_id = o.company_id
       WHERE o.company_id = ${companyId}::uuid AND o.period_to < l.period_from
       ORDER BY o.period_from DESC`.execute(trx)
  ).rows;
  // Re-review 3 S1: only open double claims are offered (claimed more than once, counting the
  // paybacks of other records); the API takes any claim and the count warns.
  const counts = await claimCountsOf(trx, companyId, q.lodgementId.toLowerCase());
  // Re-review 4 u3 (DL-1840): and every payback the record being corrected holds, so the form
  // shows what it sends back.
  const own = await lodgedBasSnapshot(trx, { companyId, lodgementId: q.lodgementId.toLowerCase() });
  // Re-review 5 v3 (ADR-0140 A13 R30e, DL-1847): with no note held today and a count of one, the
  // claim that stands is offered too, so the person can pay it back if the note cannot be had.
  const single = [...counts].filter(([, n]) => n.count === 1).map(([key]) => key);
  const heldToday = await notesHeldOn(trx, companyId, single, await companyToday(trx));
  const out: CorrectionSource[] = [];
  for (const r of rows) {
    const snap = await lodgedBasSnapshot(trx, { companyId, lodgementId: r.id });
    const lastClaim = (key: string) => {
      const n = counts.get(key);
      return (
        n !== undefined &&
        n.count === 1 &&
        !heldToday.has(key) &&
        n.claimers.some((x) => x.lodgementId === r.id) &&
        !n.paybacks.some((x) => x.sourceLodgementId === r.id)
      );
    };
    const held = (own?.corrections ?? []).flatMap((c) =>
      c.kind === 'double_claim' && c.sourceLodgementId === r.id
        ? [{ sourceType: c.sourceType, sourceId: c.sourceId, decreaseTax: c.amount }]
        : [],
    );
    const open = (snap?.decreases ?? [])
      .filter(
        (d) =>
          d.treatment !== 'excluded' &&
          ((counts.get(`${d.sourceType}:${d.sourceId}`)?.count ?? 1) >= 2 ||
            lastClaim(`${d.sourceType}:${d.sourceId}`)),
      )
      .map((d) => ({
        sourceType: d.sourceType,
        sourceId: d.sourceId,
        decreaseTax: d.decreaseTax,
      }));
    out.push({
      lodgementId: r.id,
      from: r.from,
      to: r.to,
      claimed: [
        ...open,
        ...held.filter(
          (h) => !open.some((o) => o.sourceType === h.sourceType && o.sourceId === h.sourceId),
        ),
      ],
    });
  }
  return out;
}

/** Record a lodgement statement (see the file comment). */
export async function recordLodgedBasStatement(
  trx: Trx,
  c: RecordLodgedBasStatement,
): Promise<
  LodgedBasSnapshot & { readonly replayed: boolean; readonly statementId: string | null }
> {
  const done = await recordStatement(trx, c);
  return { ...done, statementId: done.version > 0 ? done.snapshotId : null };
}

async function recordStatement(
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
  if (c.kind === 'revision' && c.lodgedWithAto !== true) {
    fail(
      'INVALID_STATEMENT',
      'LedgerForce sends nothing to the ATO: lodge the revision with the ATO first, then confirm it was lodged',
    );
  }
  if (c.kind !== 'revision' && c.latestConfirmed !== undefined) {
    fail('INVALID_STATEMENT', 'only a revision is confirmed as the latest the ATO holds');
  }
  if (c.kind !== 'revision' && (c.lodgedWithAto !== undefined || c.atoReference !== undefined)) {
    fail('INVALID_STATEMENT', 'only a revision has an ATO confirmation and reference');
  }
  const atoReference = typeof c.atoReference === 'string' ? c.atoReference.trim() : null;
  if (
    c.atoReference !== undefined &&
    (atoReference === null || atoReference.length < 1 || atoReference.length > 50)
  ) {
    fail('INVALID_STATEMENT', 'the ATO reference has 1 to 50 characters');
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
  // Minor 1: a correction keeps the revision day of the record it corrects.
  const revisedOn =
    c.revisedOn ??
    (c.kind === 'correction'
      ? ((await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id }))?.revisedOn ?? null)
      : null);
  if (
    c.revisedOn !== undefined &&
    revisedOn !== null &&
    (revisedOn < lodgedOn || revisedOn > today)
  ) {
    fail(
      'INVALID_STATEMENT',
      `the revision day must be on or after the lodgement day ${lodgedOn} and not after today`,
    );
  }
  if (c.kind === 'correction' && revisedOn !== null && lodgedOn > revisedOn) {
    fail('INVALID_STATEMENT', `the lodgement day must not be after the revision day ${revisedOn}`);
  }
  const given =
    c.labels === undefined
      ? null
      : Object.fromEntries(
          Object.entries(c.labels).map(([k, v]) => {
            if (!(PRESENTED_BAS_LABELS as readonly string[]).includes(k))
              fail('INVALID_STATEMENT', `label ${k} is not a label of the BAS`);
            return [k, amountOf(k, v)];
          }),
        );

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
  // m1: a correction without `checked` keeps the answers of the version it corrects.
  const previous = await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id });
  const checkedGiven =
    c.checked ??
    (c.kind === 'correction'
      ? (previous?.decreases ?? [])
          .filter((d) => d.checked && byKey.has(`${d.sourceType}:${d.sourceId}`))
          .map((d) => ({ sourceType: d.sourceType, sourceId: d.sourceId }))
      : []);
  const checked = new Set<string>();
  for (const k of checkedGiven) {
    if (!byKey.has(key(k))) {
      fail(
        'NOT_A_CANDIDATE',
        `${k.sourceType} ${k.sourceId} is not a decrease with GST over $75 dated up to ${l.period_to}`,
      );
    }
    checked.add(key(k));
  }
  // A decrease of an earlier period checked and not claimed is stored as excluded, to keep the
  // answer (review 1 M2).
  const rows = candidates.flatMap((m) => {
    const own = m.entry_date >= l.period_from;
    const k = `${m.source_type}:${m.source_id}`;
    const isClaimed = claimed.has(k);
    if (!own && !isClaimed && !checked.has(k)) return [];
    return [
      {
        treatment: !isClaimed ? 'excluded' : own ? 'claimed_in_period' : 'carried_in',
        checked: checked.has(k),
        sourceType: m.source_type,
        sourceId: m.source_id,
        entryId: m.entry_id,
        net: Money.of(m.net, 'AUD').toNumericString(),
        tax: Money.of(m.tax, 'AUD').toNumericString(),
      },
    ];
  });

  const corrections = [
    ...(await correctionsOf(trx, companyId, l, c, previous)).filter(
      (x) => x.kind === 'labels' || x.kind === 'double_claim',
    ),
    ...(await includedChangesOf(trx, companyId, l, c)),
  ];
  const correctionsKey = (cs: readonly (IncludedCorrection | CorrectionInput)[]) =>
    cs
      .map((x) => `${x.sourceLodgementId}:${correctionKey(x)}:${'amount' in x ? x.amount : ''}`)
      .sort()
      .join(',');
  const latestConfirmed = c.latestConfirmed === true;

  // Labels given replace; none given: a correction keeps an earlier statement's (never prepared
  // figures, M5); an entered statement or a revision stores none (re-review 2 m2).
  const labelsOf = (current: LodgedBasSnapshot | null): Record<string, string> | null =>
    given ??
    (c.kind === 'correction' && current?.labelForm === 'presented' ? { ...current.labels } : null);
  const sorted = (o: Readonly<Record<string, string>> | null) =>
    o === null ? null : JSON.stringify(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  const sameAs = (current: LodgedBasSnapshot | null, labels: Record<string, string> | null) =>
    current !== null &&
    current.origin === c.kind &&
    current.lodgedOn === lodgedOn &&
    current.revisedOn === revisedOn &&
    current.reason === reason &&
    current.atoReference === atoReference &&
    current.latestConfirmed === latestConfirmed &&
    correctionsKey(current.corrections) === correctionsKey(corrections) &&
    current.labelForm === (labels ? 'presented' : null) &&
    sorted(current.labels) === sorted(labels) &&
    current.decreases
      .map((d) => `${d.treatment}:${d.sourceType}:${d.sourceId}:${String(d.checked)}`)
      .sort()
      .join(',') ===
      rows
        .map((r) => `${r.treatment}:${r.sourceType}:${r.sourceId}:${String(r.checked)}`)
        .sort()
        .join(',');

  // A replay writes nothing and does not take the lock; checked again under the lock.
  const before = await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id });
  if (before && sameAs(before, labelsOf(before))) return { ...before, replayed: true };
  await closeBasRecordingFence(trx, companyId);
  const current = await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id });
  const labels = labelsOf(current);
  if (current && sameAs(current, labels)) return { ...current, replayed: true };

  // Review 1 M4: a decrease another BAS also claims is recorded as claimed here when that is what
  // was lodged; the lodged-BAS warnings then say it was claimed twice until one is revised.
  await insertLodgementStatement(trx, {
    companyId,
    lodgementId: l.id,
    version: (current?.version ?? 0) + 1,
    kind: c.kind,
    lodgedOn,
    revisedOn,
    reason,
    labels,
    labelForm: 'presented',
    lodgedWithAto: c.kind === 'revision',
    atoReference,
    latestConfirmed,
    rows,
    corrections,
    recordedBy: c.recordedBy ?? null,
  });
  const snap = await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id });
  if (!snap) throw new Error('bas_lodgement_statement not found after insert');
  return { ...snap, replayed: false };
}

/** Insert a statement with its label and decrease rows (migration `ar_bas_lodgement_statement`). */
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
    /** 'presented' for statements; 'raw' (every BAS label) for the recording kinds. */
    labelForm?: 'raw' | 'presented';
    lodgedWithAto?: boolean;
    atoReference?: string | null;
    latestConfirmed?: boolean;
    /** Re-review 2: corrections of earlier lodged BASs this version includes. */
    corrections?: readonly (IncludedCorrection | CorrectionInput)[];
    rows: readonly {
      treatment: string;
      checked?: boolean;
      sourceType: string;
      sourceId: string;
      entryId: string;
      net: string;
      tax: string;
    }[];
    recordedBy: string | null;
  },
): Promise<string> {
  const labelForm = s.labelForm ?? 'raw';
  // Raw labels are every BAS label; presented labels only those given (review 1 B1, minor 3).
  const labelKeys = s.labels
    ? labelForm === 'raw'
      ? [...BAS_LABELS]
      : Object.keys(s.labels).sort()
    : [];
  const id =
    (
      await sql<{ id: string }>`
        INSERT INTO app.bas_lodgement_statement
          (company_id, lodgement_id, version, kind, lodged_on, revised_on, reason, label_count,
           decrease_count, recorded_by, label_form, lodged_with_ato, ato_reference,
           latest_confirmed, correction_count)
        VALUES (${s.companyId}::uuid, ${s.lodgementId}::uuid, ${s.version}, ${s.kind},
                ${s.lodgedOn}::date, ${s.revisedOn}::date, ${s.reason},
                ${labelKeys.length}, ${s.rows.length}, ${s.recordedBy}::uuid,
                ${labelForm}, ${s.lodgedWithAto ?? false}, ${s.atoReference ?? null},
                ${s.latestConfirmed ?? false}, ${(s.corrections ?? []).length})
        RETURNING id::text`.execute(trx)
    ).rows[0]?.id ?? '';
  if (s.labels && labelKeys.length > 0) {
    const labels = s.labels;
    await sql`
      INSERT INTO app.bas_lodgement_statement_label (statement_id, label, amount)
      VALUES ${sql.join(labelKeys.map((lb) => sql`(${id}::uuid, ${lb}, ${labels[lb] ?? '0'}::numeric)`))}`.execute(
      trx,
    );
  }
  for (const r of s.rows) {
    await sql`
      INSERT INTO app.bas_lodgement_statement_decrease
        (company_id, statement_id, treatment, source_type, source_id, entry_id, decrease_net,
         decrease_tax, checked)
      VALUES (${s.companyId}::uuid, ${id}::uuid, ${r.treatment}, ${r.sourceType}, ${r.sourceId}::uuid,
              ${r.entryId}::uuid, ${r.net}::numeric, ${r.tax}::numeric, ${r.checked ?? false})`.execute(
      trx,
    );
  }
  for (const x of s.corrections ?? []) {
    await sql`
      INSERT INTO app.bas_lodgement_included_correction
        (company_id, lodgement_id, record_id, source_lodgement_id, item_key, amount)
      VALUES (${s.companyId}::uuid, ${s.lodgementId}::uuid, ${id}::uuid,
              ${x.sourceLodgementId}::uuid, ${correctionKey(x)},
              ${'amount' in x ? x.amount : null}::numeric)`.execute(trx);
  }
  return id;
}

/**
 * T-0465 (ADR-0140 A12): the changes of earlier lodged periods a statement includes, checked: each
 * names an earlier lodged BAS and a change listed on its period (`lodgedPeriodChanges`) that no
 * other BAS's record includes. Not given: those the current record includes (condition b).
 */
async function includedChangesOf(
  trx: Trx,
  companyId: string,
  l: { id: string; period_from: string },
  c: RecordLodgedBasStatement,
): Promise<IncludedCorrection[]> {
  if (c.includedChanges === undefined) {
    return (await includedItemsOf(trx, companyId, { lodgementId: l.id })).map((i) => {
      const [kind, id = ''] = i.key.split(':') as ['entry' | 'allocation', string];
      return { kind, sourceLodgementId: i.sourceLodgementId, sourceId: id };
    });
  }
  if (!Array.isArray(c.includedChanges) || c.includedChanges.length > 200) {
    return fail('INVALID_STATEMENT', 'included changes must be a list of at most 200');
  }
  const out: IncludedCorrection[] = [];
  const seen = new Set<string>();
  for (const x of c.includedChanges) {
    const sourceLodgementId =
      typeof x.sourceLodgementId === 'string' ? x.sourceLodgementId.toLowerCase() : '';
    const key = typeof x.key === 'string' ? x.key.toLowerCase() : '';
    const m = /^(entry|allocation):([0-9a-f-]{36})$/.exec(key);
    const source = /^[0-9a-f-]{36}$/.test(sourceLodgementId)
      ? (
          await sql<{ id: string; period_to: string }>`
            SELECT id::text, to_char(period_to, 'YYYY-MM-DD') AS period_to
              FROM app.bas_lodgement_effective
             WHERE company_id = ${companyId}::uuid AND id = ${sourceLodgementId}::uuid`.execute(trx)
        ).rows[0]
      : undefined;
    if (!m || !source || source.id === l.id || source.period_to >= l.period_from) {
      return fail(
        'INVALID_STATEMENT',
        'an included change names an earlier lodged BAS and one of its changes (entry:<id> or allocation:<id>)',
      );
    }
    const view = await lodgedPeriodChanges(trx, { companyId, lodgementId: source.id });
    const change = view?.changes.find((ch) => ch.key === key);
    if (!change) {
      return fail('NOT_A_CANDIDATE', `${key} is not a change of the earlier BAS's period`);
    }
    if (change.includedIn.some((id) => id !== l.id)) {
      return fail(
        'INVALID_STATEMENT',
        `${key} is included in another lodged BAS's record: a change is included once`,
      );
    }
    if (seen.has(`${source.id}|${key}`)) fail('INVALID_STATEMENT', 'name each change once');
    seen.add(`${source.id}|${key}`);
    out.push({
      kind: m[1] as 'entry' | 'allocation',
      sourceLodgementId: source.id,
      sourceId: m[2] ?? '',
    });
  }
  return out;
}

/**
 * The corrections a statement includes, checked (re-review 2 R1, R2): each names an earlier lodged
 * BAS of the company; a paid-back double claim names a decrease that BAS's record claims and pays
 * back its GST; a label correction is a non-zero amount in dollars and cents. A correction without
 * `corrections` keeps those of the version it corrects (m1).
 */
async function correctionsOf(
  trx: Trx,
  companyId: string,
  l: { id: string; period_from: string },
  c: RecordLodgedBasStatement,
  previous: LodgedBasSnapshot | null,
): Promise<(IncludedCorrection | CorrectionInput)[]> {
  if (c.corrections === undefined) {
    return c.kind === 'correction' ? [...(previous?.corrections ?? [])] : [];
  }
  if (!Array.isArray(c.corrections) || c.corrections.length > 50) {
    return fail('INVALID_STATEMENT', 'corrections must be a list of at most 50');
  }
  const out: CorrectionInput[] = [];
  const seen = new Set<string>();
  for (const x of c.corrections) {
    const sourceLodgementId =
      typeof x.sourceLodgementId === 'string' ? x.sourceLodgementId.toLowerCase() : '';
    const source = /^[0-9a-f-]{36}$/.test(sourceLodgementId)
      ? (
          await sql<{ id: string; period_to: string }>`
            SELECT id::text, to_char(period_to, 'YYYY-MM-DD') AS period_to
              FROM app.bas_lodgement_effective
             WHERE company_id = ${companyId}::uuid AND id = ${sourceLodgementId}::uuid`.execute(trx)
        ).rows[0]
      : undefined;
    if (!source || source.id === l.id || source.period_to >= l.period_from) {
      return fail('INVALID_STATEMENT', 'a correction names an earlier lodged BAS of the company');
    }
    if (x.kind === 'labels') {
      if (typeof x.amount !== 'string' || !/^-?\d{1,15}(\.\d{1,2})?$/.test(x.amount)) {
        return fail(
          'INVALID_STATEMENT',
          'a label correction is the GST this BAS reports for it, in dollars and cents: positive for more GST, negative for less',
        );
      }
      const amount = Money.of(x.amount, 'AUD');
      if (amount.isZero()) fail('INVALID_STATEMENT', 'a label correction is not zero');
      const k = `${source.id}:labels`;
      if (seen.has(k)) fail('INVALID_STATEMENT', 'one label correction per earlier BAS');
      seen.add(k);
      out.push({ kind: 'labels', sourceLodgementId: source.id, amount: amount.toNumericString() });
      continue;
    }
    if (x.kind !== 'double_claim') {
      return fail('INVALID_STATEMENT', 'a correction is double_claim or labels');
    }
    const sourceId = typeof x.sourceId === 'string' ? x.sourceId.toLowerCase() : '';
    const claim = (
      await lodgedBasSnapshot(trx, { companyId, lodgementId: source.id })
    )?.decreases.find(
      (d) => d.treatment !== 'excluded' && d.sourceType === x.sourceType && d.sourceId === sourceId,
    );
    if (!claim) {
      return fail(
        'NOT_A_CANDIDATE',
        `${String(x.sourceType)} ${String(x.sourceId)} is not a decrease the earlier BAS's record claims`,
      );
    }
    if (
      typeof x.amount !== 'string' ||
      !/^\d{1,15}(\.\d{1,2})?$/.test(x.amount) ||
      !Money.of(x.amount, 'AUD').equals(Money.of(claim.decreaseTax, 'AUD'))
    ) {
      return fail(
        'INVALID_STATEMENT',
        `a double claim is paid back with its GST, $${Money.of(claim.decreaseTax, 'AUD').toNumericString().slice(0, -2)}`,
      );
    }
    const k = `${source.id}:decrease:${claim.sourceType}:${claim.sourceId}`;
    if (seen.has(k)) fail('INVALID_STATEMENT', 'a double claim is paid back once');
    seen.add(k);
    out.push({
      kind: 'double_claim',
      sourceLodgementId: source.id,
      sourceType: claim.sourceType,
      sourceId: claim.sourceId,
      amount: Money.of(claim.decreaseTax, 'AUD').toNumericString(),
    });
  }
  return out;
}
