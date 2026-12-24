/**
 * Documents that cross a change of GST basis (T-0499, RQ-0264, ADR-0146 Proposed, DL-1762): the
 * safety listing of accounting review 1, M1 (T-0456).
 *
 * The label query attributes by the basis of the BAS period. A document (an entry with AR/AP open
 * items: invoice, credit note, bill, write-off, cancellation credit) dated while the earlier basis
 * was in force and still open at the change is therefore mis-reported after it:
 * - accruals → cash: it was reported in full on its date, and the cash query counts the share
 *   settled in cash after the change again (`reported_again`);
 * - cash → accruals: only the share settled before the change was reported; the rest is reported
 *   by no BAS, whether or not it is paid later (`not_reported`).
 *
 * For a BAS period that starts on or after the latest change of basis, every such document that is
 * still open at the period start or has an allocation in the period is listed with the GST open at
 * the change and the labels of the share settled in cash in the period. Reads only; the treatment
 * is ADR-0146 (Proposed). Money as NUMERIC text and decimal.js; no floating point.
 */
import type { Database } from '@ledgerforce/db';
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';
import { BAS_LABELS, basLabels, type BasLabel, type GstBasis } from './bas.ts';

export interface BasisChange {
  /** First day of the basis now in force (YYYY-MM-01). */
  readonly effectiveFrom: string;
  readonly fromBasis: GstBasis;
  readonly toBasis: GstBasis;
}

export interface BasisChangeItem {
  readonly entryId: string;
  readonly entryNo: string | null;
  readonly sourceType: string;
  readonly entryDate: string;
  readonly partyId: string | null;
  /** The basis in force on the entry date (the basis before the change). */
  readonly entryBasis: GstBasis;
  readonly effect: 'reported_again' | 'not_reported';
  /** Gross amount of the document's open items (signed as the items). */
  readonly originalGross: string;
  /** Open at the change (the day before `effectiveFrom`). */
  readonly openAtChange: string;
  /** GST of the part open at the change: 1A for sales documents, 1B for purchases (signed). */
  readonly gstOpenAtChange: Record<'1A' | '1B', string>;
  /** Cash-basis labels of the share settled in cash in this period. */
  readonly settledInPeriod: Record<BasLabel, string>;
}

export interface BasisChangeListing {
  readonly change: BasisChange | null;
  readonly items: readonly BasisChangeItem[];
}

const cents = (d: Decimal) =>
  Money.of(d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP), 'AUD').toNumericString();

/** The latest change of GST basis taking effect on or before `onOrBefore`, or null. */
export async function latestBasisChange(
  trx: Transaction<Database>,
  companyId: string,
  onOrBefore: string,
): Promise<BasisChange | null> {
  const rows = (
    await sql<{ effective_from: string; gst_basis: GstBasis }>`
      SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, gst_basis
        FROM app.tax_settings
       WHERE company_id = ${companyId}::uuid AND effective_from <= ${onOrBefore}::date
       ORDER BY effective_from`.execute(trx)
  ).rows;
  let change: BasisChange | null = null;
  for (let i = 1; i < rows.length; i += 1) {
    const prev = rows[i - 1];
    const cur = rows[i];
    if (prev && cur && prev.gst_basis !== cur.gst_basis)
      change = {
        effectiveFrom: cur.effective_from,
        fromBasis: prev.gst_basis,
        toBasis: cur.gst_basis,
      };
  }
  return change;
}

/**
 * Documents dated before `change` that were open at it, as of `asOf` (still open on that day or
 * allocated from it to `to`); with `from`/`to` the share settled in cash in that period.
 */
export async function basisChangeItems(
  trx: Transaction<Database>,
  q: { companyId: string; from: string; to: string; basis: GstBasis },
): Promise<BasisChangeListing> {
  const companyId = q.companyId.toLowerCase();
  const change = await latestBasisChange(trx, companyId, q.from);
  if (!change || change.toBasis !== q.basis) return { change: null, items: [] };
  return { change, items: await openAtChange(trx, companyId, change, { from: q.from, to: q.to }) };
}

/**
 * Before a change of GST basis is saved (the settings screen, T-0499): the documents dated before
 * `effectiveFrom` and open at it (allocations recorded so far), with the GST at risk. Empty when
 * the basis in force before `effectiveFrom` is the same, or none is.
 */
export async function basisChangePreview(
  trx: Transaction<Database>,
  q: { companyId: string; effectiveFrom: string; gstBasis: GstBasis },
): Promise<BasisChangeListing> {
  const companyId = q.companyId.toLowerCase();
  const before = (
    await sql<{ gst_basis: GstBasis }>`
      SELECT gst_basis FROM app.tax_settings
       WHERE company_id = ${companyId}::uuid AND effective_from < ${q.effectiveFrom}::date
       ORDER BY effective_from DESC LIMIT 1`.execute(trx)
  ).rows[0];
  if (!before || before.gst_basis === q.gstBasis) return { change: null, items: [] };
  const change: BasisChange = {
    effectiveFrom: q.effectiveFrom,
    fromBasis: before.gst_basis,
    toBasis: q.gstBasis,
  };
  return { change, items: await openAtChange(trx, companyId, change, null) };
}

