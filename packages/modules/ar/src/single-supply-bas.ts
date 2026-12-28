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
 * - R6 applied to the labels (T-0427, ADR-0140 A1, RQ-0253, DL-1616, DL-1617): the decreases in
 *   `missingAdjustmentNotes` are left out of the period (`excludedLabels`: their entries' own label
 *   contribution), and `carriedIn` lists each decrease left out of an earlier lodged period whose
 *   note is held for this BAS and that no other lodged BAS after its own period took first (in
 *   lodgement order; for a BAS not yet lodged, any lodged BAS). `reportedRaw` = `raw` (the ledger)
 *   − excluded + carried in; `labels` and `moves` present it. `gstReconciliation` reconciles the
 *   GST collected control movement to the reported 1A and lists the moved decreases. No journal
 *   changes: the Approved goldens record each event on its date.
 *
 * Every query filters on the company and runs under RLS (tenant isolation).
 */
import type { Database } from '@ledgerforce/db';
import { Money } from '@ledgerforce/shared/money';
import {
  BAS_LABELS,
  basLabels,
  type BasLabel,
  basLodgementFor,
  BasPreparationError,
  presentBas,
  computeTax,
  type BasLodgement,
  prepareBas,
  type GstBasis,
  type PrepareBas,
  type PreparedBas,
} from '@ledgerforce/tax';
import { Decimal } from 'decimal.js';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import { companyToday } from './adjustment-notes.ts';
import {
  addDays,
  carryGapPeriods,
  laterGapPeriods,
  nominalPeriodOf,
  uncoveredPieceOf,
  uncoveredRanges,
  type BasFrequencySetting,
} from './bas-coverage.ts';
import {
  lodgedPeriodChanges,
  pendingIncludedChanges,
  recordedIncludedChanges,
  type IncludedChange,
  type LodgedPeriodChange,
  type LodgedPeriodChanges,
} from './bas-lodged-changes.ts';
import { lodgedBasSnapshot, type LodgedBasSnapshot } from './bas-snapshot-read.ts';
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

/** A decrease carried into this BAS from an earlier lodged period (ADR-0140 R6, T-0427). */
export interface CarriedDecrease extends MissingAdjustmentNote {
  /** The period whose BAS was lodged without the note. */
  readonly sourceFrom: string;
  readonly sourceTo: string;
  readonly sourceLodgedOn: string;
}

/** One decrease moved by R6, as listed in the reconciliation. */
export interface MovedDecrease extends MissingAdjustmentNote {
  /** `excluded`: left out of this BAS; `carried_in`: brought in from an earlier lodged period. */
  readonly direction: 'excluded' | 'carried_in';
  readonly sourceFrom: string | null;
  readonly sourceTo: string | null;
}

/**
 * GST control account (GST collected) movement of the period reconciled to the reported 1A
 * (T-0427 AC-4, RQ-0253 Finding 5). NUMERIC(19,4) text; signed as 1A (credit − debit).
 */
export interface GstReconciliation {
  readonly gstControl: string;
  /** GST of the decreases left out of this BAS (added back). */
  readonly excludedTax: string;
  /** GST of the decreases carried in (deducted). */
  readonly carriedInTax: string;
  /** gstControl + excludedTax − carriedInTax. */
  readonly controlAfterMoves: string;
  /** 1A as reported, before presentation (`reportedRaw`). */
  readonly reported1A: string;
  /**
   * Decreasing adjustments of GST collected reported at 1B (GST-ADJ debits on the GST collected
   * account: `credit_note_bas = ato_adjustment`, GP-058; bad debts), in the reported set: the
   * period's own − the excluded entries' + the carried-in entries' (T-0456, RQ-0262, DL-1750).
   * They are in the control movement but not in 1A. Zero on the cash basis (accruals-only lines).
   */
  readonly adjustment1B: string;
  /**
   * T-0465 (ADR-0140 A12): GST payable (Δ1A − Δ1B) of the changes of earlier lodged periods this
   * BAS includes. Their 1A moves are in `reported1A`, their GST-ADJ debits in `adjustment1B`, and
   * both are added to `controlAfterMoves`, as for a carried-in decrease.
   */
  readonly includedChangesTax: string;
  /**
   * T-0465: on a lodged BAS, the GST payable of every change to its period since its record
   * (today's figures less what was lodged, by change); nought otherwise.
   */
  readonly changesSinceLodgement: string;
  /** reported1A − adjustment1B − controlAfterMoves: differences R6 does not explain. */
  readonly unexplained: string;
  readonly moved: readonly MovedDecrease[];
}

/**
 * A decrease of an earlier period still waiting for its adjustment note (T-0460, RQ-0267 Finding 3,
 * DL-1791): its note is not held for this BAS, no lodged BAS claimed it, and its own period either
 * was recorded as lodged without it or has no lodgement record.
 */
export interface WaitingDecrease extends MissingAdjustmentNote {
  /** The period the decrease is in: its lodgement's period, or the uncovered days around it. */
  readonly periodFrom: string;
  readonly periodTo: string;
  /** The day that period's BAS was recorded as lodged, or null when no lodgement record covers it. */
  readonly lodgedOn: string | null;
  /**
   * Where it is claimed once the note is held: G1 and 1A (`net`), or 1B for an entry coded GST-ADJ
   * (`ato_adjustment`, GP-058), read from the entry's own tax lines.
   */
  readonly claimedAt: 'g1_1a' | '1b';
  /** The latest adjustment note recorded for it, which does not count for this BAS. */
  readonly noteNo: string | null;
  readonly noteIssuedOn: string | null;
  /** The customer's legal name: tells apart contracts with the same reference (review 1 m3). */
  readonly partyName: string;
  /**
   * The period of the lodgement record that claims it now, recorded after this BAS was lodged
   * (review 1 m1: a lodged BAS keeps the list it had at lodgement); null when none claims it.
   */
  readonly claimedNowIn: { readonly from: string; readonly to: string } | null;
  /**
   * T-0464 re-review 5 v1 (ADR-0140 A13 R30e, DL-1847), from `carryOf`: once the note is held,
   * LedgerForce carries it into the first BAS lodged by itself (`automatic`), or, because a lodged
   * record still claims it, it is claimed by hand after checking the claim count (`by_hand`).
   */
  readonly carry: CarryKind;
}

/**
 * On the cash basis: the held-note rule for refunds is a conservative reading (RQ-0262; the
 * internal number is not shown to users, T-0460 review 1 m4).
 */
export const WAITING_NOTICE_CASH =
  'On the cash basis, holding a refund or other decrease back until its adjustment note is held is ' +
  'the conservative reading of the law, not a confirmed rule. Confirm it with a registered tax ' +
  'agent before you rely on this list.';

/** A decrease the preparer confirms for a lodgement recorded without a snapshot (T-0457). */
export interface ConfirmationCandidate extends MissingAdjustmentNote {
  /** own_period: a decrease of the lodged period itself; carried_in: one the rule would carry in. */
  readonly kind: 'own_period' | 'carried_in';
  /**
   * The adjustment note was held when this BAS was lodged (ADR-0140 R8, A5): read in the same
   * statement as the decrease, so a snapshot never infers a claim from absence (DL-1667).
   * Always true for carried_in.
   */
  readonly heldAtLodgement: boolean;
  /**
   * T-0464 review 1 B2 (ADR-0140 A11): another lodged BAS's record claims this decrease, so this
   * BAS leaves it out (recorded as excluded); null otherwise.
   */
  readonly claimedIn: BasPeriod | null;
}

/**
 * Every lodged-BAS warning code. T-0464 re-review 4 u2 (DL-1840): a list, so a test checks that
 * the page has a heading for each.
 */
export const LODGED_BAS_WARNING_CODES = [
  'LODGED_ATTRIBUTION_DIFFERS',
  'LODGEMENT_RECORDED_LATE',
  'EARLIER_PERIOD_NOT_LODGED',
  'LODGEMENT_NEEDS_CONFIRMATION',
  'CARRIED_PAST_UNRECORDED_PERIOD',
  'CARRY_ASSUMED_BY_UNCONFIRMED',
  'LATER_PERIOD_NOT_RECORDED',
  'PERIOD_OVERLAPS_LODGEMENT',
  'STORED_CLAIM_AFTER_LODGEMENT_DAY',
  // T-0464 review 1 (ADR-0140 A11, DL-1783..DL-1785).
  'CLAIMED_IN_ANOTHER_BAS',
  'DECREASE_CLAIMED_TWICE',
  'STATEMENT_LABELS_DIFFER',
  'REVISIONS_OUT_OF_ORDER',
  // T-0464 re-review 3 (ADR-0140 A13, DL-1836).
  'DECREASE_CLAIM_COUNT',
  'LABEL_CORRECTION_UNCHECKED',
  // T-0465 (ADR-0140 A12, DL-1798).
  'LODGED_PERIOD_CHANGED',
  'STATEMENT_LABELS_INCOMPLETE',
] as const;
export type LodgedBasWarningCode = (typeof LODGED_BAS_WARNING_CODES)[number];

/** A BAS period (YYYY-MM-DD). */
export interface BasPeriod {
  readonly from: string;
  readonly to: string;
}

/** A warning about the lodgement records and snapshots (T-0457, RQ-0254, DL-1635). */
export interface LodgedBasWarning extends MissingAdjustmentNotesTotal {
  readonly code: LodgedBasWarningCode;
  readonly message: string;
  /** The other BAS period the warning names (or the lodgement to confirm), null when none. */
  readonly from: string | null;
  readonly to: string | null;
  readonly decreases: readonly MissingAdjustmentNote[];
  /**
   * The periods without a lodgement record the warning is about (CARRIED_PAST_UNRECORDED_PERIOD,
   * EARLIER_PERIOD_NOT_LODGED; ADR-0140 A5), by the BAS frequency in force; else empty.
   */
  readonly periods: readonly BasPeriod[];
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
  /**
   * Decreases of this period over $75 that its confirmed lodgement record says it claimed although
   * no adjustment note was held when it was lodged (re-review r2, ADR-0140 A6). The attribution
   * warning explains them; the page must not say every note was held.
   */
  readonly claimedBeforeNoteHeld: readonly MissingAdjustmentNote[];
  readonly lodgementWarnings: readonly BasLodgementWarning[];
  /**
   * R6 (T-0427): `raw` stays the code-driven query of the ledger; `reportedRaw` is raw − the
   * excluded decreases' labels + the carried-in decreases' labels, and `labels`/`moves` present it.
   */
  readonly reportedRaw: Record<BasLabel, string>;
  /** Label contribution of the excluded decreases (`missingAdjustmentNotes`) in this period. */
  readonly excludedLabels: Record<BasLabel, string>;
  /** Decreases carried into this BAS (first BAS lodged while the note is held). */
  readonly carriedIn: readonly CarriedDecrease[];
  readonly carriedInTotal: MissingAdjustmentNotesTotal;
  /** Label contribution of the carried-in decreases, as in their own periods. */
  readonly carriedInLabels: Record<BasLabel, string>;
  readonly gstReconciliation: GstReconciliation;
  /** What this lodged BAS reported, or null (not lodged, or recorded without one) (T-0457). */
  readonly snapshot: LodgedBasSnapshot | null;
  /** For a lodgement without a snapshot: the decreases the preparer confirms (T-0457). */
  readonly confirmationCandidates: readonly ConfirmationCandidate[];
  /** Late, backdated, missing and unconfirmed lodgement records; attribution differences. */
  readonly lodgedBasWarnings: readonly LodgedBasWarning[];
  /** Earlier decreases still waiting for their adjustment note (T-0460), by entry date. */
  readonly waitingForNotes: readonly WaitingDecrease[];
  readonly waitingForNotesTotal: MissingAdjustmentNotesTotal;
  /** `WAITING_NOTICE_CASH` on the cash basis when the list is not empty; else null. */
  readonly waitingNotice: string | null;
  /**
   * T-0465 (ADR-0140 A12): for a lodged BAS, what its effective record holds and the changes to
   * its period since; null when the period is not lodged.
   */
  readonly lodgedPeriod: LodgedPeriod | null;
  /**
   * T-0465: changes of earlier lodged periods this BAS includes (answered `included_later` naming
   * it, or stored in its record once lodged); their labels are in `reportedRaw`.
   */
  readonly includedChanges: readonly IncludedChange[];
}

/** T-0465 (ADR-0140 A12): a lodged period, what was lodged and what changed since. */
export interface LodgedPeriod {
  readonly lodgementId: string;
  /** `snapshot`: the record made at lodgement; `statement`: a statement; `none`: no labels kept. */
  readonly labelsFrom: 'snapshot' | 'statement' | 'none';
  readonly labelForm: 'raw' | 'presented' | null;
  /** What was lodged (the effective record's labels), never today's preparation. */
  readonly labels: Readonly<Record<string, string>> | null;
  /** `inputs`: by what the record included; `time`: an older record, may list too much. */
  readonly identifiedBy: 'inputs' | 'time';
  readonly changes: readonly LodgedPeriodChange[];
  /** GST payable of all the changes (Δ1A − Δ1B). */
  readonly gstChange: string;
  /** The effective record is a revision whose labels equal today's: offered, never applied. */
  readonly revisedMatchesToday: { readonly statementId: string } | null;
}

const AS_AT_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (d: string) =>
  AS_AT_RE.test(d) &&
  !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) &&
  new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);

/** Dollars and cents for a message: half-up to cents, never a JS number. */
const dollars = (v: Decimal): string =>
  v.isNegative() && !v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).isZero()
    ? `-${dollars(v.abs())}`
    : `$${Money.of(v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).abs().toString(), 'AUD')
        .toNumericString()
        .slice(0, -2)}`;

const numeric = (v: string) => Money.of(v, 'AUD').toNumericString();

/**
 * The decreases of the four sources (ADR-0140 R5) as CTE `decreases`: source type and id, contract,
 * document date, entry, the positive net and GST of the decrease, and `recorded_at`, when the
 * source row was recorded (with its posting; ADR-0140 A8 replays by it).
 */
export const decreasesCte = (companyId: string) => sql`
      WITH decreases AS (
        SELECT 'single_supply_cancellation'::text AS source_type, x.contract_id AS source_id,
               x.contract_id, x.cancel_date AS document_date, x.entry_id,
               x.decrease_net AS net, x.decrease_tax AS tax, x.created_at AS recorded_at
          FROM app.single_supply_cancellation x
         WHERE x.company_id = ${companyId}::uuid AND x.entry_id IS NOT NULL
        UNION ALL
        SELECT 'single_supply_refund', r.contract_id, r.contract_id, r.refund_date, r.entry_id,
               r.net, r.tax, r.created_at
          FROM app.single_supply_refund r
         WHERE r.company_id = ${companyId}::uuid
        UNION ALL
        SELECT 'single_supply_final_invoice', z.contract_id, z.contract_id, z.invoice_date,
               z.entry_id, -z.price_change_net, -z.price_change_tax, z.created_at
          FROM app.single_supply_finalisation z
         WHERE z.company_id = ${companyId}::uuid AND z.price_change_net < 0
        UNION ALL
        SELECT 'single_supply_variation', w.id, w.contract_id, w.variation_date, w.entry_id,
               -w.change_net, -w.change_tax, w.created_at
          FROM app.single_supply_variation w
         WHERE w.company_id = ${companyId}::uuid AND w.entry_id IS NOT NULL AND w.change_net < 0)`;

/**
 * CTEs `lodged` (each lodgement of the company with its snapshot id, or null) and `claims` (each
 * decrease a snapshot lists, with its lodgement and treatment) (T-0457, migration 0116).
 */
const lodgedCtes = (companyId: string, before: RawBuilder<unknown> | null = null) => sql`
      lodged AS (
        SELECT l.id, l.tenant_id, l.period_from, l.period_to,
               coalesce(s.lodged_on, l.lodged_on) AS lodged_on, l.created_at,
               s.id AS snapshot_id, s.created_at AS snapshot_at, s.origin AS snapshot_origin
          FROM app.bas_lodgement_effective l
          -- T-0464 (ADR-0140 A10): the latest version of the record (snapshot or statement), as
          -- known at the replay cutoff.
          LEFT JOIN LATERAL (
            SELECT r.id, r.created_at, r.origin, r.lodged_on FROM app.bas_lodgement_record r
             WHERE r.tenant_id = l.tenant_id AND r.lodgement_id = l.id
                   ${before ? sql`AND r.created_at < ${before}` : sql``}
             ORDER BY r.version DESC LIMIT 1) s ON TRUE
         WHERE l.company_id = ${companyId}::uuid
               ${before ? sql`AND l.created_at < ${before}` : sql``}),
      claims AS (
        SELECT lg.id AS lodgement_id, x.source_type, x.source_id, x.treatment
          FROM lodged lg
          JOIN app.bas_lodgement_record_decrease x
            ON x.tenant_id = lg.tenant_id AND x.snapshot_id = lg.snapshot_id)`;

/** A lodged BAS whose effective record claims a decrease (re-review 2 R3). */
export interface Claimer {
  readonly lodgementId: string;
  readonly from: string;
  readonly to: string;
  readonly lodgedOn: string;
}

/**
 * T-0464 re-review 2 R3 (ADR-0140 A13, DL-1808): the lodged BASs whose effective records claim each
 * decrease (`<source type>:<source id>`), first lodged first. Every text that tells the preparer to
 * add or claim a decrease asks this first: a decrease another record claims is never to be added.
 */
export async function claimersOf(
  trx: Trx,
  companyId: string,
  keys: readonly string[],
): Promise<Map<string, Claimer[]>> {
  const out = new Map<string, Claimer[]>();
  if (keys.length === 0) return out;
  const rows = (
    await sql<{ k: string; id: string; from: string; to: string; lodged_on: string }>`
      SELECT x.source_type || ':' || x.source_id::text AS k, o.id::text,
             to_char(o.period_from, 'YYYY-MM-DD') AS from, to_char(o.period_to, 'YYYY-MM-DD') AS to,
             to_char(o.lodged_on, 'YYYY-MM-DD') AS lodged_on
        FROM app.bas_lodgement_record_decrease_effective x
        JOIN app.bas_lodgement_record_effective os ON os.tenant_id = x.tenant_id AND os.id = x.snapshot_id
        JOIN app.bas_lodgement_effective o ON o.tenant_id = os.tenant_id AND o.id = os.lodgement_id
       WHERE o.company_id = ${companyId}::uuid AND x.treatment <> 'excluded'
         AND (x.source_type || ':' || x.source_id::text) IN (${sql.join(keys.map((k) => sql`${k}`))})
       ORDER BY o.lodged_on, o.period_from`.execute(trx)
  ).rows;
  for (const r of rows) {
    out.set(r.k, [
      ...(out.get(r.k) ?? []),
      { lodgementId: r.id, from: r.from, to: r.to, lodgedOn: r.lodged_on },
    ]);
  }
  return out;
}

