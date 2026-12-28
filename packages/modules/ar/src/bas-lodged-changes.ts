/**
 * Changes to a lodged BAS period after lodgement (T-0465, RQ-0268, ADR-0140 amendment A12,
 * DL-1798..DL-1800). Wired into the preparation
 * (`prepareSingleSupplyBas`: `lodgedPeriod`, `includedChanges`, LODGED_PERIOD_CHANGED).
 *
 * A lodged BAS keeps what it reported. Its period's ledger can still change: an entry dated in the
 * period posted later, a reversal, and on the cash basis an allocation or its reversal dated in the
 * period. Such a change is an input of the period's labels today (`basInputs`) that the record did
 * not include (`app.bas_lodgement_input`, stored under the BAS recording fence when the lodgement
 * was recorded): right by construction, whatever the commit order. A lodgement recorded before
 * migration `ar_bas_lodged_period_changes` has no stored inputs; then the inputs committed after the record's time are
 * listed, which may list too much, never too little, and the text says so.
 *
 * - The effect of a change is the label query itself, limited to the change, on the lodged period's
 *   basis and days; GST payable moves by Δ1A − Δ1B (positive: under-paid; negative: over-paid).
 * - Not a change: an input with no effect on any label; a decrease over $75 that the
 *   adjustment-note rules (ADR-0140 R5–R10, A4–A11) treat — they carry it themselves.
 * - A change and its own reversal that both came after the record and cancel out are listed
 *   together and need no answer.
 * - A person answers each change (append-only, the latest counts): `included_later` names a later
 *   BAS period not yet lodged, whose preparation then adds the change, lists it and stores it in
 *   its record once — changeable until that BAS is recorded, final after; if that BAS was recorded
 *   without it, the change is open again. `revised` names a revision statement of the lodged BAS
 *   recorded after the change.
 * - Whether the ATO allows a correction on a later BAS is not decided here (RQ-0257 U1–U5).
 * Nothing posts; the answers are written under the BAS recording fence.
 */
import { holdBasRecordingFence, type Database } from '@ledgerforce/db';
import {
  BAS_LABELS,
  BasPreparationError,
  basInputs,
  basisForPeriod,
  basLabels,
  CASH_SETTLEMENT_SOURCE_TYPES,
  type BasLabel,
  type GstBasis,
} from '@ledgerforce/tax';
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';
import { ADJUSTMENT_NOTE_REQUIRED_OVER, decreasesCte } from './single-supply-bas.ts';

type Trx = Transaction<Database>;

export type LodgedChangeErrorCode =
  | 'NOTHING_TO_ANSWER'
  | 'ANSWER_FINAL'
  | 'REVISION_REQUIRED'
  | 'REVISION_BEFORE_CHANGE'
  | 'UNKNOWN_CHANGE'
  | 'UNKNOWN_LODGEMENT'
  | 'LATER_PERIOD_LODGED'
  | 'INVALID_ANSWER';

export class LodgedChangeError extends Error {
  readonly code: LodgedChangeErrorCode;
  constructor(code: LodgedChangeErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'LodgedChangeError';
  }
}

export interface LodgedChangeAnswer {
  readonly answer: 'included_later' | 'revised';
  readonly laterFrom: string | null;
  readonly laterTo: string | null;
  readonly statementId: string | null;
  readonly reason: string;
  readonly answeredBy: string | null;
  readonly answeredAt: string;
  /** Included in the record of a lodged BAS: the answer can no longer change. */
  readonly final: boolean;
  /** For included_later: the named later BAS's lodgement, once recorded. */
  readonly laterLodgementId: string | null;
  /** The named later BAS was recorded without the change: it is not dealt with. */
  readonly leftOut: boolean;
}

export interface LodgedPeriodChange {
  readonly key: string;
  readonly kind: 'entry' | 'allocation';
  readonly documentEntryId: string;
  readonly entryNo: string | null;
  readonly sourceType: string;
  readonly memo: string | null;
  readonly date: string;
  readonly recordedAt: string;
  readonly labels: Readonly<Record<BasLabel, string>>;
  /** Δ1A − Δ1B: positive = GST under-paid, negative = over-paid. */
  readonly gst: string;
  readonly group: string;
  readonly needsAnswer: boolean;
  readonly answer: LodgedChangeAnswer | null;
  /**
   * DL-1836's count rule (ADR-0140 A12): how often the change is dealt with: included by an
   * effective lodged BAS record, or answered `revised`. Exactly once is right; more is warned.
   */
  readonly count: number;
  /** The lodged BASs whose effective records include it, first lodged first. */
  readonly includedIn: readonly string[];
}