/** Documents dated before `change` and open at it; with `period`, still open or moving in it. */
async function openAtChange(
  trx: Transaction<Database>,
  companyId: string,
  change: BasisChange,
  period: { from: string; to: string } | null,
): Promise<BasisChangeItem[]> {
  const q = period ?? { from: change.effectiveFrom, to: change.effectiveFrom };
  const rows = (
    await sql<{
      entry_id: string;
      entry_no: string | null;
      source_type: string;
      entry_date: string;
      party_id: string | null;
      original: string;
      open_at_change: string;
      open_at_from: string;
      moved_in_period: boolean;
    }>`
      WITH items AS (
        SELECT s.id, s.entry_id, s.party_id, s.base_original_amount AS original
          FROM app.subledger_entry s
          JOIN app.journal_entry e ON e.company_id = s.company_id AND e.id = s.entry_id
         WHERE s.company_id = ${companyId}::uuid AND e.status <> 'draft'
           AND e.entry_date < ${change.effectiveFrom}::date),
      moved AS (
        SELECT i.id, a.allocation_date,
               CASE WHEN a.to_entry_id = i.id THEN a.to_base_amount ELSE a.from_base_amount END AS amount
          FROM items i
          JOIN app.allocation a ON a.company_id = ${companyId}::uuid
               AND (a.to_entry_id = i.id OR a.from_entry_id = i.id)),
      per_item AS (
        SELECT i.entry_id, i.party_id, i.original,
               abs(i.original) - coalesce((SELECT sum(m.amount) FROM moved m
                                            WHERE m.id = i.id
                                              AND m.allocation_date < ${change.effectiveFrom}::date), 0)
                 AS open_at_change,
               abs(i.original) - coalesce((SELECT sum(m.amount) FROM moved m
                                            WHERE m.id = i.id AND m.allocation_date < ${q.from}::date), 0)
                 AS open_at_from,
               EXISTS (SELECT 1 FROM moved m WHERE m.id = i.id
                          AND m.allocation_date BETWEEN ${q.from}::date AND ${q.to}::date) AS moved_in_period
          FROM items i)
      SELECT p.entry_id::text, e.entry_no, e.source_type, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date,
             min(p.party_id::text) AS party_id,
             sum(p.original)::text AS original, sum(p.open_at_change)::text AS open_at_change,
             sum(p.open_at_from)::text AS open_at_from, bool_or(p.moved_in_period) AS moved_in_period
        FROM per_item p
        JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = p.entry_id
       GROUP BY p.entry_id, e.entry_no, e.source_type, e.entry_date
      HAVING sum(p.open_at_change) > 0
         AND (${period === null} OR sum(p.open_at_from) > 0 OR bool_or(p.moved_in_period))
       ORDER BY e.entry_date, e.entry_no, p.entry_id`.execute(trx)
  ).rows;
  const items: BasisChangeItem[] = [];
  for (const r of rows) {
    // The document's own labels on the accruals basis (its whole GST), scaled to the part open at
    // the change, as the cash query scales a document by the cash settled.
    const whole = await basLabels(trx, {
      companyId,
      basis: 'accrual',
      from: r.entry_date,
      to: r.entry_date,
      entryIds: [r.entry_id],
    });
    const ratio = new Decimal(r.open_at_change).div(new Decimal(r.original).abs());
    const settledInPeriod =
      period === null
        ? (Object.fromEntries(BAS_LABELS.map((l) => [l, '0.0000'])) as Record<BasLabel, string>)
        : await basLabels(trx, {
            companyId,
            basis: 'cash',
            from: period.from,
            to: period.to,
            entryIds: [r.entry_id],
          });
    // A document with no GST (a receipt or payment left unallocated) is not at risk.
    if (allZero(whole) && allZero(settledInPeriod)) continue;
    const sign = new Decimal(r.original).isNegative() ? -1 : 1;
    items.push({
      entryId: r.entry_id,
      entryNo: r.entry_no,
      sourceType: r.source_type,
      entryDate: r.entry_date,
      partyId: r.party_id,
      entryBasis: change.fromBasis,
      effect: change.toBasis === 'cash' ? 'reported_again' : 'not_reported',
      originalGross: cents(new Decimal(r.original)),
      openAtChange: cents(new Decimal(r.open_at_change).times(sign)),
      gstOpenAtChange: {
        '1A': cents(new Decimal(whole['1A']).times(ratio)),
        '1B': cents(new Decimal(whole['1B']).times(ratio)),
      },
      settledInPeriod,
    });
  }
  return items;
}

/** The GST open at the change over a listing (1A and 1B, NUMERIC(19,4) text). */
export function basisChangeGstTotal(
  items: readonly BasisChangeItem[],
): Record<'1A' | '1B', string> {
  const sum = (l: '1A' | '1B') =>
    cents(items.reduce((t, i) => t.plus(i.gstOpenAtChange[l]), new Decimal(0)));
  return { '1A': sum('1A'), '1B': sum('1B') };
}

/** True when every label of a record is zero. */
export const allZero = (labels: Record<BasLabel, string>): boolean =>
  BAS_LABELS.every((l) => new Decimal(labels[l]).isZero());