/** A lodged BAS in a claim count (re-review 3 S1). */
export interface CountedBas extends Claimer {
  /** For a payback: the BAS whose claim it pays back. */
  readonly sourceLodgementId?: string;
}

/** How often the effective lodged BASs claimed a decrease, and paid it back (re-review 3 S1). */
export interface ClaimCount {
  readonly claimers: readonly CountedBas[];
  readonly paybacks: readonly CountedBas[];
  /** Claims less paybacks: exactly 1 is right. */
  readonly count: number;
}

/**
 * T-0464 re-review 3 S1 (ADR-0140 A13 R30, DL-1836): for every decrease that an effective lodged
 * BAS record claims or pays back (`<source type>:<source id>`), how often it was claimed less how
 * often it was paid back (a revision that leaves it out is already in the effective record). Each
 * list is ordered by lodgement day, the first lodged first, as every reader names them (A11 R19b).
 * The claimed-twice and claimed-less-than-once warnings read this one count; `except` leaves the
 * paybacks of one lodgement out (the record being corrected).
 */
export async function claimCountsOf(
  trx: Trx,
  companyId: string,
  except?: string,
): Promise<Map<string, ClaimCount>> {
  const rows = (
    await sql<{
      kind: 'claim' | 'payback';
      k: string;
      id: string;
      from: string;
      to: string;
      lodged_on: string;
      source: string | null;
    }>`
      SELECT 'claim' AS kind, x.source_type || ':' || x.source_id::text AS k, o.id::text,
             to_char(o.period_from, 'YYYY-MM-DD') AS from, to_char(o.period_to, 'YYYY-MM-DD') AS to,
             to_char(o.lodged_on, 'YYYY-MM-DD') AS lodged_on, NULL::text AS source
        FROM app.bas_lodgement_record_decrease_effective x
        JOIN app.bas_lodgement_record_effective os ON os.tenant_id = x.tenant_id AND os.id = x.snapshot_id
        JOIN app.bas_lodgement_effective o ON o.tenant_id = os.tenant_id AND o.id = os.lodgement_id
       WHERE o.company_id = ${companyId}::uuid AND x.treatment <> 'excluded'
      UNION ALL
      SELECT 'payback', substr(i.item_key, 10), o.id::text,
             to_char(o.period_from, 'YYYY-MM-DD'), to_char(o.period_to, 'YYYY-MM-DD'),
             to_char(o.lodged_on, 'YYYY-MM-DD'), i.source_lodgement_id::text
        FROM app.bas_lodgement_included_correction_effective i
        JOIN app.bas_lodgement_effective o ON o.tenant_id = i.tenant_id AND o.id = i.lodgement_id
       WHERE i.company_id = ${companyId}::uuid AND i.item_key LIKE 'decrease:%'
             ${except ? sql`AND i.lodgement_id <> ${except}::uuid` : sql``}
       ORDER BY 6, 4, 1`.execute(trx)
  ).rows;
  const acc = new Map<string, { claimers: CountedBas[]; paybacks: CountedBas[] }>();
  for (const r of rows) {
    const e = acc.get(r.k) ?? { claimers: [], paybacks: [] };
    const bas = { lodgementId: r.id, from: r.from, to: r.to, lodgedOn: r.lodged_on };
    if (r.kind === 'claim') e.claimers.push(bas);
    else e.paybacks.push({ ...bas, sourceLodgementId: r.source ?? '' });
    acc.set(r.k, e);
  }
  return new Map(
    [...acc].map(([key, e]) => [key, { ...e, count: e.claimers.length - e.paybacks.length }]),
  );
}

/**
 * T-0464 re-review 5 v1 (ADR-0140 A13 R30e, DL-1847): whether LedgerForce carries a decrease
 * whose note is held into the next BAS by itself, or it must be claimed by hand. The carry rules
 * carry a decrease only while no effective lodged record claims it; while one does (claimed and
 * paid back, say), nothing is carried and the claim count decides. The waiting list and the claim
 * count warnings both read this one function.
 */
export type CarryKind = 'automatic' | 'by_hand';
export const carryOf = (n: ClaimCount | undefined): CarryKind =>
  n !== undefined && n.claimers.length > 0 ? 'by_hand' : 'automatic';

/**
 * T-0464 re-review 5 v3 (A13 R30e, DL-1847): with no note held and a count of one, the claim that
 * stands is not allowed while the note is not held: if the note cannot be had, it is paid back.
 */
const lastClaimSentence = (tax: Decimal) =>
  `If you cannot get the note, pay back the last claim too: pay back ${dollars(tax)} (one claim) ` +
  'on the next BAS you lodge where the ATO allows (ask your registered tax or BAS agent whether ' +
  "a later BAS can carry it) and record it with that BAS's record as a paid-back claim, or revise " +
  'the BAS that claims it with the ATO and record the revision there.';