export interface LodgedPeriodChanges {
  readonly lodgementId: string;
  readonly from: string;
  readonly to: string;
  readonly basis: GstBasis | null;
  readonly identifiedBy: 'inputs' | 'time';
  readonly changes: readonly LodgedPeriodChange[];
}

export interface IncludedChange {
  readonly sourceLodgementId: string;
  readonly sourceFrom: string;
  readonly sourceTo: string;
  readonly key: string;
  readonly date: string;
  readonly labels: Readonly<Record<BasLabel, string>>;
  readonly gst: string;
}

const zeroLabels = (): Record<BasLabel, Decimal> =>
  Object.fromEntries(BAS_LABELS.map((l) => [l, new Decimal(0)])) as Record<BasLabel, Decimal>;
const numeric = (v: Decimal) => Money.of(v.toString(), 'AUD').toNumericString();
const gstOf = (r: Readonly<Record<BasLabel, string>>) =>
  new Decimal(r['1A']).minus(new Decimal(r['1B']));

/**
 * The labels an included change moves in the later BAS. Today every label moves with its GST, as a
 * carried decrease does under ADR-0140 A5. T-0475 decides whether G labels should move; this is the
 * one place to change it.
 */
export function includedLabelMoves(
  effect: Readonly<Record<BasLabel, string>>,
): Record<BasLabel, string> {
  return { ...effect };
}

interface LodgementRow {
  id: string;
  from: string;
  to: string;
  created_at: string;
}

async function lodgementOf(trx: Trx, companyId: string, lodgementId: string) {
  return (
    await sql<LodgementRow>`
      SELECT id::text, to_char(period_from, 'YYYY-MM-DD') AS "from",
             to_char(period_to, 'YYYY-MM-DD') AS "to", created_at::text
        FROM app.bas_lodgement
       WHERE company_id = ${companyId}::uuid AND id = ${lodgementId}::uuid`.execute(trx)
  ).rows[0];
}

async function basisOf(trx: Trx, companyId: string, l: LodgementRow): Promise<GstBasis | null> {
  const stored = (
    await sql<{ basis: GstBasis }>`
      SELECT basis FROM app.bas_lodgement_input_set WHERE lodgement_id = ${l.id}::uuid`.execute(trx)
  ).rows[0];
  if (stored) return stored.basis;
  // T-0499: one basis per company; the recording trigger stores it on the lodgement.
  const recorded = (
    await sql<{ basis: GstBasis | null }>`
      SELECT gst_basis AS basis FROM app.bas_lodgement WHERE id = ${l.id}::uuid`.execute(trx)
  ).rows[0];
  if (recorded?.basis) return recorded.basis;
  try {
    return (await basisForPeriod(trx, { companyId, from: l.from, to: l.to })).basis;
  } catch (e) {
    if (e instanceof BasPreparationError) return null;
    throw e;
  }
}

async function effectOf(
  trx: Trx,
  companyId: string,
  basis: GstBasis,
  p: { from: string; to: string },
  kind: 'entry' | 'allocation',
  id: string,
): Promise<{ labels: Record<BasLabel, string>; documentEntryId: string }> {
  if (kind === 'entry') {
    const labels = await basLabels(trx, {
      companyId,
      basis,
      from: p.from,
      to: p.to,
      entryIds: [id],
      ...(basis === 'cash' ? { allocationIds: [] } : {}),
    });
    return { labels, documentEntryId: id };
  }
  const docs = (
    await sql<{ entry_id: string; cash: boolean }>`
      SELECT s.entry_id::text,
             (e.source_type = ANY(${sql.val([...CASH_SETTLEMENT_SOURCE_TYPES])}::text[])) AS cash
        FROM app.allocation a
        JOIN app.subledger_entry s ON s.id IN (a.from_entry_id, a.to_entry_id)
        JOIN app.journal_entry e ON e.id = s.entry_id
       WHERE a.company_id = ${companyId}::uuid AND a.id = ${id}::uuid`.execute(trx)
  ).rows;
  const entryIds = docs.map((x) => x.entry_id);
  const labels = await basLabels(trx, {
    companyId,
    basis,
    from: p.from,
    to: p.to,
    entryIds,
    allocationIds: [id],
  });
  return { labels, documentEntryId: docs.find((x) => !x.cash)?.entry_id ?? entryIds[0] ?? '' };
}

