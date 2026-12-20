/**
 * Single-supply BAS preparation (T-0218: T-0204 AC-4, AC-7, AC-9 presentation; ADR-0089 addendum
 * A R10; RQ-0206; DL-1140..DL-1143). Builds on the tax module's `prepareBas` (basis guard and the
 * no-negative presentation) and adds what the BAS preparer reviews for prepayments and
 * single-supply contracts. Reads only; writes nothing.
 *
 * - `prepayments`: every prepayment received in the period with its supply pattern —
 *   `customer_prepayment` rows (pattern = supply_type, GP-020) and `single_supply_receipt` rows
 *   (pattern `single_supply`, GP-040a/b or GP-020 on cash), with the contract, its basis and the
 *   date of any later reversal.
 * - `agedUnbilled`: each contract whose GST_ATTRIBUTED_UNBILLED ledger balance (lines carrying the
 *   contract's dimension value, non-draft entries dated on or before the period end) is non-zero
 *   and was attributed (first attribution or renewal, latest on or before the period end) more
 *   than 90 days before the period end.
 * - `errorCorrections`: receipt reversals dated in the period that T-0231 recorded as
 *   `error_correction` (reversed after the receipt's BAS period).
 * - `basisFlags`: contracts open at the period end whose recorded basis differs from the period's
 *   (flagged, not refused: RQ-0171 refuses only the contract's own documents).
 * - `variations`: the contract variations of the period (T-0292, DL-1362, GP-057/GP-060) with the
 *   previous and varied net, the change, its GST and whether adjustment-note particulars apply (a
 *   posted decrease), so the preparer sees why G1/1A moved. A posted variation belongs to the
 *   period of its entry's date (the lock-date policy may move it to the first open date; then
 *   `movedFrom` is the variation date, DL-1408); one that posted nothing to its variation date.
 * - `finalInvoices` and `cancellations` (T-0360, DL-1432): the final invoices and cancellations
 *   of the period with their price change or decrease, listed — like variations — in the period of
 *   their entry's date (a cancellation that posted nothing by its own date) with `movedFrom` (the
 *   document date) when the lock-date policy moved the entry, so the preparer sees why a document
 *   dated in a locked period reports here and is coded by this period (DL-1430).
 * - `gstDrift`: open accruals contracts whose attributed GST differs from round(rate × known net)
 *   (only possible for data written under the superseded per-change rule; DL-1414), with the
 *   residue. A variation or final invoice that would leave it is refused GST_DRIFT; the residue is
 *   a legacy data defect, never corrected by recording a variation the customer did not agree
 *   (DL-1417); its correction is follow-up T-0375.
 *   Current state, not as at the period end.
 * - `missingAdjustmentNotes` (T-0293, ADR-0140 R5, RQ-0243): each decrease whose entry is dated in
 *   the period — cancellation (GP-044a/c), contract refund (GP-044d), final-invoice price
 *   reduction (GP-045c, only where the view returns adjustment-note particulars) and decreasing
 *   variation (GP-057b) — with GST over $75.00 and no issued adjustment note (current state, like
 *   `gstDrift`). Exactly $75.00 is within s 29-80 and not listed. Advisory: nothing is blocked.
 *   T-0414 M2 (DL-1526): a note counts as held only when its issue date is on or before `asAt`
 *   (the preparation date; default today in the company's report time zone, returned).
 * - `missingAdjustmentNotesTotal` and `lodgementWarnings` (T-0414 M1, DL-1528): the net, GST and
 *   GST-inclusive totals of the listed decreases — the prepared labels include them; they are
 *   added back (or deferred to the BAS in which the note is held) unless the notes are issued
 *   before lodgement — and one ADJUSTMENT_NOTES_NOT_HELD warning naming them. T-0407 (RQ-0245,
 *   DL-1545): the supplier is bound too, and an unheld decrease belongs to the first BAS lodged
 *   while the note is held; moving it in the prepared labels needs the lodgement record (T-0427).
 *   The posting and the labels are unchanged.
 * - `lodgement` and `heldOn` (T-0419, RQ-0247, DL-1561, ADR-0140 A2): when the period's BAS
 *   lodgement is recorded (`app.bas_lodgement`), a note counts as held only when it was recorded
 *   (`created_at` as a day in the company's report time zone) on or before the lodgement day,
 *   whatever its printed issue date and the as-at date: a note made after lodgement and dated back
 *   cannot clear a lodged period, and preparing it again gives the same answer. Without a
 *   lodgement, `heldOn` is `asAt` and T-0414's issue-date test applies.
 *
 * Every query filters on the company and runs under RLS (tenant isolation).
 */