/** "once", "twice", "3 times" (re-review 4 u1, u5). */
const timesWord = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${String(n)} times`);

/**
 * Re-review 4 u5: each lodged BAS named once, first lodged first, with "twice" (or "3 times") when
 * it appears more than once (two paybacks in one record).
 */
function basNames(xs: readonly Claimer[]): string {
  const seen = new Map<string, { x: Claimer; n: number }>();
  for (const x of xs) {
    const e = seen.get(x.lodgementId);
    if (e) e.n += 1;
    else seen.set(x.lodgementId, { x, n: 1 });
  }
  return [...seen.values()]
    .map(
      ({ x, n }) =>
        `the BAS for ${span(x.from, x.to)} (lodged ${day(x.lodgedOn)})${n > 1 ? ` ${timesWord(n)}` : ''}`,
    )
    .join(' and ');
}

/**
 * T-0464 re-review 4 T2 (ADR-0140 A13 R30d, DL-1840): the decreases (`<source type>:<source id>`)
 * whose adjustment note is held on `day` (issued on or before it). The true total of a decrease
 * over $75 is its GST once when the note is held, and nothing before (ADR-0140 R6, GST Act
 * s 29-20(3)).
 */
export async function notesHeldOn(
  trx: Trx,
  companyId: string,
  keys: readonly string[],
  onDay: string,
): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = (
    await sql<{ k: string }>`
      SELECT DISTINCT n.source_type || ':' || n.source_id::text AS k
        FROM app.adjustment_note n
       WHERE n.company_id = ${companyId}::uuid AND n.issue_date <= ${onDay}::date
         AND (n.source_type || ':' || n.source_id::text) = ANY(${sql.val([...keys])}::text[])`.execute(
      trx,
    )
  ).rows;
  return new Set(rows.map((r) => r.k));
}

/**
 * T-0464 re-review 4 (ADR-0140 A13 R30d, DL-1840): the GST of a claim count in all, against the
 * true total: the lodged records give GST x count, the documents give GST once if the note is held
 * and nothing if not. Positive: under-paid (a debit error); negative: over-paid (a credit error).
 */
const countDifference = (tax: string, count: number, held: boolean) =>
  new Decimal(tax).times(count - (held ? 1 : 0));

/** The GST sentence of a claim count warning (re-review 4: the fact, in all). */
function countGstSentence(diff: Decimal): string {
  if (diff.isZero()) return 'In all, the GST is right while no adjustment note is held.';
  return diff.isNegative()
    ? `In all, GST is over-paid by ${dollars(diff.negated())} (a credit error).`
    : `In all, GST is under-paid by ${dollars(diff)} (a debit error).`;
}

/**
 * Re-review 2 R1: the GST a lodged BAS's label differences were corrected by on later BASs (the
 * `labels` corrections their effective records include), signed as GST those BASs reported.
 */
async function laterLabelCorrections(
  trx: Trx,
  companyId: string,
  lodgementId: string,
): Promise<Decimal> {
  const r = (
    await sql<{ total: string | null }>`
      SELECT sum(i.amount)::text AS total FROM app.bas_lodgement_included_correction_effective i
       WHERE i.company_id = ${companyId}::uuid AND i.source_lodgement_id = ${lodgementId}::uuid
         AND i.item_key = 'labels'`.execute(trx)
  ).rows[0];
  return new Decimal(r?.total ?? '0');
}

/**
 * The end of `day` in the company's report time zone: what LedgerForce knew "on" that day is what
 * was recorded before this (ADR-0140 A8, re-review 4 T1).
 */
const endOfDay = (day: string) => endOfDayOf(sql`${day}::date`);
/** endOfDay for a date expression (a column). */
const endOfDayOf = (day: RawBuilder<unknown>) =>
  sql`((${day} + 1)::timestamp AT TIME ZONE app.sod_report_timezone())`;

/**
 * An adjustment note for decrease `d` is held on `day` (ADR-0140 R8, DL-1561): issued (printed date)
 * on or before it and, for a lodged BAS, also recorded (`created_at` as a day in the company's
 * report time zone) on or before it. For a lodged BAS, `recordedAt` is when its lodgement was
 * recorded: a note recorded after that was not held when the BAS was lodged, even on the
 * lodgement day (ADR-0140 A5, DL-1664; T-0457 accounting review M7).
 */
const held = (
  companyId: string,
  day: RawBuilder<unknown>,
  recordedAt: RawBuilder<unknown> | null,
) => sql`
  EXISTS (SELECT 1 FROM app.adjustment_note n
           WHERE n.company_id = ${companyId}::uuid
             AND n.source_type = d.source_type AND n.source_id = d.source_id
             AND n.issue_date <= ${day}
             ${
               recordedAt
                 ? sql`AND (n.created_at AT TIME ZONE app.sod_report_timezone())::date <= ${day}
                       AND n.created_at <= ${recordedAt}`
                 : sql``
             })`;

/** When lodgement `id` was recorded (a held() bound). */
const recordedAtOf = (id: string) =>
  sql`(SELECT bl.created_at FROM app.bas_lodgement_effective bl WHERE bl.id = ${id}::uuid)`;

interface DecreaseRow {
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
  /** Carried-in rows only (T-0427): the lodged period the decrease was left out of. */
  source_from: string | null;
  source_to: string | null;
  source_lodged_on: string | null;
}

/** Columns of a decrease row over `decreases d`, contract `c` and entry `e`. */
const DECREASE_COLUMNS = sql`
  d.source_type, d.source_id::text AS source_id, d.contract_id::text AS contract_id, c.reference,
  c.party_id::text AS party_id, to_char(d.document_date, 'YYYY-MM-DD') AS document_date,
  d.entry_id::text AS entry_id, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date,
  d.net::text AS net, d.tax::text AS tax`;

/** The rows that are adjustments needing a note: a final-invoice price change only where GST was attributed (GP-045c). */
async function adjustable<R extends DecreaseRow>(
  trx: Trx,
  companyId: string,
  rows: readonly R[],
): Promise<R[]> {
  const kept: R[] = [];
  for (const r of rows) {
    if (
      r.source_type === 'single_supply_final_invoice' &&
      (await finalInvoiceOf(trx, companyId, r.contract_id)).priceChange?.adjustmentNote == null
    ) {
      continue;
    }
    kept.push(r);
  }
  return kept;
}

const noteOf = (r: DecreaseRow): MissingAdjustmentNote => ({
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

const totalsOf = (ms: readonly MissingAdjustmentNote[]): MissingAdjustmentNotesTotal => {
  const net = ms.reduce((t, m) => t.plus(m.decreaseNet), new Decimal(0));
  const tax = ms.reduce((t, m) => t.plus(m.decreaseTax), new Decimal(0));
  return {
    decreaseNet: numeric(net.toString()),
    decreaseTax: numeric(tax.toString()),
    decreaseGross: numeric(net.plus(tax).toString()),
  };
};

/** Sum of the label contributions of some entries, each group in its own period (DL-1617). */
async function entryLabels(
  trx: Trx,
  companyId: string,
  basis: GstBasis,
  groups: readonly { from: string; to: string; entryIds: readonly string[] }[],
): Promise<Record<BasLabel, string>> {
  const sum = new Map<BasLabel, Decimal>(BAS_LABELS.map((l) => [l, new Decimal(0)]));
  for (const g of groups) {
    if (g.entryIds.length === 0) continue;
    const got = await basLabels(trx, {
      companyId,
      basis,
      from: g.from,
      to: g.to,
      entryIds: g.entryIds,
    });
    for (const l of BAS_LABELS) sum.set(l, (sum.get(l) ?? new Decimal(0)).plus(got[l]));
  }
  return Object.fromEntries(
    BAS_LABELS.map((l) => [l, numeric((sum.get(l) ?? new Decimal(0)).toString())]),
  ) as Record<BasLabel, string>;
}

/**
 * GST-ADJ debits on the GST collected account reported at 1B (the tax query's accruals rule for an
 * `adjustment` code: a debit on a tax account goes to its purchase labels), summed over groups of
 * entries each in its own period; `entryIds: null` = every entry of the period. Zero on the cash
 * basis, where adjustment-coded tax lines are not reported (T-0456, RQ-0262, DL-1750).
 */
async function gstAdjustment1B(
  trx: Trx,
  companyId: string,
  basis: GstBasis,
  groups: readonly { from: string; to: string; entryIds: readonly string[] | null }[],
): Promise<Decimal> {
  let sum = new Decimal(0);
  if (basis !== 'accrual') return sum;
  for (const g of groups) {
    if (g.entryIds !== null && g.entryIds.length === 0) continue;
    const r = await sql<{ amount: string | null }>`
      SELECT sum(l.debit)::text AS amount
        FROM app.journal_line l
        JOIN app.journal_entry e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
        JOIN app.tax_code t ON t.tenant_id = l.tenant_id AND t.id = l.tax_code_id
       WHERE l.company_id = ${companyId}::uuid AND e.status <> 'draft'
         AND e.entry_date BETWEEN ${g.from}::date AND ${g.to}::date
         AND t.kind = 'adjustment' AND '1B' = ANY(t.purchase_labels) AND l.debit > 0
         AND l.account_id IN (SELECT account_id FROM app.account_system_role
                               WHERE company_id = ${companyId}::uuid AND role = 'GST_COLLECTED')
         ${g.entryIds === null ? sql`` : sql`AND e.id = ANY(${sql.val([...g.entryIds])}::uuid[])`}`.execute(
      trx,
    );
    sum = sum.plus(r.rows[0]?.amount ?? '0');
  }
  return sum;
}

/**
 * The treatment of the decreases over $75 for the BAS `from`..`to`: its own decreases (held or
 * not), those left out, and those carried in or withheld by an assumption (T-0427, T-0457). With
 * `knownOn`, the period is treated as not lodged and only what was recorded by the end of that day
 * counts (ADR-0140 A8): what LedgerForce would have prepared on that day.
 */
async function decreaseTreatment(
  trx: Trx,
  q: {
    companyId: string;
    from: string;
    to: string;
    lodgement: BasLodgement | null;
    snapshot: LodgedBasSnapshot | null;
    heldOn: string;
    knownOn: string | null;
  },
) {
  const { companyId, from, to, lodgement, snapshot, heldOn, knownOn } = q;
  // Every decrease over $75 of this period with, in the same statement, whether its note is held
  // (for a lodged BAS: when it was lodged, R8 and A5). One statement, so the listing, the
  // exclusion and a snapshot's treatment agree (T-0457 security M1, DL-1667).
  const pId = lodgement?.lodgementId ?? null;
  // A8: knowing only what was recorded by the end of `knownOn` (a replay of a lodgement day):
  // lodgements, snapshots and notes recorded and entries posted before then.
  const before = knownOn ? endOfDay(knownOn) : null;
  const recordedAt = pId ? recordedAtOf(pId) : before;
  const postedBefore = before ? sql`AND d.recorded_at < ${before}` : sql``;
  const ownAll = (
    await sql<DecreaseRow & { held: boolean }>`
      ${decreasesCte(companyId)}
      SELECT ${DECREASE_COLUMNS}, NULL::text AS source_from, NULL::text AS source_to,
             NULL::text AS source_lodged_on,
             ${held(companyId, sql`${heldOn}::date`, recordedAt)} AS held
        FROM decreases d
        JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id
        JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
             ${postedBefore}
       WHERE e.entry_date BETWEEN ${from}::date AND ${to}::date
         AND d.tax > ${ADJUSTMENT_NOTE_REQUIRED_OVER}::numeric
       ORDER BY e.entry_date, d.document_date, c.reference, d.source_type, d.source_id`.execute(trx)
  ).rows;
  const ownRows = await adjustable(trx, companyId, ownAll);
  // T-0464 review 1 B2 (ADR-0140 A11): a decrease of this period that another lodged BAS's record
  // claims (a statement says a later BAS claimed it) is believed: this BAS leaves it out and says
  // which BAS claimed it. Where this BAS's own record lists the decrease, that record stands (a
  // claim there too is a double claim, warned about separately).
  const claimedElsewhere = new Map<string, BasPeriod>();
  if (ownRows.length > 0) {
    const rows = (
      await sql<{ k: string; from: string; to: string }>`
        WITH ${lodgedCtes(companyId, before)}
        SELECT k.source_type || ':' || k.source_id::text AS k,
               to_char(lg.period_from, 'YYYY-MM-DD') AS from,
               to_char(lg.period_to, 'YYYY-MM-DD') AS to
          FROM claims k
          JOIN lodged lg ON lg.id = k.lodgement_id
         WHERE k.treatment <> 'excluded'
           AND NOT (lg.period_from = ${from}::date AND lg.period_to = ${to}::date)
           AND (k.source_type || ':' || k.source_id::text)
               IN (${sql.join(ownRows.map((r) => sql`${`${r.source_type}:${r.source_id}`}`))})
         ORDER BY lg.lodged_on, lg.period_from`.execute(trx)
    ).rows;
    for (const r of rows)
      if (!claimedElsewhere.has(r.k)) claimedElsewhere.set(r.k, { from: r.from, to: r.to });
  }
  // A snapshotted lodged BAS keeps the treatment it stored for its own decreases (A5, M7): left
  // out stays left out, claimed stays claimed. A decrease it does not list (posted into the period
  // after the record) follows R8.
  const stored = new Map(
    (snapshot?.decreases ?? [])
      .filter((x) => x.treatment !== 'carried_in')
      .map((x) => [`${x.sourceType}:${x.sourceId}`, x.treatment]),
  );
  const elsewhere = (r: DecreaseRow) =>
    stored.has(`${r.source_type}:${r.source_id}`)
      ? null
      : (claimedElsewhere.get(`${r.source_type}:${r.source_id}`) ?? null);
  const leftOutRow = (r: DecreaseRow & { held: boolean }) => {
    const t = stored.get(`${r.source_type}:${r.source_id}`);
    return t === undefined ? !r.held || elsewhere(r) !== null : t === 'excluded';
  };
  const claimedInOther = ownRows.flatMap((r) => {
    const p = elsewhere(r);
    return p ? [{ ...noteOf(r), claimedIn: p }] : [];
  });
  // Left out of this BAS: without a note held, or (re-review r1) left out by the preparer's
  // confirmation although the note was held. Only the first lacked a note; the second is a credit
  // error the attribution warning flags. Both stay out of the figures and are carried.
  const leftOut = ownRows.filter(leftOutRow).map(noteOf);
  const missingAdjustmentNotes = ownRows
    .filter((r) => leftOutRow(r) && !r.held && elsewhere(r) === null)
    .map(noteOf);
  const claimedBeforeNoteHeld = ownRows
    .filter((r) => !r.held && stored.get(`${r.source_type}:${r.source_id}`) === 'claimed_in_period')
    .map(noteOf);
  const missingAdjustmentNotesTotal = totalsOf(missingAdjustmentNotes);

  // T-0427 (ADR-0140 R6, RQ-0253, DL-1616): a decrease left out of the BAS of its own lodged period
  // goes to the first BAS lodged while its note is held. For this BAS: the own period is lodged
  // and ends before this one starts, the note was not held at the own lodgement, it is held for
  // this BAS (R8), and no other lodged BAS after the own period held it first in lodgement order
  // (for a BAS not lodged yet: any lodged BAS).
  // T-0457 (RQ-0254, DL-1634): decided from the lodged snapshots. A snapshotted lodged BAS carries
  // exactly what it stored. Otherwise a decrease is carried when its own period left it out (its
  // snapshot says excluded, or, without a listing there, the note was not held at that lodgement),
  // no snapshot claims it, and no lodgement without a snapshot took it first under R10. A decrease
  // withheld only for that last reason is returned with `assumed_*` (A5, M6): it warns here.
  // A6 (re-review r3): so is a decrease whose own lodgement, recorded without a snapshot, is
  // assumed to have claimed it (the note was held then), on the next BAS only: no lodgement is
  // recorded between the own period and this one.
  const carriedRows = snapshot
    ? (
        await sql<DecreaseRow & { assumed_from: string | null; assumed_to: string | null }>`
          ${decreasesCte(companyId)},
          ${lodgedCtes(companyId)}
          SELECT ${DECREASE_COLUMNS},
                 to_char(own.period_from, 'YYYY-MM-DD') AS source_from,
                 to_char(own.period_to, 'YYYY-MM-DD') AS source_to,
                 to_char(own.lodged_on, 'YYYY-MM-DD') AS source_lodged_on,
                 NULL::text AS assumed_from, NULL::text AS assumed_to
            FROM decreases d
            JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id
            JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
            JOIN lodged own ON e.entry_date BETWEEN own.period_from AND own.period_to
            JOIN claims k ON k.source_type = d.source_type AND k.source_id = d.source_id
           WHERE k.lodgement_id = ${pId}::uuid AND k.treatment = 'carried_in'
           ORDER BY e.entry_date, d.document_date, c.reference, d.source_type, d.source_id`.execute(
          trx,
        )
      ).rows
    : (
        await sql<
          DecreaseRow & {
            assumed_from: string | null;
            assumed_to: string | null;
            claimed_by?: string | null;
          }
        >`
          ${decreasesCte(companyId)},
          ${lodgedCtes(companyId, before)},
          eligible AS (
            SELECT d.*, own.period_from AS own_from, own.period_to AS own_to,
                   own.lodged_on AS own_lodged_on,
                   CASE WHEN own.snapshot_id IS NULL
                         AND ${held(companyId, sql`own.lodged_on`, sql`own.created_at`)}
                        THEN own.id ELSE
                   (SELECT l.id FROM lodged l
                     WHERE l.snapshot_id IS NULL
                       AND l.period_from > own.period_to
                       AND NOT (l.period_from = ${from}::date AND l.period_to = ${to}::date)
                       AND ${lodgement ? sql`(l.lodged_on, l.period_from) < (${heldOn}::date, ${from}::date)` : sql`TRUE`}
                       AND ${held(companyId, sql`l.lodged_on`, sql`l.created_at`)}
                     ORDER BY l.lodged_on, l.period_from LIMIT 1) END AS assumed_id
              FROM decreases d
              JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
                   ${postedBefore}
              JOIN lodged own ON e.entry_date BETWEEN own.period_from AND own.period_to
             WHERE own.period_to < ${from}::date
               AND d.tax > ${ADJUSTMENT_NOTE_REQUIRED_OVER}::numeric
               AND (EXISTS (SELECT 1 FROM claims k
                             WHERE k.lodgement_id = own.id AND k.treatment = 'excluded'
                               AND k.source_type = d.source_type AND k.source_id = d.source_id)
                    OR (NOT EXISTS (SELECT 1 FROM claims k
                                     WHERE k.lodgement_id = own.id
                                       AND k.source_type = d.source_type AND k.source_id = d.source_id)
                        AND NOT ${held(companyId, sql`own.lodged_on`, sql`own.created_at`)})
                    OR (own.snapshot_id IS NULL
                        AND NOT (own.period_from = ${from}::date AND own.period_to = ${to}::date)
                        AND ${held(companyId, sql`own.lodged_on`, sql`own.created_at`)}
                        AND NOT EXISTS (SELECT 1 FROM lodged b
                                         WHERE b.snapshot_id IS NOT NULL
                                           AND b.period_from > own.period_to
                                           AND b.period_from < ${from}::date)))
               AND ${held(companyId, sql`${heldOn}::date`, recordedAt)}
               -- Claimed by a BAS not later than this one: carried and claimed there.
               AND NOT EXISTS (SELECT 1 FROM claims k JOIN lodged lg ON lg.id = k.lodgement_id
                                WHERE k.treatment <> 'excluded'
                                  AND k.source_type = d.source_type AND k.source_id = d.source_id
                                  AND lg.period_from <= ${to}::date))
          SELECT ${DECREASE_COLUMNS},
                 -- Re-review 2 m5: a later BAS's record claims it, so it is not carried here, and
                 -- this BAS says which one (CLAIMED_IN_ANOTHER_BAS).
                 (SELECT to_char(lg.period_from, 'YYYY-MM-DD') || '|' || to_char(lg.period_to, 'YYYY-MM-DD')
                    FROM claims k JOIN lodged lg ON lg.id = k.lodgement_id
                   WHERE k.treatment <> 'excluded'
                     AND k.source_type = d.source_type AND k.source_id = d.source_id
                   ORDER BY lg.lodged_on, lg.period_from LIMIT 1) AS claimed_by,
                 to_char(d.own_from, 'YYYY-MM-DD') AS source_from,
                 to_char(d.own_to, 'YYYY-MM-DD') AS source_to,
                 to_char(d.own_lodged_on, 'YYYY-MM-DD') AS source_lodged_on,
                 to_char(a.period_from, 'YYYY-MM-DD') AS assumed_from,
                 to_char(a.period_to, 'YYYY-MM-DD') AS assumed_to
            FROM eligible d
            JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id
            JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
            LEFT JOIN lodged a ON a.id = d.assumed_id
           ORDER BY e.entry_date, d.document_date, c.reference, d.source_type, d.source_id`.execute(
          trx,
        )
      ).rows;
  const adjustableRows = snapshot ? carriedRows : await adjustable(trx, companyId, carriedRows);
  const claimedBy = (r: (typeof carriedRows)[number]): string | null =>
    'claimed_by' in r && typeof r.claimed_by === 'string' ? r.claimed_by : null;
  const carriedOrAssumed = adjustableRows.filter((r) => claimedBy(r) === null);
  // Re-review 2 m5: decreases this BAS would carry in, left out because another record claims them.
  const carriedClaimedInOther = adjustableRows.flatMap((r) => {
    const by = claimedBy(r);
    if (by === null) return [];
    const [f = '', t = ''] = by.split('|');
    return [{ ...noteOf(r), claimedIn: { from: f, to: t } }];
  });
  const carriedIn = carriedOrAssumed
    .filter((r) => r.assumed_from === null)
    .map((r): CarriedDecrease => ({
      ...noteOf(r),
      sourceFrom: r.source_from ?? '',
      sourceTo: r.source_to ?? '',
      sourceLodgedOn: r.source_lodged_on ?? '',
    }));
  const assumed = carriedOrAssumed
    .filter((r) => r.assumed_from !== null)
    .map((r) => ({
      ...noteOf(r),
      sourceFrom: r.source_from ?? '',
      sourceTo: r.source_to ?? '',
      assumedFrom: r.assumed_from ?? '',
      assumedTo: r.assumed_to ?? '',
    }));
  const carriedInTotal = totalsOf(carriedIn);
  return {
    ownRows: ownRows.map((r) => ({ ...r, claimedIn: elsewhere(r) })),
    claimedInOther,
    carriedClaimedInOther,
    leftOut,
    missingAdjustmentNotes,
    claimedBeforeNoteHeld,
    missingAdjustmentNotesTotal,
    carriedIn,
    assumed,
    carriedInTotal,
  };
}

/**
 * T-0460 (RQ-0267 Finding 3, DL-1791): the decreases over $75 dated before `from` that still wait
 * for their adjustment note in the BAS `from`..`to`. A decrease is listed when:
 * - its note is not held for this BAS (R8, as for the carry-in);
 * - no snapshot claims it;
 * - its own period was recorded as lodged without it (the snapshot left it out or, without a
 *   listing there, its note was not held at that lodgement), or has no lodgement record.
 * For a lodged BAS only what was recorded before its lodgement record counts, so preparing it again
 * gives the same list; a note recorded later is shown on the row but does not remove it.
 */
async function waitingForNotesOf(
  trx: Trx,
  q: { companyId: string; from: string; heldOn: string; lodgement: BasLodgement | null },
): Promise<WaitingDecrease[]> {
  const { companyId, from, heldOn, lodgement } = q;
  const recordedAt = lodgement ? recordedAtOf(lodgement.lodgementId) : null;
  // T-0464 re-review 4 T2 (ADR-0140 A13 R30d, DL-1840): a decrease paid back so often that its
  // claims less paybacks are below one is in effect not claimed: while its note is not held it
  // waits, whatever its records claimed (one count rule, claimCountsOf).
  const counts = await claimCountsOf(trx, companyId);
  const zeroed = [...counts]
    .filter(([, n]) => n.paybacks.length > 0 && n.count < 1)
    .map(([key]) => key);
  const rows = (
    await sql<
      DecreaseRow & {
        own_from: string | null;
        own_to: string | null;
        own_lodged_on: string | null;
        at_1b: boolean;
        note_no: string | null;
        note_issued_on: string | null;
        party_name: string;
        now_from: string | null;
        now_to: string | null;
      }
    >`
      ${decreasesCte(companyId)},
      ${lodgedCtes(companyId, recordedAt)}
      SELECT ${DECREASE_COLUMNS}, NULL::text AS source_from, NULL::text AS source_to,
             NULL::text AS source_lodged_on,
             to_char(own.period_from, 'YYYY-MM-DD') AS own_from,
             to_char(own.period_to, 'YYYY-MM-DD') AS own_to,
             to_char(own.lodged_on, 'YYYY-MM-DD') AS own_lodged_on,
             EXISTS (SELECT 1 FROM app.journal_line jl
                       JOIN app.tax_code t ON t.tenant_id = jl.tenant_id AND t.id = jl.tax_code_id
                      WHERE jl.company_id = ${companyId}::uuid AND jl.entry_id = d.entry_id
                        AND t.kind = 'adjustment') AS at_1b,
             nn.adjustment_note_no AS note_no,
             to_char(nn.issue_date, 'YYYY-MM-DD') AS note_issued_on,
             p.legal_name AS party_name,
             to_char(cn.period_from, 'YYYY-MM-DD') AS now_from,
             to_char(cn.period_to, 'YYYY-MM-DD') AS now_to
        FROM decreases d
        JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id
        JOIN app.party p ON p.tenant_id = c.tenant_id AND p.id = c.party_id
        JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
        LEFT JOIN lodged own ON e.entry_date BETWEEN own.period_from AND own.period_to
        -- Review 1 m1: a record that claims it now, whenever it was recorded (not limited to what
        -- this BAS knew at its lodgement). T-0464 merge check 1/3: the effective record of each
        -- lodgement (a statement included), not only the snapshot stored at lodgement.
        LEFT JOIN LATERAL (
          SELECT l.period_from, l.period_to FROM app.bas_lodgement_record_decrease_effective x
            JOIN app.bas_lodgement_record_effective s ON s.tenant_id = x.tenant_id AND s.id = x.snapshot_id
            JOIN app.bas_lodgement_effective l ON l.tenant_id = s.tenant_id AND l.id = s.lodgement_id
           WHERE x.company_id = ${companyId}::uuid AND x.treatment <> 'excluded'
             AND x.source_type = d.source_type AND x.source_id = d.source_id
           -- Re-review 3 m2: the first lodged, as the warnings name it (A11 R19b).
           ORDER BY l.lodged_on, l.period_from LIMIT 1) cn ON TRUE
        LEFT JOIN LATERAL (
          SELECT n.adjustment_note_no, n.issue_date FROM app.adjustment_note n
           WHERE n.company_id = ${companyId}::uuid
             AND n.source_type = d.source_type AND n.source_id = d.source_id
           ORDER BY n.created_at DESC, n.id DESC LIMIT 1) nn ON TRUE
       WHERE e.entry_date < ${from}::date
         AND d.tax > ${ADJUSTMENT_NOTE_REQUIRED_OVER}::numeric
         ${recordedAt ? sql`AND d.recorded_at < ${recordedAt}` : sql``}
         AND NOT ${held(companyId, sql`${heldOn}::date`, recordedAt)}
         AND ((d.source_type || ':' || d.source_id::text) = ANY(${sql.val(zeroed)}::text[])
         OR (NOT EXISTS (SELECT 1 FROM claims k
                          WHERE k.treatment <> 'excluded'
                            AND k.source_type = d.source_type AND k.source_id = d.source_id)
         -- T-0464 merge check 2: this BAS's own effective record (a statement made after its
         -- lodgement record included) claims it: it is claimed here, not waiting.
         ${
           lodgement
             ? sql`AND NOT EXISTS (
                 SELECT 1 FROM app.bas_lodgement_record_decrease_effective x
                   JOIN app.bas_lodgement_record_effective s
                     ON s.tenant_id = x.tenant_id AND s.id = x.snapshot_id
                  WHERE s.lodgement_id = ${lodgement.lodgementId}::uuid
                    AND x.treatment <> 'excluded'
                    AND x.source_type = d.source_type AND x.source_id = d.source_id)`
             : sql``
         }
         AND (own.id IS NULL
              OR EXISTS (SELECT 1 FROM claims k
                          WHERE k.lodgement_id = own.id AND k.treatment = 'excluded'
                            AND k.source_type = d.source_type AND k.source_id = d.source_id)
              OR (NOT EXISTS (SELECT 1 FROM claims k
                               WHERE k.lodgement_id = own.id
                                 AND k.source_type = d.source_type AND k.source_id = d.source_id)
                  AND NOT ${held(companyId, sql`own.lodged_on`, sql`own.created_at`)}))))
       ORDER BY e.entry_date, d.document_date, c.reference, d.source_type, d.source_id`.execute(trx)
  ).rows;
  const kept = await adjustable(trx, companyId, rows);
  if (kept.length === 0) return [];
  const settings = (
    await sql<{ from: string; frequency: BasFrequencySetting }>`
      SELECT to_char(effective_from, 'YYYY-MM-DD') AS from, bas_frequency AS frequency
        FROM app.tax_settings WHERE company_id = ${companyId}::uuid
       ORDER BY effective_from`.execute(trx)
  ).rows;
  const lodgements = (
    await sql<{ from: string; to: string }>`
      SELECT to_char(period_from, 'YYYY-MM-DD') AS from, to_char(period_to, 'YYYY-MM-DD') AS to
        FROM app.bas_lodgement_effective WHERE company_id = ${companyId}::uuid
             ${recordedAt ? sql`AND created_at < ${recordedAt}` : sql``}
       ORDER BY period_from`.execute(trx)
  ).rows;
  return kept.map((r): WaitingDecrease => {
    const piece =
      r.own_from !== null && r.own_to !== null
        ? { from: r.own_from, to: r.own_to }
        : (uncoveredPieceOf(settings, r.entry_date, from, lodgements) ?? {
            from: r.entry_date,
            to: r.entry_date,
          });
    return {
      ...noteOf(r),
      periodFrom: piece.from,
      periodTo: piece.to,
      lodgedOn: r.own_lodged_on,
      claimedAt: r.at_1b ? '1b' : 'g1_1a',
      noteNo: r.note_no,
      noteIssuedOn: r.note_issued_on,
      partyName: r.party_name,
      claimedNowIn: r.now_from && r.now_to ? { from: r.now_from, to: r.now_to } : null,
      carry: carryOf(counts.get(`${r.source_type}:${r.source_id}`)),
    };
  });
}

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
  const snapshot = lodgement
    ? await lodgedBasSnapshot(trx, { companyId, lodgementId: lodgement.lodgementId })
    : null;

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

  const {
    ownRows,
    claimedInOther,
    carriedClaimedInOther,
    leftOut,
    missingAdjustmentNotes,
    claimedBeforeNoteHeld,
    missingAdjustmentNotesTotal,
    carriedIn,
    assumed,
    carriedInTotal,
  } = await decreaseTreatment(trx, {
    companyId,
    from,
    to,
    lodgement,
    snapshot,
    heldOn,
    knownOn: null,
  });

  // T-0457 (DL-1636): a lodgement without a snapshot lists its own decreases over $75 and the
  // decreases carried in, for the preparer to confirm (and for recordLodgedBas to store).
  const confirmationCandidates: ConfirmationCandidate[] =
    lodgement && !snapshot
      ? [
          ...ownRows.map((r): ConfirmationCandidate => ({
            ...noteOf(r),
            kind: 'own_period',
            heldAtLodgement: r.held,
            claimedIn: r.claimedIn,
          })),
          ...carriedIn.map(
            ({
              sourceFrom: _f,
              sourceTo: _t,
              sourceLodgedOn: _l,
              ...m
            }): ConfirmationCandidate => ({
              ...m,
              kind: 'carried_in',
              heldAtLodgement: true,
              claimedIn: null,
            }),
          ),
        ]
      : [];
  const lodgedBasWarnings = [
    ...(await lodgedBasWarningsOf(trx, {
      companyId,
      from,
      to,
      lodgement,
      snapshot,
      confirmationCandidates,
      carriedIn,
      assumed,
      asAt,
    })),
  ];
  // T-0464 review 1 B2: decreases of this period left out because another BAS claimed them.
  // Re-review 2 m5: and decreases of earlier periods it would carry in, for the same reason; not
  // those a STORED_CLAIM_AFTER_LODGEMENT_DAY warning here already questions (that claim may be
  // wrong, and the warning says what to do).
  const questioned = new Set(
    lodgedBasWarnings
      .filter((w) => w.code === 'STORED_CLAIM_AFTER_LODGEMENT_DAY')
      .flatMap((w) => w.decreases.map((m) => `${m.sourceType}:${m.sourceId}`)),
  );
  const byClaimer = new Map<
    string,
    { p: BasPeriod; carried: boolean; ms: MissingAdjustmentNote[] }
  >();
  const lists: [boolean, readonly (MissingAdjustmentNote & { claimedIn: BasPeriod })[]][] = [
    [false, claimedInOther],
    [true, carriedClaimedInOther.filter((m) => !questioned.has(`${m.sourceType}:${m.sourceId}`))],
  ];
  for (const [carried, list] of lists) {
    for (const { claimedIn, ...m } of list) {
      const k = `${String(carried)}|${claimedIn.from}|${claimedIn.to}`;
      const g = byClaimer.get(k) ?? { p: claimedIn, carried, ms: [] };
      g.ms.push(m);
      byClaimer.set(k, g);
    }
  }
  for (const { p, carried, ms } of byClaimer.values()) {
    const one = ms.length === 1;
    lodgedBasWarnings.push({
      code: 'CLAIMED_IN_ANOTHER_BAS',
      message:
        `${String(ms.length)} decrease${one ? '' : 's'} with GST over $75.00 of ` +
        `${carried ? `an earlier period, which this BAS would carry in,` : 'this period'} ` +
        `(${ms.map((m) => `${m.reference} (${m.entryDate}, GST ${dollars(new Decimal(m.decreaseTax))})`).join(', ')}) ` +
        `${one ? 'is' : 'are'} left out of this BAS: the record of the BAS for ${period(p.from, p.to)} ` +
        `says it claimed ${one ? 'it' : 'them'}. Do not claim ${one ? 'it' : 'them'} again here. If ` +
        `that BAS did not claim ${one ? 'it' : 'them'}, correct its record first.`,
      from: p.from,
      to: p.to,
      decreases: ms,
      periods: [],
      ...totalsOf(ms),
    });
  }

  // A lodged BAS whose snapshot says it claimed a decrease of its own period (a confirmed
  // pre-T-0457 lodgement) reports it: only the rest is left out (DL-1634).
  const claimedHere = new Set(
    (snapshot?.decreases ?? [])
      .filter((x) => x.treatment === 'claimed_in_period')
      .map((x) => `${x.sourceType}:${x.sourceId}`),
  );
  const excluded = leftOut.filter((m) => !claimedHere.has(`${m.sourceType}:${m.sourceId}`));
  const excludedTotal = totalsOf(excluded);

  // The moved amounts are each entry's own label contribution, on this period's basis (DL-1617).
  const excludedLabels = await entryLabels(trx, companyId, bas.basis, [
    { from, to, entryIds: excluded.map((m) => m.entryId) },
  ]);
  const byPeriod = new Map<string, { from: string; to: string; entryIds: string[] }>();
  for (const m of carriedIn) {
    const k = `${m.sourceFrom}..${m.sourceTo}`;
    const g = byPeriod.get(k) ?? { from: m.sourceFrom, to: m.sourceTo, entryIds: [] };
    g.entryIds.push(m.entryId);
    byPeriod.set(k, g);
  }
  const carriedInLabels = await entryLabels(trx, companyId, bas.basis, [...byPeriod.values()]);
  // T-0465 (ADR-0140 A12, plan 4a): changes of earlier lodged periods answered as included in
  // this BAS (or stored in its record) are added here, once, by `includedLabelMoves`.
  const includedChanges = lodgement
    ? await recordedIncludedChanges(trx, { companyId, lodgementId: lodgement.lodgementId })
    : await pendingIncludedChanges(trx, { companyId, from, to });
  const includedLabels = Object.fromEntries(
    BAS_LABELS.map((l) => [
      l,
      includedChanges.reduce((t, c) => t.plus(c.labels[l]), new Decimal(0)),
    ]),
  ) as Record<BasLabel, Decimal>;
  const reportedRaw = Object.fromEntries(
    BAS_LABELS.map((l) => [
      l,
      numeric(
        new Decimal(bas.raw[l])
          .minus(excludedLabels[l])
          .plus(carriedInLabels[l])
          .plus(includedLabels[l])
          .toString(),
      ),
    ]),
  ) as Record<BasLabel, string>;
  const { labels, moves } = presentBas(reportedRaw);
  // T-0464 review 1 M5 (ADR-0140 A11), re-review 2 R1 and m3 (A13, DL-1807): the GST entered as
  // lodged (1A less 1B; a label not entered is nil) is checked against LedgerForce's figures for
  // the record's claims plus the corrections of earlier BASs the record includes. A difference of
  // a dollar or more warns (the BAS may be in whole dollars) until it is corrected on a later BAS
  // and recorded there, or the BAS is revised; the record keeps what was entered.
  // Re-review 3 S3 (A13 R23b): an empty label is not known, never nil. With 1A or 1B not entered
  // the GST cannot be compared: say which is missing and state no payment.
  const enteredLabels = lodgement && snapshot?.labelForm === 'presented' ? snapshot.labels : null;
  const missing = enteredLabels
    ? (['1A', '1B'] as const).filter((l) => enteredLabels[l] === undefined)
    : [];
  if (lodgement && enteredLabels && missing.length === 1) {
    const [gone = '1A'] = missing;
    const given = gone === '1A' ? '1B' : '1A';
    lodgedBasWarnings.push({
      code: 'STATEMENT_LABELS_INCOMPLETE',
      message:
        `Only ${given} is entered for this BAS as lodged: ${gone} is not entered, so LedgerForce ` +
        `cannot compare the GST (1A less 1B) with its figures. Enter ${gone} as lodged, or 0 if ` +
        'it was nil, by correcting this record.',
      from: null,
      to: null,
      decreases: [],
      periods: [],
      ...totalsOf([]),
    });
  }
  if (lodgement && snapshot) {
    // Re-review 3 S1e (A13 R30c): a label correction of a BAS with no entered 1A and 1B cannot be
    // checked by the 1A less 1B check of that BAS.
    for (const x of snapshot.corrections) {
      if (x.kind !== 'labels') continue;
      const source = await lodgedBasSnapshot(trx, { companyId, lodgementId: x.sourceLodgementId });
      const sl = source?.labelForm === 'presented' ? source.labels : null;
      const gone = (['1A', '1B'] as const).filter((l) => sl?.[l] === undefined);
      const sp = (
        await sql<{ from: string; to: string }>`
          SELECT to_char(period_from, 'YYYY-MM-DD') AS from, to_char(period_to, 'YYYY-MM-DD') AS to
            FROM app.bas_lodgement_effective
           WHERE company_id = ${companyId}::uuid AND id = ${x.sourceLodgementId}::uuid`.execute(trx)
      ).rows[0];
      if (gone.length === 0 || !sp) continue;
      lodgedBasWarnings.push({
        code: 'LABEL_CORRECTION_UNCHECKED',
        message:
          `This record corrects the GST of the BAS for ${span(sp.from, sp.to)} ` +
          `by ${dollars(new Decimal(x.amount))}, but ` +
          (gone.length === 2 ? 'no 1A and no 1B are' : `no ${gone[0] ?? ''} is`) +
          ' entered for that BAS, so LedgerForce cannot check the correction. Enter that ' +
          "BAS's labels as lodged (0 for a nil label) in its record, or correct this record if " +
          'this BAS as lodged did not include the correction.',
        from: sp.from,
        to: sp.to,
        decreases: [],
        periods: [{ from: sp.from, to: sp.to }],
        ...totalsOf([]),
      });
    }
  }
  if (lodgement && snapshot && enteredLabels && missing.length === 0) {
    const stored = enteredLabels;
    const entered = new Decimal(stored['1A'] ?? '0').minus(stored['1B'] ?? '0');
    const included = snapshot.corrections.reduce(
      (t, c) => ('amount' in c ? t.plus(c.amount) : t),
      new Decimal(0),
    );
    const expected = new Decimal(labels['1A']).minus(labels['1B']).plus(included);
    const corrected = await laterLabelCorrections(trx, companyId, lodgement.lodgementId);
    const diff = entered.minus(expected).plus(corrected);
    if (diff.abs().greaterThanOrEqualTo(1)) {
      lodgedBasWarnings.push({
        code: 'STATEMENT_LABELS_DIFFER',
        message: labelsDifferMessage({
          entered,
          expected,
          included: !included.isZero(),
          corrected,
          diff,
        }),
        from: null,
        to: null,
        decreases: [],
        periods: [],
        ...totalsOf([]),
      });
    }
  }

  const gstControl = new Decimal(
    (
      await sql<{ movement: string | null }>`
        SELECT sum(l.credit - l.debit)::text AS movement
          FROM app.journal_line l
          JOIN app.journal_entry e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
         WHERE l.company_id = ${companyId}::uuid AND e.status <> 'draft'
           AND e.entry_date BETWEEN ${from}::date AND ${to}::date
           AND l.account_id IN (SELECT account_id FROM app.account_system_role
                                 WHERE company_id = ${companyId}::uuid AND role = 'GST_COLLECTED')`.execute(
        trx,
      )
    ).rows[0]?.movement ?? '0',
  );
  // T-0465: the included changes' GST-ADJ debits (1B, accruals) by their own periods.
  const includedByPeriod = new Map<string, { from: string; to: string; entryIds: string[] }>();
  for (const c of includedChanges) {
    if (!c.key.startsWith('entry:')) continue;
    const k = `${c.sourceFrom}..${c.sourceTo}`;
    const g = includedByPeriod.get(k) ?? { from: c.sourceFrom, to: c.sourceTo, entryIds: [] };
    g.entryIds.push(c.key.slice('entry:'.length));
    includedByPeriod.set(k, g);
  }
  const includedAdjustment1B = await gstAdjustment1B(trx, companyId, bas.basis, [
    ...includedByPeriod.values(),
  ]);
  const controlAfterMoves = gstControl
    .plus(excludedTotal.decreaseTax)
    .minus(carriedInTotal.decreaseTax)
    .plus(includedLabels['1A'])
    .minus(includedAdjustment1B);
  // T-0456 (DL-1750): GST-ADJ decreases of GST collected are at 1B, not in 1A, but in the control.
  const adjustment1B = (
    await gstAdjustment1B(trx, companyId, bas.basis, [{ from, to, entryIds: null }])
  )
    .minus(
      await gstAdjustment1B(trx, companyId, bas.basis, [
        { from, to, entryIds: excluded.map((m) => m.entryId) },
      ]),
    )
    .plus(await gstAdjustment1B(trx, companyId, bas.basis, [...byPeriod.values()]))
    .plus(includedAdjustment1B);
  // T-0465 (ADR-0140 A12): the lodged period's own changes, and those of earlier lodged periods.
  const own = lodgement
    ? await lodgedPeriodChanges(trx, { companyId, lodgementId: lodgement.lodgementId })
    : null;
  const gstChange = (own?.changes ?? []).reduce((t, c) => t.plus(c.gst), new Decimal(0));
  const lodgedPeriod =
    lodgement && own
      ? lodgedPeriodOf(lodgement.lodgementId, snapshot, own, labels, gstChange)
      : null;
  for (const w of await lodgedPeriodWarnings(trx, { companyId, from, own }))
    lodgedBasWarnings.push(w);
  const gstReconciliation: GstReconciliation = {
    gstControl: numeric(gstControl.toString()),
    excludedTax: excludedTotal.decreaseTax,
    carriedInTax: carriedInTotal.decreaseTax,
    controlAfterMoves: numeric(controlAfterMoves.toString()),
    reported1A: reportedRaw['1A'],
    adjustment1B: numeric(adjustment1B.toString()),
    includedChangesTax: numeric(
      includedChanges.reduce((t, c) => t.plus(c.gst), new Decimal(0)).toString(),
    ),
    changesSinceLodgement: numeric(gstChange.toString()),
    unexplained: numeric(
      new Decimal(reportedRaw['1A']).minus(adjustment1B).minus(controlAfterMoves).toString(),
    ),
    moved: [
      ...excluded.map((m): MovedDecrease => ({
        ...m,
        direction: 'excluded',
        sourceFrom: null,
        sourceTo: null,
      })),
      ...carriedIn.map(({ sourceLodgedOn: _lodged, ...m }): MovedDecrease => ({
        ...m,
        direction: 'carried_in',
      })),
    ],
  };
  const totalTax = new Decimal(missingAdjustmentNotesTotal.decreaseTax);
  const totalNet = new Decimal(missingAdjustmentNotesTotal.decreaseNet);
  const totalGross = new Decimal(missingAdjustmentNotesTotal.decreaseGross);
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
              `, and the prepared figures leave ${n === 1 ? 'it' : 'them'} out (ADR-0140 R6): ` +
              `GST ${dollars(totalTax)}, net ${dollars(totalNet)}, ` +
              `GST-inclusive ${dollars(totalGross)}. A decrease with GST over $75 cannot be claimed until ` +
              `the note is held: the supplier must hold the note when it lodges the BAS (GST Act ` +
              `s 29-20(3), GSTR 2013/2). Issue the notes before you lodge, or ` +
              `claim them in the first BAS you lodge while you hold the note: once this BAS is ` +
              `recorded as lodged, LedgerForce carries them into that BAS's preparation, so do not ` +
              // T-0488 re-review 1 (check 1, DL-1742): the claim is made by LedgerForce.
              `add them by hand.`,
          },
        ];

  // T-0460 (DL-1791): earlier decreases still waiting for their note, so that none is forgotten.
  const waitingForNotes = await waitingForNotesOf(trx, { companyId, from, heldOn, lodgement });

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
    claimedBeforeNoteHeld,
    lodgementWarnings,
    labels,
    moves,
    reportedRaw,
    excludedLabels,
    carriedIn,
    carriedInTotal,
    carriedInLabels,
    gstReconciliation,
    snapshot,
    confirmationCandidates,
    lodgedBasWarnings,
    waitingForNotes,
    waitingForNotesTotal: totalsOf(waitingForNotes),
    waitingNotice: bas.basis === 'cash' && waitingForNotes.length > 0 ? WAITING_NOTICE_CASH : null,
    lodgedPeriod,
    includedChanges,
  };
}