interface AnswerRow {
  change_key: string;
  answer: 'included_later' | 'revised';
  later_from: string | null;
  later_to: string | null;
  statement_id: string | null;
  reason: string;
  answered_by: string | null;
  created_at: string;
}

async function latestAnswers(trx: Trx, companyId: string, lodgementId: string) {
  const rows = (
    await sql<AnswerRow>`
      SELECT DISTINCT ON (change_key) change_key, answer,
             to_char(later_from, 'YYYY-MM-DD') AS later_from, to_char(later_to, 'YYYY-MM-DD') AS later_to,
             statement_id::text, reason, answered_by::text, created_at::text
        FROM app.bas_lodged_change_answer
       WHERE company_id = ${companyId}::uuid AND lodgement_id = ${lodgementId}::uuid
       ORDER BY change_key, created_at DESC, id DESC`.execute(trx)
  ).rows;
  return new Map(rows.map((r) => [r.change_key, r]));
}

/** A change of an earlier lodged period that an effective lodged BAS record includes. */
export interface IncludedItem {
  /** The lodged BAS whose record includes it. */
  readonly lodgementId: string;
  /** The lodged BAS whose period it changed. */
  readonly sourceLodgementId: string;
  readonly key: string;
}

/**
 * Every change of an earlier lodged period that an effective lodged BAS record includes (ADR-0140
 * A12): a statement's correction rows with item key `entry:`/`allocation:`, or, for a record still
 * the one made at lodgement (version 0), the included inputs stored with the lodgement (a
 * correction row can only belong to a statement: T-0464 re-review 3 m5). First lodged first.
 */
export async function includedItemsOf(
  trx: Trx,
  companyId: string,
  q: { sourceLodgementId?: string; lodgementId?: string } = {},
): Promise<IncludedItem[]> {
  const rows = (
    await sql<{ lodgement_id: string; source_lodgement_id: string; key: string }>`
      SELECT x.lodgement_id::text, x.source_lodgement_id::text, x.key FROM (
        SELECT i.lodgement_id, i.source_lodgement_id, i.item_key AS key
          FROM app.bas_lodgement_included_correction_effective i
         WHERE i.company_id = ${companyId}::uuid AND i.item_key ~ '^(entry|allocation):'
        UNION ALL
        SELECT n.lodgement_id, n.source_lodgement_id, n.kind || ':' || n.input_id::text
          FROM app.bas_lodgement_input n
         WHERE n.company_id = ${companyId}::uuid AND n.source_lodgement_id IS NOT NULL
           -- The record made at lodgement is the effective one (or not stored yet, while the
           -- lodgement is being recorded): no statement has replaced it.
           AND NOT EXISTS (SELECT 1 FROM app.bas_lodgement_record_effective e
                            WHERE e.tenant_id = n.tenant_id AND e.lodgement_id = n.lodgement_id
                              AND e.version > 0)) x
        JOIN app.bas_lodgement_effective o ON o.id = x.lodgement_id
       WHERE TRUE
             ${q.sourceLodgementId ? sql`AND x.source_lodgement_id = ${q.sourceLodgementId.toLowerCase()}::uuid` : sql``}
             ${q.lodgementId ? sql`AND x.lodgement_id = ${q.lodgementId.toLowerCase()}::uuid` : sql``}
       ORDER BY o.lodged_on, o.period_from, x.key`.execute(trx)
  ).rows;
  return rows.map((r) => ({
    lodgementId: r.lodgement_id,
    sourceLodgementId: r.source_lodgement_id,
    key: r.key,
  }));
}

async function lodgementForPeriod(trx: Trx, companyId: string, from: string, to: string) {
  return (
    await sql<{ id: string }>`
      SELECT id::text FROM app.bas_lodgement
       WHERE company_id = ${companyId}::uuid AND period_from = ${from}::date AND period_to = ${to}::date`.execute(
      trx,
    )
  ).rows[0]?.id;
}