import type { Database } from '@ledgerforce/db';
import { Money } from '@ledgerforce/shared/money';
import {
  basLodgementFor,
  BasPreparationError,
  computeTax,
  type BasLodgement,
  prepareBas,
  type GstBasis,
  type PrepareBas,
  type PreparedBas,
} from '@ledgerforce/tax';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';
import { companyToday } from './adjustment-notes.ts';
import { singleSupplyContract } from './single-supply.ts';
import { finalInvoiceOf } from './single-supply-final.ts';

type Trx = Transaction<Database>;

/** Days after the attribution date beyond which an unbilled balance is reported (T-0204 AC-4). */
export const UNBILLED_AGE_DAYS = 90;

export type SupplyPattern =
  'single_supply' | 'progressive_periodic' | 'unknown_total' | 'gst_free' | 'security_deposit';

export interface ContributingPrepayment {
  readonly source: 'customer_prepayment' | 'single_supply_receipt';
  readonly id: string;
  readonly pattern: SupplyPattern;
  readonly partyId: string;
  readonly receiptDate: string;
  readonly gross: string;
  readonly net: string;
  readonly tax: string;
  readonly entryId: string;
  readonly contractId: string | null;
  readonly contractReference: string | null;
  readonly contractBasis: GstBasis | null;
  /** Date of the receipt's reversal (any date), or null. */
  readonly reversalDate: string | null;
}

export interface AgedUnbilled {
  readonly contractId: string;
  readonly reference: string;
  readonly partyId: string;
  readonly attributionDate: string;
  readonly ageDays: number;
  /** GST_ATTRIBUTED_UNBILLED balance (debit − credit) at the period end. */
  readonly balance: string;
}

export interface ErrorCorrection {
  readonly reversalId: string;
  readonly receiptId: string;
  readonly contractId: string;
  readonly reference: string;
  readonly receiptDate: string;
  readonly reversalDate: string;
  /** End of the BAS period the receipt was reported in. */
  readonly basPeriodEnd: string;
  readonly reversedEntryId: string;
  readonly entryId: string;
}

export interface BasisFlag {
  readonly contractId: string;
  readonly reference: string;
  readonly contractBasis: GstBasis;
  readonly periodBasis: GstBasis;
}

export interface VariationInPeriod {
  readonly variationId: string;
  readonly contractId: string;
  readonly reference: string;
  readonly partyId: string;
  readonly variationDate: string;
  readonly previousNet: string;
  readonly variedNet: string;
  /** Signed: + increase, − decrease. */
  readonly changeNet: string;
  /** Signed GST posted for the change; 0 when nothing is posted. */
  readonly changeTax: string;
  /** The GP-057a/b or GP-060 entry; null when the variation posted nothing. */
  readonly entryId: string | null;
  readonly reason: string;
  /** A posted decrease: adjustment-note particulars apply (also within $75). */
  readonly adjustmentNote: boolean;
  /** The entry's date; null when nothing was posted. */
  readonly entryDate: string | null;
  /** The variation date when the entry was moved to another date by the lock-date policy. */
  readonly movedFrom: string | null;
}

export interface FinalInvoiceInPeriod {
  readonly contractId: string;
  readonly reference: string;
  readonly partyId: string;
  readonly invoiceId: string;
  readonly invoiceDate: string;
  readonly finalNet: string;
  /** Signed price change on the final invoice (GP-045b/c); 0 without one. */
  readonly priceChangeNet: string;
  readonly priceChangeTax: string;
  readonly entryId: string;
  readonly entryDate: string;
  /** The invoice date when the lock-date policy moved the entry to another date. */
  readonly movedFrom: string | null;
}