/** T-0465 (ADR-0140 A12): what the lodged period's record holds, and its changes. */
function lodgedPeriodOf(
  lodgementId: string,
  snapshot: LodgedBasSnapshot | null,
  own: LodgedPeriodChanges,
  today: Readonly<Record<string, string>>,
  gstChange: Decimal,
): LodgedPeriod {
  const statement = snapshot !== null && snapshot.version > 0;
  const kept = snapshot?.labels ?? null;
  // Point 4: a revision equal to today's figures is offered for answering, never applied.
  const matches =
    snapshot?.origin === 'revision' &&
    snapshot.labelForm === 'presented' &&
    kept !== null &&
    Object.keys(kept).length > 0 &&
    Object.entries(kept).every(([l, v]) => new Decimal(v).equals(today[l] ?? '0'));
  return {
    lodgementId,
    labelsFrom: kept === null ? 'none' : statement ? 'statement' : 'snapshot',
    labelForm: snapshot?.labelForm ?? null,
    labels: kept,
    identifiedBy: own.identifiedBy,
    changes: own.changes,
    gstChange: numeric(gstChange.toString()),
    revisedMatchesToday: matches && snapshot ? { statementId: snapshot.snapshotId } : null,
  };
}

/**
 * T-0465 (ADR-0140 A12, RQ-0268, DL-1798): LODGED_PERIOD_CHANGED. On a lodged BAS whose period
 * changed since its record, and on each BAS not yet lodged after it, once per lodged period, while
 * a change is not dealt with exactly once (the count rule of DL-1836: included by one lodged
 * record, or answered). It states the facts (the changes, GST over- or under-paid, as visibly in
 * either direction; a BAS that left an included change out; a change included more than once)
 * and the next step. Whether a later BAS can carry it is the ATO's rule (RQ-0257): ask the agent.
 */