/** The changes to a lodged period since its record, with their effects, groups and answers. */
export async function lodgedPeriodChanges(
  trx: Trx,
  q: { companyId: string; lodgementId: string },
): Promise<LodgedPeriodChanges | null> {
  const companyId = q.companyId.toLowerCase();
  const l = await lodgementOf(trx, companyId, q.lodgementId);
  if (!l) return null;
  const set = (
    await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM app.bas_lodgement_input_set
       WHERE lodgement_id = ${l.id}::uuid`.execute(trx)
  ).rows[0];
  const identifiedBy = (set?.n ?? 0) > 0 ? 'inputs' : 'time';
  const basis = await basisOf(trx, companyId, l);
  const base = { lodgementId: l.id, from: l.from, to: l.to, basis, identifiedBy } as const;
  if (basis === null) return { ...base, changes: [] };

  const now = await basInputs(trx, { companyId, basis, from: l.from, to: l.to });
  let newEntries: string[];
  let newAllocations: string[];
  if (identifiedBy === 'inputs') {
    const stored = (
      await sql<{ kind: string; input_id: string }>`
        SELECT kind, input_id::text FROM app.bas_lodgement_input
         WHERE lodgement_id = ${l.id}::uuid AND source_lodgement_id IS NULL`.execute(trx)
    ).rows;
    const had = new Set(stored.map((r) => `${r.kind}:${r.input_id}`));
    newEntries = now.entryIds.filter((id) => !had.has(`entry:${id}`));
    newAllocations = now.allocationIds.filter((id) => !had.has(`allocation:${id}`));
  } else {
    const later = async (table: 'journal_entry' | 'allocation', ids: readonly string[]) =>
      ids.length === 0
        ? []
        : (
            await sql<{ id: string }>`
              SELECT id::text FROM ${sql.table(`app.${table}`)}
               WHERE id = ANY(${sql.val([...ids])}::uuid[])
                 AND ${table === 'journal_entry' ? sql.ref('posted_at') : sql.ref('created_at')} >= ${l.created_at}::timestamptz`.execute(
              trx,
            )
          ).rows.map((r) => r.id);
    newEntries = await later('journal_entry', now.entryIds);
    newAllocations = await later('allocation', now.allocationIds);
  }
  if (newEntries.length > 0) {
    const noted = new Set(
      (
        await sql<{ entry_id: string }>`
          ${decreasesCte(companyId)}
          SELECT d.entry_id::text FROM decreases d
           WHERE d.tax > ${ADJUSTMENT_NOTE_REQUIRED_OVER}::numeric
             AND d.entry_id = ANY(${sql.val(newEntries)}::uuid[])`.execute(trx)
      ).rows.map((r) => r.entry_id),
    );
    newEntries = newEntries.filter((id) => !noted.has(id));
  }

  const meta = new Map(
    (newEntries.length + newAllocations.length === 0
      ? []
      : (
          await sql<{
            key: string;
            entry_no: string | null;
            source_type: string;
            memo: string | null;
            date: string;
            recorded_at: string;
            reversal_of: string | null;
          }>`
            SELECT 'entry:' || e.id::text AS key, e.entry_no, e.source_type, e.memo,
                   to_char(e.entry_date, 'YYYY-MM-DD') AS date, e.posted_at::text AS recorded_at,
                   e.reversal_of_id::text AS reversal_of
              FROM app.journal_entry e WHERE e.id = ANY(${sql.val(newEntries)}::uuid[])
            UNION ALL
            SELECT 'allocation:' || a.id::text, NULL, 'allocation', NULL,
                   to_char(a.allocation_date, 'YYYY-MM-DD'), a.created_at::text,
                   a.reversal_of_id::text
              FROM app.allocation a WHERE a.id = ANY(${sql.val(newAllocations)}::uuid[])`.execute(
            trx,
          )
        ).rows
    ).map((r) => [r.key, r]),
  );

  const raw: Omit<
    LodgedPeriodChange,
    'group' | 'needsAnswer' | 'answer' | 'count' | 'includedIn'
  >[] = [];
  for (const [kind, ids] of [
    ['entry', newEntries],
    ['allocation', newAllocations],
  ] as const) {
    for (const id of ids) {
      const e = await effectOf(trx, companyId, basis, l, kind, id);
      if (BAS_LABELS.every((lb) => new Decimal(e.labels[lb]).isZero())) continue;
      const m = meta.get(`${kind}:${id}`);
      raw.push({
        key: `${kind}:${id}`,
        kind,
        documentEntryId: e.documentEntryId,
        entryNo: m?.entry_no ?? null,
        sourceType: m?.source_type ?? kind,
        memo: m?.memo ?? null,
        date: m?.date ?? '',
        recordedAt: m?.recorded_at ?? '',
        labels: e.labels,
        gst: numeric(gstOf(e.labels)),
      });
    }
  }
  const listed = new Set(raw.map((c) => c.key));
  const groupOf = (c: (typeof raw)[number]) => {
    const r = meta.get(c.key)?.reversal_of;
    const original = r ? `${c.kind}:${r}` : null;
    return original && listed.has(original) ? original : c.key;
  };
  const sums = new Map<string, Record<BasLabel, Decimal>>();
  for (const c of raw) {
    const g = groupOf(c);
    const s = sums.get(g) ?? zeroLabels();
    for (const lb of BAS_LABELS) s[lb] = s[lb].plus(c.labels[lb]);
    sums.set(g, s);
  }
  const answers = await latestAnswers(trx, companyId, l.id);
  const included = new Map<string, string[]>();
  for (const i of await includedItemsOf(trx, companyId, { sourceLodgementId: l.id })) {
    included.set(i.key, [...(included.get(i.key) ?? []), i.lodgementId]);
  }
  const lodgedLater = new Map<string, string | undefined>();
  const changes: LodgedPeriodChange[] = [];
  for (const c of raw) {
    const g = groupOf(c);
    const cancels = BAS_LABELS.every((lb) => (sums.get(g) ?? zeroLabels())[lb].isZero());
    const a = answers.get(c.key);
    const includedIn = included.get(c.key) ?? [];
    // DL-1836's count rule: each effective record that includes it counts once, a revised answer
    // once; an included_later answer naming a BAS not yet recorded counts as dealt with until that
    // BAS is recorded.
    let count = includedIn.length + (a?.answer === 'revised' ? 1 : 0);
    let answer: LodgedChangeAnswer | null = null;
    if (a) {
      const final = includedIn.length > 0;
      let laterLodgementId: string | null = null;
      if (a.answer === 'included_later' && a.later_from && a.later_to) {
        const k = `${a.later_from}..${a.later_to}`;
        if (!lodgedLater.has(k))
          lodgedLater.set(k, await lodgementForPeriod(trx, companyId, a.later_from, a.later_to));
        laterLodgementId = lodgedLater.get(k) ?? null;
      }
      const leftOut =
        a.answer === 'included_later' &&
        laterLodgementId !== null &&
        !includedIn.includes(laterLodgementId);
      if (a.answer === 'included_later' && laterLodgementId === null && count === 0) count = 1;
      answer = {
        answer: a.answer,
        laterFrom: a.later_from,
        laterTo: a.later_to,
        statementId: a.statement_id,
        reason: a.reason,
        answeredBy: a.answered_by,
        answeredAt: a.created_at,
        final,
        laterLodgementId,
        leftOut,
      };
    }
    changes.push({
      ...c,
      group: g,
      needsAnswer: !cancels && count !== 1,
      answer,
      count: cancels ? 1 : count,
      includedIn,
    });
  }
  changes.sort((x, y) => x.date.localeCompare(y.date) || x.key.localeCompare(y.key));
  return { ...base, changes };
}

/** Changes answered as included in the BAS from..to and not yet included in a recorded BAS. */
export async function pendingIncludedChanges(
  trx: Trx,
  q: { companyId: string; from: string; to: string },
): Promise<IncludedChange[]> {
  const companyId = q.companyId.toLowerCase();
  const rows = (
    await sql<{ lodgement_id: string; change_key: string }>`
      SELECT x.lodgement_id::text, x.change_key
        FROM (SELECT DISTINCT ON (lodgement_id, change_key) lodgement_id, change_key, answer,
                     later_from, later_to
                FROM app.bas_lodged_change_answer
               WHERE company_id = ${companyId}::uuid
               ORDER BY lodgement_id, change_key, created_at DESC, id DESC) x
       WHERE x.answer = 'included_later'
         AND x.later_from = ${q.from}::date AND x.later_to = ${q.to}::date
       ORDER BY 1, 2`.execute(trx)
  ).rows;
  const done = new Set(
    (await includedItemsOf(trx, companyId)).map((i) => `${i.sourceLodgementId}|${i.key}`),
  );
  return effectsOf(
    trx,
    companyId,
    rows.filter((r) => !done.has(`${r.lodgement_id}|${r.change_key}`)),
  );
}

/** The changes the effective record of a lodged BAS included. */
export async function recordedIncludedChanges(
  trx: Trx,
  q: { companyId: string; lodgementId: string },
): Promise<IncludedChange[]> {
  const companyId = q.companyId.toLowerCase();
  const rows = (await includedItemsOf(trx, companyId, { lodgementId: q.lodgementId })).map((i) => ({
    lodgement_id: i.sourceLodgementId,
    change_key: i.key,
  }));
  return effectsOf(trx, companyId, rows);
}

async function effectsOf(
  trx: Trx,
  companyId: string,
  rows: readonly { lodgement_id: string; change_key: string }[],
): Promise<IncludedChange[]> {
  const out: IncludedChange[] = [];
  for (const r of rows) {
    const l = await lodgementOf(trx, companyId, r.lodgement_id);
    if (!l) continue;
    const basis = await basisOf(trx, companyId, l);
    if (basis === null) continue;
    const [kind, id = ''] = r.change_key.split(':') as ['entry' | 'allocation', string];
    const e = await effectOf(trx, companyId, basis, l, kind, id);
    const date =
      (
        await sql<{ d: string }>`
          SELECT to_char(${kind === 'entry' ? sql`entry_date` : sql`allocation_date`}, 'YYYY-MM-DD') AS d
            FROM ${sql.table(kind === 'entry' ? 'app.journal_entry' : 'app.allocation')}
           WHERE id = ${id}::uuid`.execute(trx)
      ).rows[0]?.d ?? '';
    const labels = includedLabelMoves(e.labels);
    out.push({
      sourceLodgementId: l.id,
      sourceFrom: l.from,
      sourceTo: l.to,
      key: r.change_key,
      date,
      labels,
      gst: numeric(gstOf(labels)),
    });
  }
  return out;
}

/**
 * The changes answered as included in the BAS `from`..`to` and not yet included by a record, as
 * inputs to store with its lodgement (read under the recording fence by `recordBasLodgement`). A
 * statement stores its own as correction rows (item keys entry:/allocation:, amount NULL; migration
 * `ar_bas_lodgement_statement`).
 */
export async function pendingIncludedInputs(
  trx: Trx,
  q: { companyId: string; from: string; to: string },
): Promise<{ kind: 'entry' | 'allocation'; inputId: string; sourceLodgementId: string }[]> {
  return (await pendingIncludedChanges(trx, q)).map((c) => {
    const [kind, id = ''] = c.key.split(':') as ['entry' | 'allocation', string];
    return { kind, inputId: id, sourceLodgementId: c.sourceLodgementId };
  });
}

export interface AnswerLodgedPeriodChanges {
  readonly companyId: string;
  readonly lodgementId: string;
  readonly keys: readonly string[];
  readonly answer: 'included_later' | 'revised';
  readonly laterFrom?: string;
  readonly laterTo?: string;
  readonly statementId?: string;
  readonly reason: string;
  readonly answeredBy: string;
  readonly idempotencyKey?: string;
}

export interface AnsweredLodgedPeriodChanges {
  readonly lodgementId: string;
  readonly keys: readonly string[];
  readonly replayed: boolean;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Answer changes of a lodged period (see the module comment for the refusals). */
export async function answerLodgedPeriodChanges(
  trx: Trx,
  q: AnswerLodgedPeriodChanges,
): Promise<AnsweredLodgedPeriodChanges> {
  const companyId = q.companyId.toLowerCase();
  const reason = q.reason.trim();
  if (reason.length < 1 || reason.length > 500)
    throw new LodgedChangeError('INVALID_ANSWER', 'the reason is 1 to 500 characters');
  if (q.keys.length === 0 || new Set(q.keys).size !== q.keys.length)
    throw new LodgedChangeError('INVALID_ANSWER', 'name each change once');
  if (q.idempotencyKey !== undefined) {
    const done = (
      await sql<{ change_key: string }>`
        SELECT change_key FROM app.bas_lodged_change_answer
         WHERE company_id = ${companyId}::uuid AND idempotency_key = ${q.idempotencyKey}`.execute(
        trx,
      )
    ).rows.map((r) => r.change_key);
    if (done.length > 0) {
      if ([...done].sort().join() !== [...q.keys].sort().join())
        throw new LodgedChangeError(
          'INVALID_ANSWER',
          'the idempotency key was used for other changes',
        );
      return { lodgementId: q.lodgementId, keys: done, replayed: true };
    }
  }
  await holdBasRecordingFence(trx, companyId);
  const view = await lodgedPeriodChanges(trx, { companyId, lodgementId: q.lodgementId });
  if (!view)
    throw new LodgedChangeError('UNKNOWN_LODGEMENT', `lodgement ${q.lodgementId} not found`);
  const byKey = new Map(view.changes.map((c) => [c.key, c]));
  for (const k of q.keys) {
    const c = byKey.get(k);
    if (!c)
      throw new LodgedChangeError('UNKNOWN_CHANGE', `${k} is not a change of this lodged BAS`);
    if (c.includedIn.length > 0)
      throw new LodgedChangeError(
        'ANSWER_FINAL',
        `${k} is included in a BAS already recorded: the answer is final`,
      );
    if (!c.needsAnswer && c.answer === null)
      throw new LodgedChangeError('NOTHING_TO_ANSWER', `${k} and its reversal cancel out`);
  }
  let laterFrom: string | null = null;
  let laterTo: string | null = null;
  let statementId: string | null = null;
  if (q.answer === 'included_later') {
    if (
      !q.laterFrom ||
      !q.laterTo ||
      !DATE.test(q.laterFrom) ||
      !DATE.test(q.laterTo) ||
      q.laterTo < q.laterFrom
    )
      throw new LodgedChangeError('INVALID_ANSWER', 'name the later BAS period (from and to)');
    if (q.laterFrom <= view.to)
      throw new LodgedChangeError(
        'INVALID_ANSWER',
        `the later BAS must start after ${view.to}, the end of the lodged period`,
      );
    if (await lodgementForPeriod(trx, companyId, q.laterFrom, q.laterTo))
      throw new LodgedChangeError(
        'LATER_PERIOD_LODGED',
        `the BAS for ${q.laterFrom}..${q.laterTo} is already recorded as lodged: name a BAS not yet lodged`,
      );
    laterFrom = q.laterFrom;
    laterTo = q.laterTo;
  } else if (q.answer === 'revised') {
    const rev = q.statementId
      ? (
          await sql<{ created_at: string }>`
            SELECT created_at::text FROM app.bas_lodgement_statement
             WHERE company_id = ${companyId}::uuid AND id = ${q.statementId}::uuid
               AND lodgement_id = ${view.lodgementId}::uuid AND kind = 'revision'`.execute(trx)
        ).rows[0]
      : undefined;
    if (!rev)
      throw new LodgedChangeError(
        'REVISION_REQUIRED',
        'record the revision of the lodged BAS first (LedgerForce sends nothing to the ATO), then name it',
      );
    for (const k of q.keys) {
      const c = byKey.get(k);
      if (c && c.recordedAt >= rev.created_at)
        throw new LodgedChangeError(
          'REVISION_BEFORE_CHANGE',
          `${k} was recorded after that revision: the revision cannot include it`,
        );
    }
    statementId = q.statementId ?? null;
  } else {
    throw new LodgedChangeError('INVALID_ANSWER', 'answer included_later or revised');
  }
  for (const k of q.keys) {
    await sql`
      INSERT INTO app.bas_lodged_change_answer
        (company_id, lodgement_id, change_key, answer, later_from, later_to, statement_id, reason,
         idempotency_key, answered_by)
      VALUES (${companyId}::uuid, ${view.lodgementId}::uuid, ${k}, ${q.answer}, ${laterFrom}::date,
              ${laterTo}::date, ${statementId}::uuid, ${reason}, ${q.idempotencyKey ?? null},
              ${q.answeredBy}::uuid)`.execute(trx);
  }
  return { lodgementId: view.lodgementId, keys: [...q.keys], replayed: false };
}