export interface CancellationInPeriod {
  readonly contractId: string;
  readonly reference: string;
  readonly partyId: string;
  readonly cancelDate: string;
  readonly refundDecision: 'agreed' | 'undecided';
  readonly decreaseNet: string;
  readonly decreaseTax: string;
  /** The GP-044a/c entry; null when the cancellation posted nothing. */
  readonly entryId: string | null;
  readonly entryDate: string | null;
  /** The cancellation date when the lock-date policy moved the entry to another date. */
  readonly movedFrom: string | null;
}

export interface GstDrift {
  readonly contractId: string;
  readonly reference: string;
  readonly knownNet: string;
  readonly attributedTax: string;
  /** round(rate × known net) by the company rule. */
  readonly correctedTax: string;
  /** correctedTax − attributedTax. */
  readonly residue: string;
}

export type DecreaseSource =
  | 'single_supply_cancellation'
  | 'single_supply_refund'
  | 'single_supply_final_invoice'
  | 'single_supply_variation';

/** A decrease with GST over $75 and no issued adjustment note (ADR-0140 R5). */
export interface MissingAdjustmentNote {
  readonly sourceType: DecreaseSource;
  /** The contract (cancellation, refund, final invoice) or the variation. */
  readonly sourceId: string;
  readonly contractId: string;
  readonly reference: string;
  readonly partyId: string;
  /** The source document date. */
  readonly documentDate: string;
  readonly entryId: string;
  readonly entryDate: string;
  readonly decreaseNet: string;
  readonly decreaseTax: string;
}

/** GST decrease above which a decrease needs an issued adjustment note (s 29-80, RQ-0243). */
export const ADJUSTMENT_NOTE_REQUIRED_OVER = '75.00';

/** Totals of the decreases listed in `missingAdjustmentNotes` (NUMERIC(19,4) text). */
export interface MissingAdjustmentNotesTotal {
  readonly decreaseNet: string;
  readonly decreaseTax: string;
  /** Net + GST: the G1 (GST-inclusive) amount. */
  readonly decreaseGross: string;
}

/** A warning to resolve before the BAS is lodged (T-0414 M1). */
export interface BasLodgementWarning extends MissingAdjustmentNotesTotal {
  readonly code: 'ADJUSTMENT_NOTES_NOT_HELD';
  readonly message: string;
  readonly count: number;
  /** The day the notes are held at: the lodgement day for a lodged period, else the as-at date. */
  readonly asAt: string;
  /** The recorded lodgement day of the period, or null when it is not lodged (T-0419). */
  readonly lodgedOn: string | null;
}

export interface PrepareSingleSupplyBas extends PrepareBas {
  /**
   * YYYY-MM-DD preparation date: an adjustment note counts as held only when issued on or before
   * it. Default: today in the company's report time zone.
   */
  readonly asAt?: string;
}

export interface SingleSupplyBasPreparation extends PreparedBas {
  /** The preparation date. */
  readonly asAt: string;
  /** The recorded lodgement of this period, or null (T-0419). */
  readonly lodgement: BasLodgement | null;
  /** The day the adjustment notes are held at: the lodgement day, else `asAt` (T-0419). */
  readonly heldOn: string;
  readonly prepayments: readonly ContributingPrepayment[];
  readonly agedUnbilled: readonly AgedUnbilled[];
  readonly errorCorrections: readonly ErrorCorrection[];
  readonly basisFlags: readonly BasisFlag[];
  readonly variations: readonly VariationInPeriod[];
  readonly finalInvoices: readonly FinalInvoiceInPeriod[];
  readonly cancellations: readonly CancellationInPeriod[];
  readonly gstDrift: readonly GstDrift[];
  readonly missingAdjustmentNotes: readonly MissingAdjustmentNote[];
  readonly missingAdjustmentNotesTotal: MissingAdjustmentNotesTotal;
  readonly lodgementWarnings: readonly BasLodgementWarning[];
}

const AS_AT_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (d: string) =>
  AS_AT_RE.test(d) &&
  !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) &&
  new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);

/** Dollars and cents for a message: half-up to cents, never a JS number. */
const dollars = (v: Decimal) =>
  `$${Money.of(v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toString(), 'AUD')
    .toNumericString()
    .slice(0, -2)}`;