async function lodgedPeriodWarnings(
  trx: Trx,
  q: { companyId: string; from: string; own: LodgedPeriodChanges | null },
): Promise<LodgedBasWarning[]> {
  const periods: LodgedPeriodChanges[] = [];
  if (q.own) periods.push(q.own);
  else {
    // Only lodged periods that may have changed are looked at (T-0488 AC-5: many lodgements stay
    // fast): a record without stored inputs (found by time), or an entry with a tax code, or on
    // the cash basis an allocation, dated in the period that the record did not include. A
    // superset of `basInputs` less the stored inputs; `lodgedPeriodChanges` decides.
    const earlier = (
      await sql<{ id: string }>`
        SELECT l.id::text FROM app.bas_lodgement_effective l
          LEFT JOIN app.bas_lodgement_input_set s
            ON s.tenant_id = l.tenant_id AND s.lodgement_id = l.id
         WHERE l.company_id = ${q.companyId}::uuid AND l.period_to < ${q.from}::date
           AND (s.lodgement_id IS NULL
                OR EXISTS (
                  SELECT 1 FROM app.journal_line jl
                    JOIN app.journal_entry e ON e.tenant_id = jl.tenant_id AND e.id = jl.entry_id
                   WHERE jl.company_id = l.company_id AND jl.tax_code_id IS NOT NULL
                     AND e.status <> 'draft'
                     AND e.entry_date BETWEEN l.period_from AND l.period_to
                     AND (s.basis = 'accrual'
                          OR NOT EXISTS (SELECT 1 FROM app.subledger_entry se
                                          WHERE se.company_id = l.company_id AND se.entry_id = e.id))
                     AND NOT EXISTS (SELECT 1 FROM app.bas_lodgement_input n
                                      WHERE n.tenant_id = l.tenant_id AND n.lodgement_id = l.id
                                        AND n.kind = 'entry' AND n.input_id = e.id
                                        AND n.source_lodgement_id IS NULL))
                OR (s.basis = 'cash' AND EXISTS (
                  SELECT 1 FROM app.allocation a
                   WHERE a.company_id = l.company_id
                     AND a.allocation_date BETWEEN l.period_from AND l.period_to
                     AND NOT EXISTS (SELECT 1 FROM app.bas_lodgement_input n
                                      WHERE n.tenant_id = l.tenant_id AND n.lodgement_id = l.id
                                        AND n.kind = 'allocation' AND n.input_id = a.id
                                        AND n.source_lodgement_id IS NULL))))
         ORDER BY l.period_from`.execute(trx)
    ).rows;
    for (const e of earlier) {
      const v = await lodgedPeriodChanges(trx, { companyId: q.companyId, lodgementId: e.id });
      if (v) periods.push(v);
    }
  }
  const out: LodgedBasWarning[] = [];
  for (const v of periods) {
    const open = v.changes.filter((c) => c.needsAnswer);
    if (open.length === 0) continue;
    const mine = q.own !== null;
    const that = mine ? 'this BAS' : `the BAS for ${span(v.from, v.to)}`;
    const gst = open.reduce((t, c) => t.plus(c.gst), new Decimal(0));
    const n = open.length;
    const named = open
      .slice(0, LISTED_MAX)
      .map(
        (c) =>
          `${c.entryNo ?? (c.kind === 'allocation' ? 'an allocation' : 'an entry')} dated ${day(c.date)} ` +
          `(GST ${c.gst.startsWith('-') ? '-' : ''}${dollars(new Decimal(c.gst).abs())})`,
      )
      .join(', ');
    const direction = gst.isZero()
      ? 'The GST payable is unchanged in all.'
      : gst.isNegative()
        ? `GST is over-paid by ${dollars(gst.negated())} on ${that} as lodged (a credit error).`
        : `GST is under-paid by ${dollars(gst)} on ${that} as lodged (a debit error).`;
    const leftOut = open
      .filter((c) => c.answer?.leftOut === true && c.answer.laterFrom && c.answer.laterTo)
      .map(
        (c) =>
          ` The BAS for ${span(c.answer?.laterFrom ?? '', c.answer?.laterTo ?? '')} was recorded as ` +
          'lodged and left it out, although it was answered as included there.',
      );
    const twice = open
      .filter((c) => c.count >= 2)
      .map(
        (c) =>
          ` ${c.entryNo ?? c.key} is dealt with ${c.count === 2 ? 'twice' : `${String(c.count)} times`} ` +
          '(included by more than one lodged record, or included and revised): it is corrected once only; ' +
          "take it out of the other records (correct those BASs' records) or revise the BAS that included it twice.",
      );
    const time =
      v.identifiedBy === 'time'
        ? ' That lodgement was recorded before LedgerForce stored what it included, so the changes ' +
          'are found by the time they were recorded: the list may list too much (never too little); ' +
          'check each against the BAS as lodged.'
        : '';
    out.push({
      code: 'LODGED_PERIOD_CHANGED',
      message:
        `${n === 1 ? '1 change' : `${String(n)} changes`} to the period of ${that} since it was ` +
        `recorded as lodged ${n === 1 ? 'is' : 'are'} not dealt with: ${named}` +
        (n > LISTED_MAX ? ` and ${String(n - LISTED_MAX)} more` : '') +
        `. ${direction}${leftOut.join('')}${twice.join('')}${time} Next step: ask your registered ` +
        (mine
          ? 'tax or BAS agent whether a later BAS can carry it or this one must be revised, then ' +
            'answer each change on this page: included in a named later BAS not yet lodged, or ' +
            'this BAS revised (record the revision first).'
          : 'tax or BAS agent whether this BAS can carry it or the earlier one must be revised, ' +
            `then answer each change on the page of ${that}.`),
      from: mine ? null : v.from,
      to: mine ? null : v.to,
      decreases: [],
      periods: [],
      ...totalsOf([]),
    });
  }
  return out;
}

/** Re-review 2 R1, m3, R4: the GST difference of the labels entered as lodged, and both remedies. */
function labelsDifferMessage(q: {
  entered: Decimal;
  expected: Decimal;
  included: boolean;
  corrected: Decimal;
  diff: Decimal;
}): string {
  const over = q.diff.isPositive();
  const amount = dollars(q.diff.abs());
  return (
    `The GST entered as lodged (1A less 1B: ${dollars(q.entered)}) differs from LedgerForce's ` +
    `figures for the decreases this record claims (${dollars(q.expected)}` +
    (q.included ? ', with the corrections of earlier BASs this record includes' : '') +
    ')' +
    (q.corrected.isZero() ? '' : `, after ${dollars(q.corrected)} corrected on later BASs`) +
    `: this BAS ${over ? 'over-paid' : 'under-paid'} GST by ${amount}. G and W labels are not ` +
    'compared. If the BAS as lodged was wrong: ' +
    (over
      ? `report ${amount} less GST on a later BAS (a credit error, within the 4-year period of review)`
      : `report ${amount} more GST on a later BAS where the ATO allows (a debit error: ask your ` +
        'registered tax or BAS agent whether a later BAS can carry it or this BAS must be revised)') +
    ' and record that correction with that BAS (the label correction of this BAS), or revise this ' +
    "BAS with the ATO and record the revision with the right labels. If LedgerForce's figures are " +
    'wrong: check the decreases ticked as claimed and the labels entered against the BAS as ' +
    'lodged, and correct this record.'
  );
}

const ATO_CORRECTION =
  "Under the ATO's correcting GST errors rules, a decrease not claimed in the BAS it belonged to is " +
  'a credit error (GST overpaid): it can be corrected in a later BAS within the 4-year period of ' +
  'review, and LedgerForce carries an unclaimed decrease into the next BAS you lodge. A decrease ' +
  'claimed in a BAS it did not belong to is a debit error (GST underpaid): it can be corrected in a ' +
  'later BAS only within the ATO time and value limits, and never for an error that came from ' +
  'recklessness or intentional disregard of the law; otherwise revise the earlier BAS. An error ' +
  'is corrected once only.';

/** The short debit-error limits, after text that already says a double claim is a debit error. */
const DEBIT_LIMITS =
  '(ATO correcting GST errors: a debit error can be corrected in a later BAS only within the ATO ' +
  'time and value limits, and never after recklessness or intentional disregard of the law; ' +
  'otherwise revise the earlier BAS.)';

const CREDIT_CORRECTED =
  'no further action except records: keep the adjustment note and both BASs’ working papers ' +
  '(ATO correcting GST errors: a credit error can be corrected in a later BAS within the 4-year ' +
  'period of review, once only).';

const period = (f: string, t: string) => `${f}..${t}`;

const MONTH_WORDS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
/** 2026-10-21 → "21 Oct 2026" (T-0488 U4: messages people read use written dates). */
const day = (d: string) =>
  `${String(Number.parseInt(d.slice(8, 10), 10))} ${MONTH_WORDS[Number.parseInt(d.slice(5, 7), 10) - 1] ?? ''} ${d.slice(0, 4)}`;
const FULL_MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
/** A whole calendar month as "August 2026" (T-0488 re-review 1 W2, shorter); else "1 Jul ... to ...". */
const span = (f: string, t: string) => {
  const last = new Date(
    Date.UTC(Number.parseInt(f.slice(0, 4), 10), Number.parseInt(f.slice(5, 7), 10), 0),
  ).getUTCDate();
  return f.endsWith('-01') && t.slice(0, 7) === f.slice(0, 7) && t.slice(8, 10) === String(last)
    ? `${FULL_MONTHS[Number.parseInt(f.slice(5, 7), 10) - 1] ?? ''} ${f.slice(0, 4)}`
    : `${day(f)} to ${day(t)}`;
};

/** At most `max` references named in a message; the warning's `decreases` lists them all. */
const LISTED_MAX = 10;

interface AttributionRow extends DecreaseRow {
  own_id: string;
  own_from: string;
  own_to: string;
  own_snap: string | null;
  legal_id: string | null;
  legal_from: string | null;
  legal_to: string | null;
  legal_lodged_on: string | null;
  legal_snap: string | null;
  /** How the legal lodgement's effective record was made (review 1 minor 6). */
  legal_origin: string | null;
  /** The legal lodgement was recorded before the claiming snapshot, or its claims were confirmed. */
  recorded_in_order: boolean;
  actual_id: string | null;
  actual_from: string | null;
  actual_to: string | null;
  actual_lodged_on: string | null;
}

/** A decrease withheld only because a lodgement without a snapshot is assumed to have claimed it. */
export interface AssumedDecrease extends MissingAdjustmentNote {
  readonly sourceFrom: string;
  readonly sourceTo: string;
  readonly assumedFrom: string;
  readonly assumedTo: string;
}

/**
 * The lodged-BAS warnings of a period (T-0457, RQ-0254 Findings 3–5, DL-1635; review fixes
 * ADR-0140 A5, DL-1663..DL-1664). Warnings, never refusals: late or backdated records, attribution
 * that differs from the snapshots' claims, earlier periods with decreases but no lodgement record,
 * decreases carried past a period with no lodgement record, decreases withheld because an
 * unconfirmed lodgement is assumed to have claimed them, and lodgements to confirm. Used by the
 * preparation and by recordLodgedBas after it stores a snapshot (no second preparation, L3).
 */
/**
 * ADR-0140 A8 (re-review 4 T1, DL-1678): claims stored by lodgements recorded after their lodgement
 * day that LedgerForce could not have made on that day, and the reverse (a decrease it would have
 * claimed then but stored as left out). Only snapshots stored at lodgement are replayed: a
 * preparer's confirmation states what was lodged.
 */
/** T-0464 review 1 minor 6: how a version of a lodgement record was made, in messages. */
const RECORD_WORDS: Readonly<Record<string, string>> = {
  recorded: 'recorded',
  preparer_confirmed: 'confirmed by the preparer',
  entered: 'entered as lodged',
  revision: 'recorded as revised',
  correction: 'corrected',
};

async function staleClaimWarnings(
  trx: Trx,
  q: {
    companyId: string;
    from: string;
    to: string;
    lodgementId: string | null;
    carriedIn: readonly CarriedDecrease[];
  },
): Promise<
  {
    code: 'STORED_CLAIM_AFTER_LODGEMENT_DAY';
    other: { from: string; to: string };
    decreases: MissingAdjustmentNote[];
    message: string;
  }[]