const numeric = (v: string) => Money.of(v, 'AUD').toNumericString();

export async function prepareSingleSupplyBas(
  trx: Trx,
  q: PrepareSingleSupplyBas,
): Promise<SingleSupplyBasPreparation> {
  if (q.asAt !== undefined && !isDate(q.asAt)) {
    throw new BasPreparationError('INVALID_PERIOD', `invalid as-at date ${q.asAt}`);
  }
  const bas = await prepareBas(trx, q);
  const { companyId, from, to } = bas;
  const asAt = q.asAt ?? (await companyToday(trx));
  const lodgement = await basLodgementFor(trx, { companyId, from, to });
  const heldOn = lodgement?.lodgedOn ?? asAt;
  // T-0419 (DL-1561): for a lodged period a note is held only if recorded by the lodgement day.
  const recordedBy = lodgement
    ? sql`AND (n.created_at AT TIME ZONE app.sod_report_timezone())::date <= ${heldOn}::date`
    : sql``;

  const prepayments = (
    await sql<{
      source: ContributingPrepayment['source'];
      id: string;
      pattern: SupplyPattern;
      party_id: string;
      receipt_date: string;
      gross: string;
      net: string;
      tax: string;
      entry_id: string;
      contract_id: string | null;
      reference: string | null;
      gst_basis: GstBasis | null;
      reversal_date: string | null;
    }>`
      SELECT 'customer_prepayment' AS source, p.id::text, p.supply_type AS pattern,
             p.party_id::text, to_char(p.receipt_date, 'YYYY-MM-DD') AS receipt_date,
             p.gross::text, p.net::text, p.tax::text, p.entry_id::text,
             NULL::text AS contract_id, NULL::text AS reference, NULL::text AS gst_basis,
             NULL::text AS reversal_date
        FROM app.customer_prepayment p
       WHERE p.company_id = ${companyId}::uuid
         AND p.receipt_date BETWEEN ${from}::date AND ${to}::date
      UNION ALL
      SELECT 'single_supply_receipt', r.id::text, 'single_supply',
             c.party_id::text, to_char(r.receipt_date, 'YYYY-MM-DD'),
             r.gross::text, r.net::text, r.tax::text, r.entry_id::text,
             c.id::text, c.reference, c.gst_basis,
             to_char(v.reversal_date, 'YYYY-MM-DD')
        FROM app.single_supply_receipt r
        JOIN app.single_supply_contract c ON c.tenant_id = r.tenant_id AND c.id = r.contract_id
        LEFT JOIN app.single_supply_receipt_reversal v
          ON v.tenant_id = r.tenant_id AND v.receipt_id = r.id
       WHERE r.company_id = ${companyId}::uuid
         AND r.receipt_date BETWEEN ${from}::date AND ${to}::date
       ORDER BY receipt_date, id`.execute(trx)
  ).rows.map((r): ContributingPrepayment => ({
    source: r.source,
    id: r.id,
    pattern: r.pattern,
    partyId: r.party_id,
    receiptDate: r.receipt_date,
    gross: numeric(r.gross),
    net: numeric(r.net),
    tax: numeric(r.tax),
    entryId: r.entry_id,
    contractId: r.contract_id,
    contractReference: r.reference,
    contractBasis: r.gst_basis,
    reversalDate: r.reversal_date,
  }));

  const agedUnbilled = (
    await sql<{
      contract_id: string;
      reference: string;
      party_id: string;
      attribution_date: string;
      age_days: number;
      balance: string;
    }>`
      WITH unbilled AS (
        SELECT account_id FROM app.account_role_binding
         WHERE company_id = ${companyId}::uuid AND role = 'GST_ATTRIBUTED_UNBILLED'),
      balances AS (
        SELECT c.id AS contract_id, sum(l.debit - l.credit) AS balance
          FROM app.single_supply_contract c
          JOIN app.journal_line l
            ON l.tenant_id = c.tenant_id AND l.company_id = c.company_id
           AND l.account_id IN (SELECT account_id FROM unbilled)
          JOIN app.dimension_set s
            ON s.tenant_id = l.tenant_id AND s.id = l.dimension_set_id
           AND c.dimension_value_id = ANY(s.value_ids)
          JOIN app.journal_entry e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
         WHERE c.company_id = ${companyId}::uuid
           AND e.status <> 'draft' AND e.entry_date <= ${to}::date
         GROUP BY c.id),
      attributed AS (
        SELECT y.contract_id, max(y.attribution_date) AS attribution_date
          FROM (SELECT contract_id, attribution_date FROM app.single_supply_attribution
                 WHERE company_id = ${companyId}::uuid
                UNION ALL
                SELECT contract_id, attribution_date FROM app.single_supply_attribution_renewal
                 WHERE company_id = ${companyId}::uuid) y
         WHERE y.attribution_date <= ${to}::date
         GROUP BY y.contract_id)
      SELECT c.id::text AS contract_id, c.reference, c.party_id::text,
             to_char(a.attribution_date, 'YYYY-MM-DD') AS attribution_date,
             (${to}::date - a.attribution_date)::int AS age_days, b.balance::text AS balance
        FROM balances b
        JOIN app.single_supply_contract c ON c.id = b.contract_id
        JOIN attributed a ON a.contract_id = b.contract_id
       WHERE b.balance <> 0 AND ${to}::date - a.attribution_date > ${UNBILLED_AGE_DAYS}
       ORDER BY a.attribution_date, c.reference, c.id`.execute(trx)
  ).rows.map((r): AgedUnbilled => ({
    contractId: r.contract_id,
    reference: r.reference,
    partyId: r.party_id,
    attributionDate: r.attribution_date,
    ageDays: r.age_days,
    balance: numeric(r.balance),
  }));

  const errorCorrections = (
    await sql<{
      id: string;
      receipt_id: string;
      contract_id: string;
      reference: string;
      receipt_date: string;
      reversal_date: string;
      bas_period_end: string;
      reversed_entry_id: string;
      entry_id: string;
    }>`
      SELECT v.id::text, v.receipt_id::text, v.contract_id::text, c.reference,
             to_char(r.receipt_date, 'YYYY-MM-DD') AS receipt_date,
             to_char(v.reversal_date, 'YYYY-MM-DD') AS reversal_date,
             to_char(v.bas_period_end, 'YYYY-MM-DD') AS bas_period_end,
             v.reversed_entry_id::text, v.entry_id::text
        FROM app.single_supply_receipt_reversal v
        JOIN app.single_supply_receipt r ON r.tenant_id = v.tenant_id AND r.id = v.receipt_id
        JOIN app.single_supply_contract c ON c.tenant_id = v.tenant_id AND c.id = v.contract_id
       WHERE v.company_id = ${companyId}::uuid AND v.bas_treatment = 'error_correction'
         AND v.reversal_date BETWEEN ${from}::date AND ${to}::date
       ORDER BY v.reversal_date, v.id`.execute(trx)
  ).rows.map((r): ErrorCorrection => ({
    reversalId: r.id,
    receiptId: r.receipt_id,
    contractId: r.contract_id,
    reference: r.reference,
    receiptDate: r.receipt_date,
    reversalDate: r.reversal_date,
    basPeriodEnd: r.bas_period_end,
    reversedEntryId: r.reversed_entry_id,
    entryId: r.entry_id,
  }));

  const basisFlags = (
    await sql<{ id: string; reference: string; gst_basis: GstBasis }>`
      SELECT c.id::text, c.reference, c.gst_basis
        FROM app.single_supply_contract c
       WHERE c.company_id = ${companyId}::uuid AND c.contract_date <= ${to}::date
         AND c.gst_basis <> ${bas.basis}
         AND NOT EXISTS (SELECT 1 FROM app.single_supply_contract_status s
                          WHERE s.tenant_id = c.tenant_id AND s.contract_id = c.id
                            AND s.status_date <= ${to}::date)
       ORDER BY c.contract_date, c.reference, c.id`.execute(trx)
  ).rows.map((r): BasisFlag => ({
    contractId: r.id,
    reference: r.reference,
    contractBasis: r.gst_basis,
    periodBasis: bas.basis,
  }));

  const variations = (
    await sql<{
      id: string;
      contract_id: string;
      reference: string;
      party_id: string;
      variation_date: string;
      varied_net: string;
      change_net: string;
      change_tax: string;
      entry_id: string | null;
      reason: string;
      entry_date: string | null;
    }>`
      SELECT w.id::text, w.contract_id::text, c.reference, c.party_id::text,
             to_char(w.variation_date, 'YYYY-MM-DD') AS variation_date, w.varied_net::text,
             w.change_net::text, w.change_tax::text, w.entry_id::text, w.reason,
             to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date
        FROM app.single_supply_variation w
        JOIN app.single_supply_contract c ON c.tenant_id = w.tenant_id AND c.id = w.contract_id
        LEFT JOIN app.journal_entry e ON e.tenant_id = w.tenant_id AND e.id = w.entry_id
       WHERE w.company_id = ${companyId}::uuid
         AND coalesce(e.entry_date, w.variation_date) BETWEEN ${from}::date AND ${to}::date
       ORDER BY coalesce(e.entry_date, w.variation_date), w.created_at, w.id`.execute(trx)
  ).rows.map((r): VariationInPeriod => ({
    variationId: r.id,
    contractId: r.contract_id,
    reference: r.reference,
    partyId: r.party_id,
    variationDate: r.variation_date,
    previousNet: numeric(new Decimal(r.varied_net).minus(r.change_net).toString()),
    variedNet: numeric(r.varied_net),
    changeNet: numeric(r.change_net),
    changeTax: numeric(r.change_tax),
    entryId: r.entry_id,
    reason: r.reason,
    adjustmentNote: r.entry_id !== null && new Decimal(r.change_net).isNegative(),
    entryDate: r.entry_date,
    movedFrom: r.entry_date !== null && r.entry_date !== r.variation_date ? r.variation_date : null,
  }));

  const finalInvoices = (
    await sql<{
      contract_id: string;
      reference: string;
      party_id: string;
      invoice_id: string;
      invoice_date: string;
      final_net: string;
      price_change_net: string;
      price_change_tax: string;
      entry_id: string;
      entry_date: string;
    }>`
      SELECT z.contract_id::text, c.reference, c.party_id::text, z.invoice_id::text,
             to_char(z.invoice_date, 'YYYY-MM-DD') AS invoice_date, z.final_net::text,
             z.price_change_net::text, z.price_change_tax::text, z.entry_id::text,
             to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date
        FROM app.single_supply_finalisation z
        JOIN app.single_supply_contract c ON c.tenant_id = z.tenant_id AND c.id = z.contract_id
        JOIN app.journal_entry e ON e.tenant_id = z.tenant_id AND e.id = z.entry_id
       WHERE z.company_id = ${companyId}::uuid
         AND e.entry_date BETWEEN ${from}::date AND ${to}::date
       ORDER BY e.entry_date, z.created_at, z.contract_id`.execute(trx)
  ).rows.map((r): FinalInvoiceInPeriod => ({
    contractId: r.contract_id,
    reference: r.reference,
    partyId: r.party_id,
    invoiceId: r.invoice_id,
    invoiceDate: r.invoice_date,
    finalNet: numeric(r.final_net),
    priceChangeNet: numeric(r.price_change_net),
    priceChangeTax: numeric(r.price_change_tax),
    entryId: r.entry_id,
    entryDate: r.entry_date,
    movedFrom: r.entry_date !== r.invoice_date ? r.invoice_date : null,
  }));

  const cancellations = (
    await sql<{
      contract_id: string;
      reference: string;
      party_id: string;
      cancel_date: string;
      refund_decision: 'agreed' | 'undecided';
      decrease_net: string;
      decrease_tax: string;
      entry_id: string | null;
      entry_date: string | null;
    }>`
      SELECT x.contract_id::text, c.reference, c.party_id::text,
             to_char(x.cancel_date, 'YYYY-MM-DD') AS cancel_date, x.refund_decision,
             x.decrease_net::text, x.decrease_tax::text, x.entry_id::text,
             to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date
        FROM app.single_supply_cancellation x
        JOIN app.single_supply_contract c ON c.tenant_id = x.tenant_id AND c.id = x.contract_id
        LEFT JOIN app.journal_entry e ON e.tenant_id = x.tenant_id AND e.id = x.entry_id
       WHERE x.company_id = ${companyId}::uuid
         AND coalesce(e.entry_date, x.cancel_date) BETWEEN ${from}::date AND ${to}::date
       ORDER BY coalesce(e.entry_date, x.cancel_date), x.created_at, x.contract_id`.execute(trx)
  ).rows.map((r): CancellationInPeriod => ({
    contractId: r.contract_id,
    reference: r.reference,
    partyId: r.party_id,
    cancelDate: r.cancel_date,
    refundDecision: r.refund_decision,
    decreaseNet: numeric(r.decrease_net),
    decreaseTax: numeric(r.decrease_tax),
    entryId: r.entry_id,
    entryDate: r.entry_date,
    movedFrom: r.entry_date !== null && r.entry_date !== r.cancel_date ? r.cancel_date : null,
  }));

  const gstDrift: GstDrift[] = [];
  const candidates = await sql<{ id: string; rate: string }>`
    SELECT c.id::text, t.rate::text
      FROM app.single_supply_contract c
      JOIN app.tax_code t ON t.tenant_id = c.tenant_id AND t.id = c.tax_code_id
     WHERE c.company_id = ${companyId}::uuid AND c.gst_basis = 'accrual'
       AND NOT EXISTS (SELECT 1 FROM app.single_supply_contract_status s
                        WHERE s.tenant_id = c.tenant_id AND s.contract_id = c.id)
     ORDER BY c.contract_date, c.reference, c.id`.execute(trx);
  if (candidates.rows.length > 0) {
    const rounding = (
      await trx
        .selectFrom('app.company')
        .select('tax_rounding')
        .where('id', '=', companyId)
        .executeTakeFirstOrThrow()
    ).tax_rounding;
    for (const row of candidates.rows) {
      const k = await singleSupplyContract(trx, companyId, row.id);
      if (k.attributedTax === null) continue;
      const corrected = new Decimal(
        computeTax({
          pricing: 'exclusive',
          rounding,
          lines: [
            { amount: new Decimal(k.knownNet).toString(), rate: new Decimal(row.rate).toString() },
          ],
        }).tax,
      );
      const residue = corrected.minus(k.attributedTax);
      if (residue.isZero()) continue;
      gstDrift.push({
        contractId: k.contractId,
        reference: k.reference,
        knownNet: numeric(k.knownNet),
        attributedTax: numeric(k.attributedTax),
        correctedTax: numeric(corrected.toString()),
        residue: numeric(residue.toString()),
      });
    }
  }

  const decreases = (
    await sql<{
      source_type: DecreaseSource;
      source_id: string;
      contract_id: string;
      reference: string;
      party_id: string;
      document_date: string;
      entry_id: string;
      entry_date: string;
      net: string;
      tax: string;
    }>`
      WITH decreases AS (
        SELECT 'single_supply_cancellation'::text AS source_type, x.contract_id AS source_id,
               x.contract_id, x.cancel_date AS document_date, x.entry_id,
               x.decrease_net AS net, x.decrease_tax AS tax
          FROM app.single_supply_cancellation x
         WHERE x.company_id = ${companyId}::uuid AND x.entry_id IS NOT NULL
        UNION ALL
        SELECT 'single_supply_refund', r.contract_id, r.contract_id, r.refund_date, r.entry_id,
               r.net, r.tax
          FROM app.single_supply_refund r
         WHERE r.company_id = ${companyId}::uuid
        UNION ALL
        SELECT 'single_supply_final_invoice', z.contract_id, z.contract_id, z.invoice_date,
               z.entry_id, -z.price_change_net, -z.price_change_tax
          FROM app.single_supply_finalisation z
         WHERE z.company_id = ${companyId}::uuid AND z.price_change_net < 0
        UNION ALL
        SELECT 'single_supply_variation', w.id, w.contract_id, w.variation_date, w.entry_id,
               -w.change_net, -w.change_tax
          FROM app.single_supply_variation w
         WHERE w.company_id = ${companyId}::uuid AND w.entry_id IS NOT NULL AND w.change_net < 0)
      SELECT d.source_type, d.source_id::text, d.contract_id::text, c.reference,
             c.party_id::text, to_char(d.document_date, 'YYYY-MM-DD') AS document_date,
             d.entry_id::text, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date,
             d.net::text, d.tax::text
        FROM decreases d
        JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id
        JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
       WHERE e.entry_date BETWEEN ${from}::date AND ${to}::date
         AND d.tax > ${ADJUSTMENT_NOTE_REQUIRED_OVER}::numeric
         AND NOT EXISTS (SELECT 1 FROM app.adjustment_note n
                          WHERE n.company_id = ${companyId}::uuid
                            AND n.source_type = d.source_type AND n.source_id = d.source_id
                            AND n.issue_date <= ${heldOn}::date ${recordedBy})
       ORDER BY e.entry_date, d.document_date, c.reference, d.source_type, d.source_id`.execute(trx)
  ).rows;
  const missingAdjustmentNotes: MissingAdjustmentNote[] = [];
  for (const r of decreases) {
    // A final-invoice price change is an adjustment only where GST was attributed (GP-045c).
    if (
      r.source_type === 'single_supply_final_invoice' &&
      (await finalInvoiceOf(trx, companyId, r.contract_id)).priceChange?.adjustmentNote == null
    ) {
      continue;
    }
    missingAdjustmentNotes.push({
      sourceType: r.source_type,
      sourceId: r.source_id,
      contractId: r.contract_id,
      reference: r.reference,
      partyId: r.party_id,
      documentDate: r.document_date,
      entryId: r.entry_id,
      entryDate: r.entry_date,
      decreaseNet: numeric(r.net),
      decreaseTax: numeric(r.tax),
    });
  }

  const totalNet = missingAdjustmentNotes.reduce((t, m) => t.plus(m.decreaseNet), new Decimal(0));
  const totalTax = missingAdjustmentNotes.reduce((t, m) => t.plus(m.decreaseTax), new Decimal(0));
  const totalGross = totalNet.plus(totalTax);
  const missingAdjustmentNotesTotal: MissingAdjustmentNotesTotal = {
    decreaseNet: numeric(totalNet.toString()),
    decreaseTax: numeric(totalTax.toString()),
    decreaseGross: numeric(totalGross.toString()),
  };
  const n = missingAdjustmentNotes.length;
  const lodgementWarnings: BasLodgementWarning[] =
    n === 0
      ? []
      : [
          {
            code: 'ADJUSTMENT_NOTES_NOT_HELD',
            count: n,
            asAt: heldOn,
            lodgedOn: lodgement?.lodgedOn ?? null,
            ...missingAdjustmentNotesTotal,
            message:
              `${String(n)} decreasing adjustment${n === 1 ? '' : 's'} with GST over $${ADJUSTMENT_NOTE_REQUIRED_OVER} ` +
              `${n === 1 ? 'has' : 'have'} no adjustment note held ` +
              (lodgement
                ? `when this BAS was lodged on ${heldOn} (a note recorded after the lodgement does ` +
                  `not count, whatever its date)`
                : `on ${heldOn}`) +
              `, and the prepared figures include ` +
              `${n === 1 ? 'it' : 'them'}: GST ${dollars(totalTax)}, net ${dollars(totalNet)}, ` +
              `GST-inclusive ${dollars(totalGross)}. A decrease with GST over $75 cannot be claimed until ` +
              `the note is held: the supplier must hold the note when it lodges the BAS (GST Act ` +
              `s 29-20(3), GSTR 2013/2). Issue the notes before you lodge, or add these amounts back ` +
              `and claim them in the first BAS you lodge while you hold the note.`,
          },
        ];

  return {
    ...bas,
    asAt,
    lodgement,
    heldOn,
    prepayments,
    agedUnbilled,
    errorCorrections,
    basisFlags,
    variations,
    finalInvoices,
    cancellations,
    gstDrift,
    missingAdjustmentNotes,
    missingAdjustmentNotesTotal,
    lodgementWarnings,
  };
}