> {
  const { companyId, from, to, lodgementId } = q;
  const candidates = (
    await sql<{
      id: string;
      from: string;
      to: string;
      lodged_on: string;
      recorded_on: string;
      recorded_at: Date;
      may_differ: boolean;
    }>`
      ${decreasesCte(companyId)}
      SELECT l.id::text, to_char(l.period_from, 'YYYY-MM-DD') AS from,
             to_char(l.period_to, 'YYYY-MM-DD') AS to, to_char(l.lodged_on, 'YYYY-MM-DD') AS lodged_on,
             to_char((l.created_at AT TIME ZONE app.sod_report_timezone())::date, 'YYYY-MM-DD') AS recorded_on,
             l.created_at AS recorded_at,
             -- T-0488 AC-5 (DL-1707): the replay is skipped when neither side can list a decrease.
             -- The stored snapshot claims one, or a decrease over the limit, posted before the
             -- end of the lodgement day, has a note held then (issued and recorded by that day)
             -- and is dated in this period or in a period lodged and recorded by then: a
             -- superset of what the replay can claim (its own held rows and its carries).
             (EXISTS (SELECT 1 FROM app.bas_lodgement_record_decrease_effective x
                       WHERE x.tenant_id = s.tenant_id AND x.snapshot_id = s.id
                         AND x.treatment <> 'excluded')
              OR EXISTS (
                SELECT 1 FROM decreases d
                  JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
                 WHERE d.tax > ${ADJUSTMENT_NOTE_REQUIRED_OVER}::numeric
                   AND d.recorded_at < ${endOfDayOf(sql`l.lodged_on`)}
                   AND e.entry_date <= l.period_to
                   AND EXISTS (SELECT 1 FROM app.adjustment_note n
                                WHERE n.company_id = ${companyId}::uuid
                                  AND n.source_type = d.source_type AND n.source_id = d.source_id
                                  AND n.issue_date <= l.lodged_on
                                  AND n.created_at < ${endOfDayOf(sql`l.lodged_on`)})
                   AND (e.entry_date >= l.period_from
                        OR EXISTS (SELECT 1 FROM app.bas_lodgement_effective own
                                    WHERE own.company_id = l.company_id
                                      AND e.entry_date BETWEEN own.period_from AND own.period_to
                                      AND own.period_to < l.period_from
                                      AND own.created_at < ${endOfDayOf(sql`l.lodged_on`)})))) AS may_differ
        FROM app.bas_lodgement_effective l
        JOIN app.bas_lodgement_record_effective s ON s.tenant_id = l.tenant_id AND s.lodgement_id = l.id
       WHERE l.company_id = ${companyId}::uuid
         -- T-0464 review 1 M3 (ADR-0140 A11): a record stored at lodgement, whatever statements
         -- followed; only a statement row the preparer answered settles a decrease (below).
         AND EXISTS (SELECT 1 FROM app.bas_lodgement_record r0
                      WHERE r0.tenant_id = l.tenant_id AND r0.lodgement_id = l.id
                        AND r0.origin = 'at_lodgement')
         AND (l.created_at AT TIME ZONE app.sod_report_timezone())::date > l.lodged_on
         AND (l.period_to < ${from}::date
              OR l.period_from > ${to}::date
              OR (l.period_from = ${from}::date AND l.period_to = ${to}::date))
       ORDER BY l.period_from`.execute(trx)
  ).rows;
  const carriedHere = new Set(q.carriedIn.map((m) => `${m.sourceType}:${m.sourceId}`));
  const out: Awaited<ReturnType<typeof staleClaimWarnings>> = [];
  for (const l of candidates) {
    const self = l.id === lodgementId;
    // Only BASs not yet lodged get the warnings about other BASs; a lodged BAS shows its own.
    // T-0464 (ADR-0140 A10, re-review 5 check 2): every later BAS not yet lodged shows it until a
    // lodgement statement settles it (the A8 limit to the next BAS is withdrawn).
    if (!self && lodgementId !== null) continue;
    // ADR-0140 A9 (re-review 5 U1, DL-1704): a later BAS stored as claiming a decrease of an
    // earlier period. A BAS between the two is not where the decrease belongs either way (R10:
    // the first BAS lodged while the note was held), so it is told, and told not to claim it.
    const between = l.from > to;
    if (!l.may_differ) continue;
    const snap = await lodgedBasSnapshot(trx, { companyId, lodgementId: l.id });
    const storedClaims = new Map(
      (snap?.decreases ?? [])
        .filter((x) => x.treatment !== 'excluded')
        .map((x) => [`${x.sourceType}:${x.sourceId}`, x]),
    );
    const known = await decreaseTreatment(trx, {
      companyId,
      from: l.from,
      to: l.to,
      lodgement: null,
      snapshot: null,
      heldOn: l.lodged_on,
      knownOn: l.lodged_on,
    });
    const knownClaims = new Map<string, MissingAdjustmentNote>();
    for (const r of known.ownRows)
      if (r.held) knownClaims.set(`${r.source_type}:${r.source_id}`, noteOf(r));
    for (const m of known.carriedIn) {
      const { sourceFrom: _f, sourceTo: _t, sourceLodgedOn: _l, ...rest } = m;
      knownClaims.set(`${m.sourceType}:${m.sourceId}`, rest);
    }
    // M3: the preparer answered for the decrease in a statement of this BAS (checked), and the
    // effective record still says what that answer said (claimed or not).
    const answered = new Set(
      (
        await sql<{ k: string; claimed: boolean }>`
          SELECT DISTINCT x.source_type || ':' || x.source_id::text AS k,
                 x.treatment <> 'excluded' AS claimed
            FROM app.bas_lodgement_record_decrease x
           WHERE x.company_id = ${companyId}::uuid AND x.lodgement_id = ${l.id}::uuid
             AND x.checked`.execute(trx)
      ).rows
        .filter((r) => r.claimed === storedClaims.has(r.k))
        .map((r) => r.k),
    );
    const storedOnly = [...storedClaims.entries()]
      .filter(([k]) => !knownClaims.has(k) && !answered.has(k))
      .map(([, x]) => x);
    const knownOnly = [...knownClaims.entries()]
      .filter(([k]) => !storedClaims.has(k) && !answered.has(k))
      .map(([k, m]) => ({ k, m }));
    const notesOf = async (keys: readonly string[]) => {
      if (keys.length === 0) return [];
      // The stored rows carry the decrease's identity; read the rest from the source.
      const rows = (
        await sql<DecreaseRow>`
          ${decreasesCte(companyId)}
          SELECT ${DECREASE_COLUMNS}, NULL::text AS source_from, NULL::text AS source_to,
                 NULL::text AS source_lodged_on
            FROM decreases d
            JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id
            JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
           WHERE (d.source_type || ':' || d.source_id::text) IN (${sql.join(keys.map((k) => sql`${k}`))})
           ORDER BY e.entry_date, d.document_date, c.reference, d.source_type, d.source_id`.execute(
          trx,
        )
      ).rows;
      return rows.map(noteOf);
    };
    const show = () => self || !between;
    // Re-review 2 R3 (ADR-0140 A13, DL-1808): before any text says to add a decrease, ask whether
    // another effective record claims it. If one does, it was claimed (at least) there: nothing is
    // to be added, and a claim here too is DECREASE_CLAIMED_TWICE.
    const storedKeys = storedOnly.map((x) => `${x.sourceType}:${x.sourceId}`);
    const elsewhereClaimers = await claimersOf(trx, companyId, storedKeys);
    const claimedLate = (
      await notesOf(
        storedKeys
          .filter((k) => (elsewhereClaimers.get(k) ?? []).every((c) => c.lodgementId === l.id))
          .filter(() => between || show()),
      )
    ).filter((m) => !between || m.entryDate < from);
    const leftLate = knownOnly.filter(() => show()).map(({ m }) => m);
    if (claimedLate.length === 0 && leftLate.length === 0) continue;

    // What was recorded after the lodgement day and before this record: other lodgements (or
    // their confirmations) and the postings of the decreases named.
    const later = (
      await sql<{ p_from: string; p_to: string; on: string; what: string }>`
        SELECT to_char(o.period_from, 'YYYY-MM-DD') AS p_from, to_char(o.period_to, 'YYYY-MM-DD') AS p_to,
               to_char((t.at AT TIME ZONE app.sod_report_timezone())::date, 'YYYY-MM-DD') AS on, t.what
          FROM app.bas_lodgement_effective o
          CROSS JOIN LATERAL (
            SELECT o.created_at AS at, 'recorded' AS what
            UNION ALL
            SELECT os.created_at, os.origin FROM app.bas_lodgement_record os
             WHERE os.tenant_id = o.tenant_id AND os.lodgement_id = o.id
               AND os.origin <> 'at_lodgement') t
         WHERE o.company_id = ${companyId}::uuid AND o.id <> ${l.id}::uuid
           AND (t.at AT TIME ZONE app.sod_report_timezone())::date > ${l.lodged_on}::date
           AND t.at < ${l.recorded_at}
         ORDER BY t.at`.execute(trx)
    ).rows;
    const posted = new Map(
      (
        await sql<{ k: string; on: string }>`
          ${decreasesCte(companyId)}
          SELECT d.source_type || ':' || d.source_id::text AS k,
                 to_char((d.recorded_at AT TIME ZONE app.sod_report_timezone())::date, 'YYYY-MM-DD') AS on
            FROM decreases d
           WHERE (d.source_type || ':' || d.source_id::text)
                 IN (${sql.join([...claimedLate, ...leftLate].map((m) => sql`${`${m.sourceType}:${m.sourceId}`}`))})
             AND (d.recorded_at AT TIME ZONE app.sod_report_timezone())::date > ${l.lodged_on}::date`.execute(
          trx,
        )
      ).rows.map((r) => [r.k, r.on]),
    );
    const causes = (ms: readonly MissingAdjustmentNote[]) => {
      const parts = [
        ...later.map(
          (o) =>
            `the BAS for ${span(o.p_from, o.p_to)} was ${RECORD_WORDS[o.what] ?? 'recorded'} only on ${day(o.on)}`,
        ),
        ...ms.flatMap((m) => {
          const on = posted.get(`${m.sourceType}:${m.sourceId}`);
          return on ? [`${m.reference} was recorded only on ${day(on)}`] : [];
        }),
      ];
      return parts.length > 0 ? parts.join('; ') : `a record was made after ${day(l.lodged_on)}`;
    };
    const gst = (ms: readonly MissingAdjustmentNote[]) =>
      `GST of ${dollars(ms.reduce((t, m) => t.plus(m.decreaseTax), new Decimal(0)))}` +
      (ms.length > 1 ? ` in total (${String(ms.length)} decreases)` : '');
    // T-0488 re-review 2 (X1 to X8, DL-1747): the decrease is identified by its contract
    // reference and date, then called "this decrease"; the amount to add is given; the action
    // follows the first sentence, then the single record that matters as the reason.
    // Re-review 3 Y1 (DL-1755, supersedes DL-1747's GST naming): a reference is not unique and two
    // decreases can share reference, date and GST, so when the company has more than one decrease
    // with that reference on that day, each is named by its adjustment note number (unique per
    // company, printed on the note); by its GST only if it has no note.
    const sameDay = new Map<string, number>();
    const noteNo = new Map<string, string>();
    {
      const named = [...claimedLate, ...leftLate];
      if (named.length > 0) {
        const refs = [...new Set(named.map((m) => m.reference))];
        const rows = (
          await sql<{ k: string; n: string }>`
            ${decreasesCte(companyId)}
            SELECT c.reference || '|' || to_char(e.entry_date, 'YYYY-MM-DD') AS k,
                   count(*)::text AS n
              FROM decreases d
              JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id
              JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
             WHERE c.reference IN (${sql.join(refs.map((r) => sql`${r}`))})
             GROUP BY 1`.execute(trx)
        ).rows;
        for (const r of rows) sameDay.set(r.k, Number.parseInt(r.n, 10));
        const notes = (
          await sql<{ k: string; no: string }>`
            SELECT n.source_type || ':' || n.source_id::text AS k, n.adjustment_note_no AS no
              FROM app.adjustment_note n
             WHERE n.company_id = ${companyId}::uuid
               AND n.source_id::text IN (${sql.join(named.map((m) => sql`${m.sourceId}`))})`.execute(
            trx,
          )
        ).rows;
        for (const r of notes) noteNo.set(r.k, r.no);
      }
    }
    const tax = (m: MissingAdjustmentNote) => dollars(new Decimal(m.decreaseTax));
    const twin = (m: MissingAdjustmentNote) =>
      (sameDay.get(`${m.reference}|${m.entryDate}`) ?? 1) > 1;
    const nameOf = (m: MissingAdjustmentNote) => {
      const base = `${m.reference} decrease of ${day(m.entryDate)}`;
      if (!twin(m)) return base;
      const no = noteNo.get(`${m.sourceType}:${m.sourceId}`);
      return no ? `${base} (adjustment note ${no})` : `${base} with GST of ${tax(m)}`;
    };
    const itIsFor = (ms: readonly MissingAdjustmentNote[]) =>
      ms.length === 1
        ? `It is for the ${ms[0] ? nameOf(ms[0]) : 'decrease'}.`
        : `It is for ${String(ms.length)} decreases: ` +
          ms
            .slice(0, LISTED_MAX)
            .map((m) => {
              // Re-review 3: a name that already carries the GST does not repeat it.
              const name = nameOf(m);
              return name.endsWith(tax(m)) ? name : `${name}, ${tax(m)}`;
            })
            .join('; ') +
          (ms.length > LISTED_MAX ? ` and ${String(ms.length - LISTED_MAX)} more` : '') +
          '.';
    const thatName = self ? 'this BAS' : `the BAS for ${span(l.from, l.to)}`;
    // X5: the record that matters: the BAS of the decrease's own period, or the decrease itself,
    // recorded (or confirmed) after the lodgement day.
    const ownCause = (ms: readonly MissingAdjustmentNote[]) => {
      const parts = new Set<string>();
      for (const m of ms) {
        const o = later.find((r) => r.p_from <= m.entryDate && m.entryDate <= r.p_to);
        const on = posted.get(`${m.sourceType}:${m.sourceId}`);
        if (o)
          parts.add(
            `the BAS for ${span(o.p_from, o.p_to)} was not ${RECORD_WORDS[o.what] ?? 'recorded'} until ${day(o.on)}`,
          );
        else if (on) parts.add(`the ${nameOf(m)} was not recorded until ${day(on)}`);
      }
      return parts.size > 0 ? [...parts].join(', and ') : causes(ms);
    };
    if (claimedLate.length > 0) {
      const one = claimedLate.length === 1;
      const where = self
        ? 'your next BAS'
        : between
          ? `a BAS for a later period than ${span(l.from, l.to)}`
          : 'this BAS';
      const neither = `neither ${self ? 'this' : 'that'} BAS nor any other has claimed`;
      // Review V1, W4 (ADR-0140 A9): every instruction to claim carries the condition that no
      // other BAS has claimed it, and says to claim it once only. LedgerForce cannot see a claim
      // added by hand to a later BAS (until T-0464), so the warning can repeat after one.
      const action = one
        ? `If ${neither} this decrease, add ${claimedLate[0] ? tax(claimedLate[0]) : ''} to 1B ` +
          `on ${where} and keep a note. Claim it once only.`
        : `For each decrease that ${neither}, add its GST to 1B on ${where} and keep a note. ` +
          `Claim each once only.`;
      out.push({
        code: 'STORED_CLAIM_AFTER_LODGEMENT_DAY',
        other: { from: l.from, to: l.to },
        decreases: claimedLate,
        message:
          `${gst(claimedLate)} may never have been claimed (GST overpaid, a credit error). ` +
          `${itIsFor(claimedLate)} ` +
          (between
            ? `${claimedLate.length === 1 ? 'It is' : 'They are'} not claimed in this BAS either way. `
            : '') +
          `Check ${thatName} as lodged. ${action} ` +
          `Why: ${thatName} was lodged on ${day(l.lodged_on)} and recorded on ` +
          `${day(l.recorded_on)}. It is stored as claiming ${one ? 'this decrease' : 'these decreases'}, ` +
          `but LedgerForce would not have claimed ${one ? 'it' : 'them'} on the lodgement day, ` +
          `because ${ownCause(claimedLate)}.`,
      });
    }
    if (leftLate.length > 0) {
      const one = leftLate.length === 1;
      const here = !self && leftLate.some((m) => carriedHere.has(`${m.sourceType}:${m.sourceId}`));
      // Re-review 1 W1, re-review 2 X3 (DL-1742, DL-1747): the BAS stored as claiming each
      // decrease is named, and the BAS to correct is named: the one lodged later (R10: the decrease
      // belongs to the first BAS lodged while the note was held), on a same-day tie the BAS for the
      // later period.
      // Re-review 2 R3: the same claimers function as every other text.
      const claimers = [
        ...(
          await claimersOf(
            trx,
            companyId,
            leftLate.map((m) => `${m.sourceType}:${m.sourceId}`),
          )
        ).entries(),
      ]
        .flatMap(([k, cs]) =>
          cs
            .filter((c) => c.lodgementId !== l.id)
            .map((c) => ({ k, p_from: c.from, p_to: c.to, lodged_on: c.lodgedOn })),
        )
        .sort((a, b) => a.p_from.localeCompare(b.p_from));
      const byKey = new Map(leftLate.map((m) => [`${m.sourceType}:${m.sourceId}`, m]));
      const groups = new Map<
        string,
        { c: (typeof claimers)[number]; ms: MissingAdjustmentNote[] }
      >();
      for (const c of claimers) {
        const m = byKey.get(c.k);
        if (!m) continue;
        const k = `${c.p_from}|${c.p_to}`;
        const g = groups.get(k) ?? { c, ms: [] };
        g.ms.push(m);
        groups.set(k, g);
      }
      const toCorrect = (c: (typeof claimers)[number]) => {
        const mineLater =
          l.lodged_on > c.lodged_on || (l.lodged_on === c.lodged_on && l.from > c.p_from);
        // Named by its period even on its own page, so the reader cannot mistake which BAS.
        const name = mineLater
          ? `the BAS for ${span(l.from, l.to)}${self ? ' (this BAS)' : ''}`
          : `the BAS for ${span(c.p_from, c.p_to)}`;
        return (
          `correct ${name} with the ATO: ` +
          (l.lodged_on === c.lodged_on
            ? 'both were lodged that day, and it is for the later period.'
            : 'it was lodged later.')
        );
      };
      const stored = [...groups.values()].map(
        ({ c, ms }) =>
          `The BAS for ${span(c.p_from, c.p_to)} is stored as claiming ` +
          (one ? 'this decrease.' : `${ms.map(nameOf).join(' and ')}.`),
      );
      const only = [...groups.values()];
      const action =
        only.length > 0
          ? `${stored.join(' ')} ` +
            (one && only[0]
              ? `If both BASs claimed it, ${toCorrect(only[0].c)} If only one claimed it, nothing ` +
                `needs correcting. If either claimed it, do not claim it again.`
              : `For each decrease that both BASs claimed, correct the BAS lodged later with the ` +
                `ATO (on the same day, the BAS for the later period). If only one claimed it, ` +
                `nothing needs correcting. If either BAS claimed a decrease, do not claim it again.`)
          : here
            ? `If it claimed ${one ? 'this decrease' : 'any of them'}, leave ${one ? 'it' : 'those'} out of this BAS.`
            : `If it claimed ${one ? 'this decrease' : 'any of them'}, do not claim ${one ? 'it' : 'those'} again.`;
      const why =
        only.length > 0
          ? `because ${only
              .map(({ c }) => `the BAS for ${span(c.p_from, c.p_to)}`)
              .join(
                ' and ',
              )} ${only.length > 1 ? 'were' : 'was'} already recorded as claiming ${one ? 'it' : 'them'}`
          : `because ${causes(leftLate)}`;
      out.push({
        code: 'STORED_CLAIM_AFTER_LODGEMENT_DAY',
        other: { from: l.from, to: l.to },
        decreases: leftLate,
        message:
          `${gst(leftLate)} may be claimed twice (GST underpaid, a debit error). ` +
          `${itIsFor(leftLate)} Check ${thatName} as lodged. ${action} ` +
          `Why: LedgerForce would have claimed ${one ? 'this decrease' : 'these decreases'} in ` +
          `${thatName} on its lodgement day, ${day(l.lodged_on)}. ${one ? 'It was' : 'They were'} ` +
          `left out when ${self ? 'this' : 'that'} BAS was recorded on ${day(l.recorded_on)}, ${why}.`,
      });
    }
  }
  return out;
}

export async function lodgedBasWarningsOf(
  trx: Trx,
  q: {
    companyId: string;
    from: string;
    to: string;
    lodgement: BasLodgement | null;
    snapshot: LodgedBasSnapshot | null;
    confirmationCandidates: readonly ConfirmationCandidate[];
    carriedIn: readonly CarriedDecrease[];
    assumed: readonly AssumedDecrease[];
    /** The preparation date: decides which later periods have ended (A7, S1). */
    asAt: string;
  },
): Promise<LodgedBasWarning[]> {
  const { companyId, from, to, lodgement } = q;
  const out: LodgedBasWarning[] = [];
  const warn = (
    code: LodgedBasWarningCode,
    other: { from: string; to: string } | null,
    decreases: readonly MissingAdjustmentNote[],
    message: string,
    periods: readonly BasPeriod[] = [],
  ) =>
    out.push({
      code,
      message,
      from: other?.from ?? null,
      to: other?.to ?? null,
      decreases,
      periods,
      ...totalsOf(decreases),
    });
  const listed = (ms: readonly MissingAdjustmentNote[]) =>
    ms
      .slice(0, LISTED_MAX)
      .map((m) => `${m.reference} (${m.entryDate}, GST ${dollars(new Decimal(m.decreaseTax))})`)
      .join(', ') + (ms.length > LISTED_MAX ? ` and ${String(ms.length - LISTED_MAX)} more` : '');
  const decreasesWord = (n: number) => `${String(n)} decrease${n === 1 ? '' : 's'}`;

  const settings = (
    await sql<{ from: string; frequency: BasFrequencySetting }>`
      SELECT to_char(effective_from, 'YYYY-MM-DD') AS from, bas_frequency AS frequency
        FROM app.tax_settings WHERE company_id = ${companyId}::uuid
       ORDER BY effective_from`.execute(trx)
  ).rows;
  const lodgements = (
    await sql<{ from: string; to: string; lodged_on: string }>`
      SELECT to_char(period_from, 'YYYY-MM-DD') AS from, to_char(period_to, 'YYYY-MM-DD') AS to,
             to_char(lodged_on, 'YYYY-MM-DD') AS lodged_on
        FROM app.bas_lodgement_effective WHERE company_id = ${companyId}::uuid
       ORDER BY period_from`.execute(trx)
  ).rows;
  const named = (ps: readonly BasPeriod[]) => ps.map((x) => period(x.from, x.to)).join(', ');

  if (lodgement) {
    // Late: a later period's lodgement was recorded before this one; backdated: lodged before it.
    const later = (
      await sql<{ period_from: string; period_to: string; lodged_on: string }>`
        SELECT to_char(o.period_from, 'YYYY-MM-DD') AS period_from,
               to_char(o.period_to, 'YYYY-MM-DD') AS period_to,
               to_char(o.lodged_on, 'YYYY-MM-DD') AS lodged_on
          FROM app.bas_lodgement_effective o
          JOIN app.bas_lodgement_effective p ON p.tenant_id = o.tenant_id AND p.id = ${lodgement.lodgementId}::uuid
         WHERE o.company_id = ${companyId}::uuid AND o.period_from > p.period_to
           AND o.created_at < p.created_at
         ORDER BY o.period_from LIMIT 1`.execute(trx)
    ).rows[0];
    if (later) {
      const backdated = lodgement.lodgedOn < later.lodged_on;
      warn(
        'LODGEMENT_RECORDED_LATE',
        { from: later.period_from, to: later.period_to },
        [],
        `This BAS (lodged on ${lodgement.lodgedOn}) was recorded after the lodgement of the later ` +
          `period ${period(later.period_from, later.period_to)} (lodged on ${later.lodged_on})` +
          (backdated ? ', and its lodgement day is before that one' : '') +
          '. Carried decreases follow what each BAS stored when its lodgement was recorded; check ' +
          'any attribution difference listed here.',
      );
    }

    // Attribution: the BAS the law attributes each decrease to (its own if the note was held at
    // its lodgement, else the first lodged after it while held) against the snapshot that claims
    // it. A note recorded after a lodgement record was not held at that lodgement (A5, M7).
    const rows = (
      await sql<AttributionRow>`
        ${decreasesCte(companyId)},
        ${lodgedCtes(companyId)},
        ds AS (
          SELECT d.*, own.id AS own_id, own.period_from AS own_from, own.period_to AS own_to,
                 own.snapshot_id AS own_snap,
                 CASE WHEN ${held(companyId, sql`own.lodged_on`, sql`own.created_at`)}
                      THEN own.id
                      ELSE (SELECT l.id FROM lodged l
                             WHERE l.period_from > own.period_to
                               AND ${held(companyId, sql`l.lodged_on`, sql`l.created_at`)}
                             ORDER BY l.lodged_on, l.period_from LIMIT 1) END AS legal_id,
                 -- T-0464 review 1 B2/M4: several BASs may claim it (a recorded double claim);
                 -- the first lodged is the one compared here, DECREASE_CLAIMED_TWICE names both.
                 (SELECT k.lodgement_id FROM claims k JOIN lodged kl ON kl.id = k.lodgement_id
                   WHERE k.source_type = d.source_type AND k.source_id = d.source_id
                     AND k.treatment <> 'excluded'
                   ORDER BY kl.lodged_on, kl.period_from LIMIT 1) AS actual_id
            FROM decreases d
            JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
            JOIN lodged own ON e.entry_date BETWEEN own.period_from AND own.period_to
           WHERE d.tax > ${ADJUSTMENT_NOTE_REQUIRED_OVER}::numeric)
        SELECT ${DECREASE_COLUMNS}, NULL::text AS source_from, NULL::text AS source_to,
               NULL::text AS source_lodged_on,
               d.own_id::text, to_char(d.own_from, 'YYYY-MM-DD') AS own_from,
               to_char(d.own_to, 'YYYY-MM-DD') AS own_to, d.own_snap::text,
               d.legal_id::text, to_char(lg.period_from, 'YYYY-MM-DD') AS legal_from,
               to_char(lg.period_to, 'YYYY-MM-DD') AS legal_to,
               to_char(lg.lodged_on, 'YYYY-MM-DD') AS legal_lodged_on,
               lg.snapshot_id::text AS legal_snap, lg.snapshot_origin AS legal_origin,
               -- T-0464 review 1 M1: recorded before the claiming BAS first stored this claim
               -- (not before its latest version). M2/M3: or the attributed BAS's record answers
               -- for the decrease (a preparer confirmation, or a statement row checked by the
               -- preparer) with the treatment its effective record still has.
               COALESCE(lg.created_at < (
                          SELECT min(r.created_at) FROM app.bas_lodgement_record r
                            JOIN app.bas_lodgement_record_decrease x
                              ON x.tenant_id = r.tenant_id AND x.snapshot_id = r.id
                           WHERE r.lodgement_id = ac.id AND x.source_type = d.source_type
                             AND x.source_id = d.source_id AND x.treatment <> 'excluded')
                        OR EXISTS (SELECT 1 FROM app.bas_lodgement_record_decrease x
                                     JOIN claims k ON k.lodgement_id = x.lodgement_id
                                                  AND k.source_type = x.source_type
                                                  AND k.source_id = x.source_id
                                                  AND k.treatment = x.treatment
                                    WHERE x.lodgement_id = lg.id AND x.checked
                                      AND x.source_type = d.source_type
                                      AND x.source_id = d.source_id),
                        FALSE) AS recorded_in_order,
               d.actual_id::text, to_char(ac.period_from, 'YYYY-MM-DD') AS actual_from,
               to_char(ac.period_to, 'YYYY-MM-DD') AS actual_to,
               to_char(ac.lodged_on, 'YYYY-MM-DD') AS actual_lodged_on
          FROM ds d
          JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id
          JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
          LEFT JOIN lodged lg ON lg.id = d.legal_id
          LEFT JOIN lodged ac ON ac.id = d.actual_id
         WHERE ${lodgement.lodgementId}::uuid IN (d.own_id, d.legal_id, d.actual_id)
         ORDER BY e.entry_date, d.document_date, c.reference, d.source_type, d.source_id`.execute(
        trx,
      )
    ).rows;
    const me = lodgement.lodgementId;
    const groups = new Map<
      string,
      {
        other: { from: string; to: string } | null;
        text: string;
        corrected: boolean;
        unsure: boolean;
        ms: MissingAdjustmentNote[];
        last: boolean;
      }
    >();
    // Re-review 5 v3 (A13 R30e, DL-1847): a single claim made before the note was held, never
    // paid back, with no note held now: if the note cannot be had, that claim is paid back.
    const counted = await claimCountsOf(trx, companyId);
    const heldNow = await notesHeldOn(
      trx,
      companyId,
      rows.map((r) => `${r.source_type}:${r.source_id}`),
      q.asAt,
    );
    for (const a of await adjustable(trx, companyId, rows)) {
      const mismatch =
        a.legal_id === a.own_id
          ? a.own_snap !== null && a.actual_id !== a.own_id
          : a.legal_id !== null
            ? a.actual_id !== a.legal_id && !(a.actual_id === null && a.legal_snap === null)
            : a.actual_id !== null;
      if (!mismatch) continue;
      const own = { from: a.own_from, to: a.own_to };
      const legal = a.legal_from && a.legal_to ? { from: a.legal_from, to: a.legal_to } : null;
      const actual = a.actual_from && a.actual_to ? { from: a.actual_from, to: a.actual_to } : null;
      // A5 (M5): the BAS the law attributes it to was lodged first and did not claim it, and a
      // later BAS claimed it: that later claim corrects a credit error; it is not a debit error.
      // A6 (re-review R2): only when the records support it. LedgerForce knows what was recorded,
      // not what was lodged: the attributed BAS must have been recorded before the claim was (or
      // its claims confirmed by the preparer), and lodgement records must cover every day from
      // the decrease's own period to the claiming BAS. Otherwise the preparer checks the BAS.
      const laterClaim =
        legal !== null &&
        actual !== null &&
        a.legal_id !== a.actual_id &&
        `${a.legal_lodged_on ?? ''}|${legal.from}` < `${a.actual_lodged_on ?? ''}|${actual.from}`;
      const uncovered =
        laterClaim && actual
          ? uncoveredRanges(addDays(own.to, 1), addDays(actual.from, -1), lodgements)
          : [];
      const corrected = laterClaim && a.recorded_in_order && uncovered.length === 0;
      const unsure = laterClaim && !corrected;
      const doubt = (subject: string) =>
        `LedgerForce has no record of a claim of ${'{them}'} in ${subject}, but cannot rely on ` +
        `that: ` +
        (a.recorded_in_order
          ? `no lodgement record covers ${named(uncovered)}, between the BAS for ` +
            `${period(own.from, own.to)} and the BAS for ${actual ? period(actual.from, actual.to) : ''}`
          : `${subject} was recorded as lodged after the ` +
            `BAS for ${actual ? period(actual.from, actual.to) : ''} claimed ${'{them}'}`) +
        `. Check ${subject} as lodged${a.recorded_in_order ? ' and any BAS lodged for those days' : ''}: ` +
        `a decrease claimed in two BASs underpays GST (a debit error)`;
      const legalName = legal ? `the BAS for ${period(legal.from, legal.to)}` : '';
      let other: { from: string; to: string } | null;
      let text: string;
      if (a.actual_id === me) {
        other = legal ?? own;
        text =
          legal && corrected
            ? `claimed in this BAS. The law attributes ${'{them}'} to ${legalName}, the first ` +
              `lodged while the adjustment note was held, which by its lodgement record did not ` +
              `claim ${'{them}'} (a credit error). This BAS corrects a credit error of ${legalName}`
            : legal && unsure
              ? `claimed in this BAS. The law attributes ${'{them}'} to ${legalName}, the first ` +
                `lodged while the adjustment note was held. ${doubt(legalName)}`
              : legal
                ? `claimed in this BAS, but the law attributes ${'{them}'} to ${legalName}, the ` +
                  `first lodged while the adjustment note was held`
                : `claimed in this BAS before the adjustment note was held (GST Act s 29-20(3)): ` +
                  `no BAS lodged so far held the note`;
      } else if (a.legal_id === me) {
        other = actual ?? own;
        const why =
          a.legal_id === a.own_id
            ? 'the adjustment note was held when it was lodged'
            : 'the first lodged while the adjustment note was held';
        text =
          actual && corrected
            ? `attributable to this BAS (${why}), but by its lodgement record not claimed in it ` +
              `(a credit error). The later BAS for ${period(actual.from, actual.to)} claimed ` +
              `${'{them}'}: it corrects that credit error of this BAS`
            : actual && unsure
              ? `attributable to this BAS (${why}), and the later BAS for ` +
                `${period(actual.from, actual.to)} claimed ${'{them}'}. ${doubt('this BAS')}`
              : actual
                ? `attributable to this BAS (${why}), but claimed in the BAS for ` +
                  `${period(actual.from, actual.to)}`
                : a.legal_id === a.own_id
                  ? `attributable to this BAS (${why}), but by its lodgement record (${RECORD_WORDS[a.legal_origin ?? ''] ?? 'recorded'}) ` +
                    `${'{it}'} was not claimed in it (a credit error)`
                  : `attributable to this BAS (${why}, after the BAS for ${period(own.from, own.to)} ` +
                    `left ${'{them}'} out), but by its lodgement record ${'{it}'} was not claimed in it`;
      } else {
        other = legal ?? actual;
        text =
          `left out of this BAS; the law attributes ${'{them}'} to ` +
          `${legal ? legalName : 'none lodged so far'}` +
          (actual && corrected
            ? `, which by its lodgement record did not claim ${'{them}'} (a credit error); the ` +
              `later BAS for ${period(actual.from, actual.to)} claimed ${'{them}'} and corrects it`
            : actual && unsure
              ? `, and the later BAS for ${period(actual.from, actual.to)} claimed ${'{them}'}. ` +
                doubt(legalName)
              : actual
                ? `, but the BAS for ${period(actual.from, actual.to)} claimed ${'{them}'}`
                : ', and no lodgement record shows a claim of {them}');
      }
      const ak = `${a.source_type}:${a.source_id}`;
      const an = counted.get(ak);
      const last =
        a.actual_id === me &&
        legal === null &&
        an?.count === 1 &&
        an.paybacks.length === 0 &&
        !heldNow.has(ak);
      const k = `${text}|${other ? period(other.from, other.to) : ''}|${String(last)}`;
      const g = groups.get(k) ?? { other, text, corrected, unsure, ms: [], last };
      g.ms.push(noteOf(a));
      groups.set(k, g);
    }
    for (const g of groups.values()) {
      const n = g.ms.length;
      const text = g.text
        .replaceAll('{them}', n === 1 ? 'it' : 'them')
        .replaceAll('{it}', n === 1 ? 'it' : 'they')
        .replace('was not claimed', n === 1 ? 'was not claimed' : 'were not claimed');
      warn(
        'LODGED_ATTRIBUTION_DIFFERS',
        g.other,
        g.ms,
        `${decreasesWord(n)} with GST over $${ADJUSTMENT_NOTE_REQUIRED_OVER} ` +
          `(${listed(g.ms)}) ${n === 1 ? 'was' : 'were'} ${text}. ` +
          (g.corrected
            ? `Nothing to correct: ${CREDIT_CORRECTED}`
            : g.unsure
              ? DEBIT_LIMITS
              : ATO_CORRECTION) +
          (g.last
            ? ` ${lastClaimSentence(g.ms.reduce((t, m) => t.plus(m.decreaseTax), new Decimal(0)))}`
            : ''),
      );
    }
  }

  {
    // T-0464 review 1 M4 (ADR-0140 A11): a decrease the records of two BASs both claim was claimed
    // twice (a statement may record that, as it is what was lodged). Re-review 2 (A13, DL-1807):
    // it warns on each claimer until one is revised or corrected, or a later BAS pays it back and
    // records that (R2); a BAS not yet lodged after every claimer is told too (m4).
    const open = (
      await sql<DecreaseRow & { claimers: string }>`
        ${decreasesCte(companyId)},
        ${lodgedCtes(companyId)},
        twice AS (
          SELECT k.source_type, k.source_id,
                 string_agg(lg.id::text || '|' || to_char(lg.period_from, 'YYYY-MM-DD') || '|' ||
                            to_char(lg.period_to, 'YYYY-MM-DD'), ','
                            ORDER BY lg.lodged_on, lg.period_from) AS claimers
            FROM claims k JOIN lodged lg ON lg.id = k.lodgement_id
           WHERE k.treatment <> 'excluded'
           GROUP BY k.source_type, k.source_id HAVING count(*) > 1)
        SELECT ${DECREASE_COLUMNS}, NULL::text AS source_from, NULL::text AS source_to,
               NULL::text AS source_lodged_on, t.claimers
          FROM decreases d
          JOIN twice t ON t.source_type = d.source_type AND t.source_id = d.source_id
          JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id
          JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
         ORDER BY e.entry_date, c.reference, d.source_type, d.source_id`.execute(trx)
    ).rows;
    // Re-review 3 S1: the paybacks come from the one claim count (claimCountsOf).
    const counted = await claimCountsOf(trx, companyId);
    const heldNow = await notesHeldOn(
      trx,
      companyId,
      open.map((r) => `${r.source_type}:${r.source_id}`),
      q.asAt,
    );
    // Re-review 4 (A13 R30d): grouped by claimers, count and note, so one text states one count.
    const groups = new Map<
      string,
      {
        ps: (BasPeriod & { id: string })[];
        ms: MissingAdjustmentNote[];
        n: ClaimCount;
        held: boolean;
      }
    >();
    for (const r of open) {
      const ps = r.claimers.split(',').map((x) => {
        const [id = '', f = '', t = ''] = x.split('|');
        return { id, from: f, to: t };
      });
      const key = `${r.source_type}:${r.source_id}`;
      const n = counted.get(key);
      if (!n || n.count < 2) continue;
      const mine = lodgement ? ps.some((x) => x.id === lodgement.lodgementId) : false;
      const after = !lodgement && ps.every((x) => x.to < from);
      if (!mine && !after) continue;
      const held = heldNow.has(key);
      const gk = `${r.claimers}#${String(n.count)}#${String(n.paybacks.length)}#${String(held)}`;
      const g = groups.get(gk) ?? { ps, ms: [], n, held };
      g.ms.push(noteOf(r));
      groups.set(gk, g);
    }
    for (const { ps, ms, n, held } of groups.values()) {
      const one = ms.length === 1;
      const once = dollars(ms.reduce((t, m) => t.plus(m.decreaseTax), new Decimal(0)));
      const diff = ms.reduce(
        (t, m) => t.plus(countDifference(m.decreaseTax, n.count, held)),
        new Decimal(0),
      );
      const others = ps.filter((x) => x.id !== lodgement?.lodgementId);
      const by = lodgement
        ? `by the record of this BAS and of the BAS for ${others.map((x) => span(x.from, x.to)).join(' and ')}`
        : `by the records of the BASs for ${ps.map((x) => span(x.from, x.to)).join(' and ')}`;
      const counts =
        n.paybacks.length === 0
          ? `claimed ${timesWord(n.claimers.length)}`
          : `claimed ${timesWord(n.claimers.length)} and paid back ` +
            `${timesWord(n.paybacks.length)} (by ${basNames(n.paybacks)}): ` +
            `${timesWord(n.count)} in all, not once`;
      // Re-review 4 T1/T2: only the next step; the count is taken again after it.
      const remaining = n.count - 1 + (held ? 0 : 1);
      warn(
        'DECREASE_CLAIMED_TWICE',
        others[0] ?? null,
        ms,
        `${decreasesWord(ms.length)} with GST over $${ADJUSTMENT_NOTE_REQUIRED_OVER} ` +
          `(${listed(ms)}) ${one ? 'is' : 'are'} ${counts}: ${by}. ${countGstSentence(diff)} ` +
          `Next step: pay back ${once} (one claim${one ? '' : ' of each'}) on the next BAS you ` +
          'lodge where the ATO allows (ask your registered tax or BAS agent whether a later BAS ' +
          "can carry it) and record it with that BAS's record as a paid-back double claim, or " +
          'revise one of the BASs with the ATO and record the revision there' +
          (held
            ? ''
            : '; no adjustment note is held, so get it as well: no claim counts without it ' +
              '(GST Act s 29-20(3))') +
          (remaining > 1 ? ', then check here again. ' : '. ') +
          ps
            .map(
              (x) =>
                `If the BAS for ${span(x.from, x.to)} did not claim ${one ? 'it' : 'them'}, ` +
                'correct its record.',
            )
            .join(' '),
        others.map((x) => ({ from: x.from, to: x.to })),
      );
    }
  }

  {
    // Re-review 3 S1 (ADR-0140 A13 R30, DL-1836): a decrease paid back so often that its claims less
    // its paybacks are below one is in effect not claimed: GST over-paid. One warning per decrease
    // on each BAS in its count and on a BAS not yet lodged after all of them, until the count is
    // one again (a payback taken out of a record, or the decrease claimed on a later BAS).
    const counts = await claimCountsOf(trx, companyId);
    // Re-review 5 v3 (A13 R30e, DL-1847): also a count of one after a payback while no note is
    // held: the claim that stands is not allowed without the note (checked below, on lodged BASs).
    const low = [...counts].filter(
      ([, n]) => n.paybacks.length > 0 && (n.count < 1 || (n.count === 1 && n.claimers.length > 0)),
    );
    const rows = low.length
      ? (
          await sql<DecreaseRow>`
            ${decreasesCte(companyId)}
            SELECT ${DECREASE_COLUMNS}, NULL::text AS source_from, NULL::text AS source_to,
                   NULL::text AS source_lodged_on
              FROM decreases d
              JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id
              JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
             WHERE (d.source_type || ':' || d.source_id::text) IN (${sql.join(low.map(([key]) => sql`${key}`))})
             ORDER BY e.entry_date, c.reference, d.source_type, d.source_id`.execute(trx)
        ).rows
      : [];
    const heldNow = await notesHeldOn(
      trx,
      companyId,
      low.map(([key]) => key),
      q.asAt,
    );
    const carriedHere = new Set(
      lodgement ? [] : q.carriedIn.map((m) => `${m.sourceType}:${m.sourceId}`),
    );
    for (const r of rows) {
      const key = `${r.source_type}:${r.source_id}`;
      const n = counts.get(key);
      if (!n) continue;
      const all = [...n.claimers, ...n.paybacks];
      const mine = lodgement ? all.some((x) => x.lodgementId === lodgement.lodgementId) : false;
      const after = !lodgement && all.every((x) => x.to < from);
      if (!mine && !after) continue;
      const m = noteOf(r);
      const held = heldNow.has(key);
      const c = n.claimers.length;
      const p = n.paybacks.length;
      if (n.count === 1) {
        // Re-review 5 v3: only without the note, and on the lodged BASs in the count.
        if (held || !lodgement) continue;
        warn(
          'DECREASE_CLAIM_COUNT',
          null,
          [m],
          `${decreasesWord(1)} with GST over $${ADJUSTMENT_NOTE_REQUIRED_OVER} (${listed([m])}) ` +
            `is claimed ${timesWord(c)} and paid back ${timesWord(p)}: once in all, but no ` +
            `adjustment note is held. It is claimed by ${basNames(n.claimers)}; it is paid back ` +
            `by ${basNames(n.paybacks)}. ` +
            `${countGstSentence(countDifference(m.decreaseTax, n.count, held))} ` +
            'Next step: get the adjustment note: a decrease with GST over ' +
            `$${ADJUSTMENT_NOTE_REQUIRED_OVER} cannot be claimed until the note is held (GST Act ` +
            's 29-20(3)); then check here again. ' +
            lastClaimSentence(new Decimal(m.decreaseTax)),
          all
            .filter((x) => x.lodgementId !== lodgement.lodgementId)
            .map((x) => ({ from: x.from, to: x.to })),
        );
        continue;
      }
      // Re-review 4 u5: the fact in words, each BAS named once.
      const fact =
        c === 0
          ? `is paid back ${timesWord(p)} and claimed by no record: paid back more often than ` +
            `claimed. It is paid back by ${basNames(n.paybacks)}.`
          : (p > c
              ? `is claimed ${timesWord(c)} and paid back ${timesWord(p)}: paid back more often ` +
                'than claimed.'
              : `is claimed ${timesWord(c)} and paid back as often: in effect not claimed.`) +
            ` It is claimed by ${basNames(n.claimers)}; it is paid back by ${basNames(n.paybacks)}.`;
      // Re-review 4 T1/T2 (A13 R30d): only the next step; the count is taken again after it.
      const remaining = 1 - n.count;
      const next = !held
        ? `Next step: get the adjustment note first: a decrease with GST over ` +
          `$${ADJUSTMENT_NOTE_REQUIRED_OVER} cannot be claimed until the note is held (GST Act ` +
          's 29-20(3)); it is on the waiting list. Then check here again.'
        : // Re-review 5 v2 (A13 R30e): no record claims it, so the carry rules carry it in (one
          // function, carryOf); a lodged BAS never says to claim it as well.
          (carryOf(n) === 'automatic'
            ? carriedHere.has(key)
              ? 'Next step: this BAS already claims it: lodge it'
              : 'Next step: the next BAS you lodge already carries it in: lodge it as prepared'
            : `Next step: claim ${dollars(new Decimal(m.decreaseTax))} on the next BAS you lodge ` +
              '(one claim: a BAS claims a decrease once; a credit error can be corrected in a ' +
              'later BAS within the 4-year period of review) and record it there as claimed') +
          (remaining > 1 ? ', then check here again.' : '.') +
          " If a payback was not on the BAS as lodged, take it out of that BAS's record instead.";
      warn(
        'DECREASE_CLAIM_COUNT',
        null,
        [m],
        `${decreasesWord(1)} with GST over $${ADJUSTMENT_NOTE_REQUIRED_OVER} (${listed([m])}) ` +
          `${fact} ${countGstSentence(countDifference(m.decreaseTax, n.count, held))} ${next}`,
        all
          .filter((x) => x.lodgementId !== lodgement?.lodgementId)
          .map((x) => ({ from: x.from, to: x.to })),
      );
    }
  }

  if (lodgement) {
    // Review 1 minor 2, re-review 2 R4 (ADR-0140 A13): the effective version is a revision with
    // an earlier revision day than a revision recorded before it. It ends when its remedy is
    // followed: the later revision recorded again (it is then effective), or this revision
    // recorded again as the latest the ATO holds (latestConfirmed).
    const history = q.snapshot?.history ?? [];
    // Re-review 3 S2 (A13 R24b): a correction keeps the revision day and the answer of the
    // version it corrects; only a new revision answers the question. Re-review 4 u4: an entered
    // statement does not answer it either: the question is about the last revision.
    const lastAt = history.findLastIndex((v) => v.origin === 'revision');
    const head = lastAt < 0 ? undefined : history[lastAt];
    const confirmed = head?.latestConfirmed === true;
    const latestEarlier = history
      .slice(0, Math.max(lastAt, 0))
      .filter((v) => v.origin === 'revision' && v.revisedOn !== null)
      .reduce<(typeof history)[number] | null>(
        (m, v) => (m === null || (v.revisedOn ?? '') > (m.revisedOn ?? '') ? v : m),
        null,
      );
    if (
      head?.revisedOn &&
      !confirmed &&
      latestEarlier?.revisedOn &&
      head.revisedOn < latestEarlier.revisedOn
    ) {
      warn(
        'REVISIONS_OUT_OF_ORDER',
        null,
        [],
        `Version ${String(head.version)} of this BAS's record is a revision of ${head.revisedOn}, ` +
          `recorded after version ${String(latestEarlier.version)}, a revision of ` +
          `${latestEarlier.revisedOn}. LedgerForce uses the version recorded last. If the ` +
          `revision of ${latestEarlier.revisedOn} is the latest with the ATO, record it again as a ` +
          `revision. If the revision of ${head.revisedOn} is the latest the ATO holds, record it ` +
          'again as a revision and confirm that it is the latest.',
      );
    }
  }

  // A6 (re-review R1, DL-1672): a decrease carried into this BAS past days that no recorded
  // lodgement covers may already have been claimed in a BAS lodged for them (the record would
  // have stopped the carry). Days, not periods of the frequency setting: BAS periods need not line
  // up with it. The frequency only describes the uncovered days.
  const gaps = new Map<string, { periods: BasPeriod[]; ms: CarriedDecrease[] }>();
  for (const m of q.carriedIn) {
    const ps = carryGapPeriods(settings, m.sourceTo, from, lodgements);
    if (ps.length === 0) continue;
    const k = named(ps);
    const g = gaps.get(k) ?? { periods: ps, ms: [] };
    g.ms.push(m);
    gaps.set(k, g);
  }
  for (const g of gaps.values()) {
    const n = g.ms.length;
    const them = n === 1 ? 'it' : 'them';
    const they = n === 1 ? 'it' : 'they';
    const one = g.periods.length === 1;
    warn(
      'CARRIED_PAST_UNRECORDED_PERIOD',
      null,
      g.ms.map(({ sourceFrom: _f, sourceTo: _t, sourceLodgedOn: _l, ...m }) => m),
      `${decreasesWord(n)} with GST over $${ADJUSTMENT_NOTE_REQUIRED_OVER} carried into this BAS ` +
        `(${listed(g.ms)}) ${n === 1 ? 'was' : 'were'} left out of an earlier BAS, and no ` +
        `lodgement record covers ${one ? 'the days' : 'the ranges'} ${named(g.periods)} in ` +
        `between. If a BAS covering any of those days was lodged, ${they} may already have been ` +
        `claimed there: record that lodgement before you lodge this BAS. Claiming ${them} twice ` +
        `underpays GST (a debit error).`,
      g.periods,
    );
  }

  // A7 (re-review 3 S1, DL-1675): a decrease carried into this BAS may already have been claimed
  // by a LATER BAS lodged but not recorded. Days after this BAS that no lodgement record covers
  // count once their calendar month has ended on the preparation date, or when they fall before a later
  // recorded lodgement. Preparing the most recent ended period on time names nothing.
  if (q.carriedIn.length > 0) {
    const later = laterGapPeriods(settings, to, q.asAt, lodgements);
    if (later.length > 0) {
      const ms = q.carriedIn;
      const n = ms.length;
      const they = n === 1 ? 'it' : 'they';
      const them = n === 1 ? 'it' : 'them';
      // Re-review 4 t2: days inside a period of the frequency in force that has not ended (a
      // quarter or year not yet due) matter only if a BAS was lodged for them on its own.
      const frequencyOn = (day: string) =>
        settings.filter((x) => x.from <= `${day.slice(0, 7)}-01`).at(-1)?.frequency ?? 'monthly';
      const open = later.filter(
        (r) => frequencyOn(r.from) !== 'monthly' && nominalPeriodOf(settings, r.from).to >= q.asAt,
      );
      const soft =
        open.length > 0
          ? ` ${open.length === 1 ? 'The days' : 'The ranges'} ${named(open)} are in a ` +
            `${frequencyOn(open[0]?.from ?? to)} BAS period that has not ` +
            `ended: they matter only if a BAS was lodged for some of those days on their own (for ` +
            `example a monthly BAS).`
          : '';
      warn(
        'LATER_PERIOD_NOT_RECORDED',
        null,
        ms.map(({ sourceFrom: _f, sourceTo: _t, sourceLodgedOn: _l, ...m }) => m),
        `${decreasesWord(n)} with GST over $${ADJUSTMENT_NOTE_REQUIRED_OVER} carried into this BAS ` +
          `(${listed(ms)}) ${n === 1 ? 'is' : 'are'} claimed here, and no lodgement record covers ` +
          `${later.length === 1 ? 'the days' : 'the ranges'} ${named(later)} after it. If a BAS ` +
          `covering any of those days was lodged, it may already have claimed ${them}` +
          // Re-review 4 t1: a lodged BAS cannot be changed by recording or leaving out.
          (lodgement
            ? `, and this lodged BAS claimed ${them} as well: record that lodgement and check both ` +
              `BASs as lodged. A decrease claimed twice underpays GST (a debit error).`
            : `: record that lodgement before you lodge this BAS. Claiming ${them} twice underpays ` +
              `GST (a debit error); if ${they} ${n === 1 ? 'was' : 'were'} claimed there, leave ` +
              `${them} out here.`) +
          soft,
        later,
      );
    }
  }

  // A7 (re-review 3 S2, DL-1675): days of this BAS already in a different recorded lodgement.
  // Recording such a BAS is refused (PERIOD_OVERLAPS_LODGEMENT), but only after it may have been
  // lodged; the preparation says so first.
  for (const l of lodgements) {
    if (l.from > to || l.to < from || (l.from === from && l.to === to)) continue;
    const overlap = { from: l.from > from ? l.from : from, to: l.to < to ? l.to : to };
    warn(
      'PERIOD_OVERLAPS_LODGEMENT',
      { from: l.from, to: l.to },
      [],
      `The days ${period(overlap.from, overlap.to)} of this BAS are already in the BAS for ` +
        `${period(l.from, l.to)}, recorded as lodged on ${l.lodged_on}: everything dated on ` +
        `those days was reported there. Lodging this BAS as well reports it twice. Prepare the ` +
        `BAS for days no lodgement record covers instead.`,
      [overlap],
    );
  }

  // A8 (re-review 4 T1, DL-1678): a lodgement recorded after its lodgement day stores what
  // LedgerForce prepared when it was recorded, which can rest on records made after the BAS was
  // lodged (an earlier lodgement recorded in the same batch, an entry posted late). Replaying the
  // lodgement day with only what was recorded by its end shows the claims that rest on later
  // records: warned on the BAS itself, on the next BAS not yet lodged, and on any BAS that carries
  // such a decrease. Same-day records cannot be told apart (A8).
  for (const w of await staleClaimWarnings(trx, {
    companyId,
    from,
    to,
    lodgementId: lodgement?.lodgementId ?? null,
    carriedIn: q.carriedIn,
  })) {
    warn(w.code, w.other, w.decreases, w.message);
  }

  // A5 (C2): decreases over $75 dated before this period on a day no lodgement record covers,
  // not claimed by any snapshot. Periods with no such decrease are never named; each is named by
  // its uncovered days within its nominal period, never by covered days or days of this BAS (A6).
  const limbo = (
    await sql<DecreaseRow>`
      ${decreasesCte(companyId)},
      ${lodgedCtes(companyId)}
      SELECT ${DECREASE_COLUMNS}, NULL::text AS source_from, NULL::text AS source_to,
             NULL::text AS source_lodged_on
        FROM decreases d
        JOIN app.single_supply_contract c ON c.company_id = ${companyId}::uuid AND c.id = d.contract_id
        JOIN app.journal_entry e ON e.company_id = ${companyId}::uuid AND e.id = d.entry_id
       WHERE e.entry_date < ${from}::date
         AND d.tax > ${ADJUSTMENT_NOTE_REQUIRED_OVER}::numeric
         AND NOT EXISTS (SELECT 1 FROM lodged l WHERE e.entry_date BETWEEN l.period_from AND l.period_to)
         AND NOT EXISTS (SELECT 1 FROM claims k
                          WHERE k.treatment <> 'excluded'
                            AND k.source_type = d.source_type AND k.source_id = d.source_id)
       ORDER BY e.entry_date, d.document_date, c.reference, d.source_type, d.source_id`.execute(trx)
  ).rows;
  const missing = (await adjustable(trx, companyId, limbo)).map(noteOf);
  if (missing.length > 0) {
    const n = missing.length;
    const byPeriod = new Map<string, { p: BasPeriod; ms: MissingAdjustmentNote[] }>();
    for (const m of missing) {
      const p = uncoveredPieceOf(settings, m.entryDate, from, lodgements) ?? {
        from: m.entryDate,
        to: m.entryDate,
      };
      const g = byPeriod.get(p.from) ?? { p, ms: [] };
      g.ms.push(m);
      byPeriod.set(p.from, g);
    }
    const ps = [...byPeriod.values()];
    warn(
      'EARLIER_PERIOD_NOT_LODGED',
      null,
      missing,
      `${decreasesWord(n)} with GST over $${ADJUSTMENT_NOTE_REQUIRED_OVER} ` +
        `${n === 1 ? 'is' : 'are'} in ${ps.length === 1 ? 'an earlier period' : 'earlier periods'} ` +
        `with no lodgement record: ` +
        ps
          .map(
            (g) =>
              `${period(g.p.from, g.p.to)} (${decreasesWord(g.ms.length)}, GST ` +
              `${dollars(new Decimal(totalsOf(g.ms).decreaseTax))})`,
          )
          .join(', ') +
        ` — ${listed(missing)}. If the BAS for ${ps.length === 1 ? 'that period' : 'such a period'} ` +
        `was lodged, record the lodgement: until then LedgerForce cannot tell whether ` +
        `${n === 1 ? 'it was' : 'they were'} claimed or left out, and nothing carries ` +
        `${n === 1 ? 'it' : 'them'} forward (a decrease never claimed overpays GST).`,
      ps.map((g) => g.p),
    );
  }

  // A5 (M6): decreases this BAS would carry but for a lodgement recorded without a snapshot that
  // LedgerForce assumes claimed them (R10 by lodgement days).
  const assumedBy = new Map<string, { from: string; to: string; ms: AssumedDecrease[] }>();
  for (const m of q.assumed) {
    const k = period(m.assumedFrom, m.assumedTo);
    const g = assumedBy.get(k) ?? { from: m.assumedFrom, to: m.assumedTo, ms: [] };
    g.ms.push(m);
    assumedBy.set(k, g);
  }
  for (const g of assumedBy.values()) {
    const n = g.ms.length;
    const them = n === 1 ? 'it' : 'them';
    // r3: the BAS of their own period is the one assumed to have claimed them.
    const own = g.ms.every((m) => m.sourceFrom === g.from && m.sourceTo === g.to);
    warn(
      'CARRY_ASSUMED_BY_UNCONFIRMED',
      { from: g.from, to: g.to },
      g.ms.map(({ sourceFrom: _f, sourceTo: _t, assumedFrom: _a, assumedTo: _b, ...m }) => m),
      `${decreasesWord(n)} with GST over $${ADJUSTMENT_NOTE_REQUIRED_OVER} ` +
        (own
          ? `dated in the period ${period(g.from, g.to)} (${listed(g.ms)}) `
          : `left out of an earlier BAS (${listed(g.ms)}) `) +
        `${n === 1 ? 'is' : 'are'} not carried into this BAS: the BAS for ` +
        `${period(g.from, g.to)} was recorded as lodged without a record of what it reported, and ` +
        `LedgerForce assumes it claimed ${them} because the adjustment note was held when it was ` +
        `lodged (ADR-0140 R10). Confirm that BAS's decreases on its page: if it did not claim ` +
        `${them}, ${n === 1 ? 'it is' : 'they are'} carried into this BAS; until then ${them} ` +
        `may never be claimed (GST overpaid).`,
    );
  }

  // Lodgements recorded without a snapshot: this one, and the sources of carried decreases.
  const toConfirm = new Map<string, { from: string; to: string; ms: MissingAdjustmentNote[] }>();
  if (lodgement && !q.snapshot && q.confirmationCandidates.length > 0) {
    toConfirm.set(period(from, to), {
      from,
      to,
      ms: q.confirmationCandidates.map(({ kind: _k, heldAtLodgement: _h, ...m }) => m),
    });
  }
  if (q.carriedIn.length > 0) {
    const unconfirmed = new Set(
      (
        await sql<{ p: string }>`
          SELECT to_char(l.period_from, 'YYYY-MM-DD') || '..' || to_char(l.period_to, 'YYYY-MM-DD') AS p
            FROM app.bas_lodgement_effective l
           WHERE l.company_id = ${companyId}::uuid
             AND NOT EXISTS (SELECT 1 FROM app.bas_lodgement_record_effective s
                              WHERE s.tenant_id = l.tenant_id AND s.lodgement_id = l.id)`.execute(
          trx,
        )
      ).rows.map((r) => r.p),
    );
    for (const m of q.carriedIn) {
      const k = period(m.sourceFrom, m.sourceTo);
      if (!unconfirmed.has(k) || k === period(from, to)) continue;
      const g = toConfirm.get(k) ?? { from: m.sourceFrom, to: m.sourceTo, ms: [] };
      const { sourceFrom: _f, sourceTo: _t, sourceLodgedOn: _l, ...rest } = m;
      g.ms.push(rest);
      toConfirm.set(k, g);
    }
  }
  for (const g of toConfirm.values()) {
    warn(
      'LODGEMENT_NEEDS_CONFIRMATION',
      { from: g.from, to: g.to },
      g.ms,
      `The BAS for ${period(g.from, g.to)} was recorded as lodged without a record of what it ` +
        `reported. Confirm which of these decreases it claimed (${listed(g.ms)}): until then they ` +
        `are carried by lodgement days (ADR-0140 R10) and could be lost or claimed twice.`,
    );
  }
  return out;
}
