/**
 * Reports API client (T-0089): trial balance, profit and loss, balance sheet, general-ledger detail
 * (apps/api ReportsController, T-0077/T-0089) and aged receivables / payables. Same origin, session
 * cookie; failures are AdminApiError (status + error code). Money stays the API's decimal string:
 * the screens format it for reading and never add it up.
 */
import type { AppEnv } from '../env.tsx';
import { AdminApiError } from '../admin/client.ts';
import type { OldestUnrecordedDays } from './logic.ts';

export interface ReportCompany {
  id: string;
  name: string;
  base_currency: string;
}

export interface TrialBalanceRow {
  account_id: string;
  code: string;
  name: string;
  type: string;
  subtype: string;
  debit: string;
  credit: string;
}

export interface TrialBalance {
  currency: string;
  from: string | null;
  to: string;
  rows: TrialBalanceRow[];
  total_debit: string;
  total_credit: string;
  nets_to_zero: boolean;
}

export interface StatementLine {
  account_id: string;
  code: string;
  name: string;
  amount: string;
  /** Worked out by the report (retained / current-year earnings), not a posted balance. */
  computed: boolean;
}

export interface StatementSection {
  type: string;
  total: string;
  groups: { subtype: string; total: string; lines: StatementLine[] }[];
}

export interface ProfitAndLoss {
  currency: string;
  from: string;
  to: string;
  revenue: StatementSection;
  expenses: StatementSection;
  net_profit: string;
}

export interface BalanceSheet {
  currency: string;
  as_at: string;
  fiscal_year: { label: string; start: string; end: string };
  assets: StatementSection;
  liabilities: StatementSection;
  equity: StatementSection;
  total_liabilities_and_equity: string;
  prior_years_earnings: string;
  current_year_earnings: string;
  balanced: boolean;
}

export interface GlDetailLine {
  entry_id: string;
  entry_no: string | null;
  line_no: number;
  date: string;
  source_type: string;
  memo: string | null;
  party_id: string | null;
  party_name: string | null;
  debit: string;
  credit: string;
  balance: string;
}

export interface GlDetailAccount {
  account_id: string;
  code: string;
  name: string;
  type: string;
  opening: string;
  lines: GlDetailLine[];
  total_debit: string;
  total_credit: string;
  closing: string;
}

export interface GlDetail {
  currency: string;
  from: string | null;
  to: string;
  accounts: GlDetailAccount[];
  total_debit: string;
  total_credit: string;
}

export const AGE_BUCKETS = [
  'current',
  'days1to30',
  'days31to60',
  'days61to90',
  'days90plus',
] as const;
export type AgeBucket = (typeof AGE_BUCKETS)[number];

export type AgedRow = { partyId: string; partyName: string; total: string } & Record<
  AgeBucket,
  string
>;

export interface Aged {
  asOf: string;
  rows: AgedRow[];
  totals: Record<AgeBucket | 'total', string>;
}

/** Totals of the decreases whose adjustment note is not held (decimal strings). */
export interface DecreaseTotals {
  decrease_net: string;
  decrease_tax: string;
  decrease_gross: string;
}

export interface BasLodgement {
  lodgement_id: string;
  company_id: string;
  from: string;
  to: string;
  lodged_on: string;
  reference: string | null;
  recorded_by: string | null;
  recorded_at: string;
  replayed: boolean;
}

export interface MissingAdjustmentNote {
  source_type:
    | 'single_supply_cancellation'
    | 'single_supply_refund'
    | 'single_supply_final_invoice'
    | 'single_supply_variation';
  source_id: string;
  contract_id: string;
  reference: string;
  party_id: string;
  document_date: string;
  entry_id: string;
  entry_date: string;
  decrease_net: string;
  decrease_tax: string;
}

export interface BasLodgementWarning extends DecreaseTotals {
  code: 'ADJUSTMENT_NOTES_NOT_HELD';
  message: string;
  count: number;
  as_at: string;
  lodged_on: string | null;
}

/** GET /tax/bas/default-period (apps/api BasController, T-0481): the BAS screen's default period. */
export interface BasDefaultPeriod {
  from: string;
  to: string;
  frequency: 'monthly' | 'quarterly' | 'annual' | null;
  /** T-0481 review 1 (DL-1759): false for the period in progress. */
  ended: boolean;
  /** Not a whole month, quarter or year: cut at a settings change or start. */
  part_of_period: boolean;
  settings_change_on: string | null;
  settings_start_on: string | null;
  /** T-0516 accounting review 1 M1: with no setting in force today, the first day of a later one. */
  settings_first_from?: string | null;
  today: string;
  time_zone: string;
}

/** GET /tax/bas/oldest-unrecorded-period (apps/api BasController, T-0503). */
export interface BasOldestUnrecordedPeriod {
  /** The oldest days no recorded lodgement covers, in the period holding them (DL-1826). */
  period: OldestUnrecordedDays | null;
  today: string;
  time_zone: string;
}

/** GET /tax/bas/single-supply (apps/api BasController, T-0420). */
export interface BasPreparation {
  /** T-0528 (SS-PLAT-584): the books start inside this period; null otherwise. */
  books_start?: {
    kind: 'opening_balance' | 'first_entry';
    starts_on: string;
    missing_from: string;
    missing_to: string;
  } | null;
  /** T-0528 AC-3: the warning kept with the recorded BAS; null when none was kept. */
  books_start_recorded?: {
    kind: 'opening_balance' | 'first_entry';
    starts_on: string;
    missing_from: string;
    missing_to: string;
  } | null;
  company_id: string;
  from: string;
  to: string;
  basis: 'accrual' | 'cash';
  bas_frequency: string;
  as_at: string;
  held_on: string;
  labels: Record<string, string>;
  lodgement: BasLodgement | null;
  missing_adjustment_notes: MissingAdjustmentNote[];
  missing_adjustment_notes_total: DecreaseTotals;
  /** T-0457 re-review r2: claimed by a confirmed lodgement record before the note was held. */
  claimed_before_note_held?: MissingAdjustmentNote[];
  lodgement_warnings: BasLodgementWarning[];
  /** T-0427 (ADR-0140 R6): decreases brought in from an earlier lodged period. */
  carried_in: CarriedDecrease[];
  carried_in_total: DecreaseTotals;
  gst_reconciliation: GstReconciliation;
  /** T-0457 (ADR-0140 A4): what this lodged BAS reported, or null. Optional for older servers. */
  snapshot?: LodgedBasSnapshot | null;
  /** T-0457: decreases to confirm for a lodgement recorded without a snapshot. */
  confirmation_candidates?: ConfirmationCandidate[];
  /** T-0457: late, backdated, missing and unconfirmed lodgements; attribution differences. */
  lodged_bas_warnings?: LodgedBasWarning[];
  /** T-0464: what a statement for this lodged BAS can list. */
  statement_candidates?: StatementCandidate[];
  /** T-0464 re-review 2: the earlier lodged BASs a statement can correct, latest first. */
  correction_sources?: CorrectionSource[];
  /** T-0460 (DL-1791): earlier decreases still waiting for their note. Optional for older servers. */
  waiting_for_notes?: WaitingDecrease[];
  waiting_for_notes_total?: DecreaseTotals;
  /** T-0460: on the cash basis, the held-note rule is a conservative reading. */
  waiting_notice?: string | null;
  /** T-0465 (ADR-0140 A12): a lodged BAS's period and its changes since it was recorded. */
  lodged_period?: LodgedPeriod | null;
  /** T-0465: changes of earlier lodged periods this BAS includes. */
  included_changes?: IncludedChange[];
}

/** T-0465: a person's answer to a change of a lodged period. */
export interface LodgedChangeAnswer {
  answer: 'included_later' | 'revised';
  later_from: string | null;
  later_to: string | null;
  statement_id: string | null;
  reason: string;
  answered_by: string | null;
  answered_at: string;
  /** Included in the record of a lodged BAS: it can no longer change. */
  final: boolean;
  later_lodgement_id: string | null;
  /** The named later BAS was recorded without it. */
  left_out: boolean;
}

/** T-0465: a change of a lodged period since its record (an entry or a cash allocation). */
export interface LodgedPeriodChange {
  key: string;
  kind: 'entry' | 'allocation';
  document_entry_id: string;
  entry_no: string | null;
  source_type: string;
  memo: string | null;
  date: string;
  recorded_at: string;
  labels: Record<string, string>;
  /** GST payable (1A less 1B): positive is under-paid on the BAS as lodged. */
  gst: string;
  group: string;
  needs_answer: boolean;
  answer: LodgedChangeAnswer | null;
  /** How often it is dealt with: included by a lodged BAS record, or answered revised. */
  count: number;
  included_in: string[];
}

export interface LodgedPeriod {
  lodgement_id: string;
  labels_from: 'snapshot' | 'statement' | 'none';
  label_form: 'raw' | 'presented' | null;
  labels: Record<string, string> | null;
  /** inputs: by what the record included; time: an older record, the list may show too much. */
  identified_by: 'inputs' | 'time';
  changes: LodgedPeriodChange[];
  gst_change: string;
  revised_matches_today: { statement_id: string } | null;
}

export interface IncludedChange {
  source_lodgement_id: string;
  source_from: string;
  source_to: string;
  key: string;
  date: string;
  labels: Record<string, string>;
  gst: string;
}

/** T-0465: `POST /tax/bas/lodgements/:id/changes/answers`. */
export interface AnswerLodgedChanges {
  company_id: string;
  keys: string[];
  answer: 'included_later' | 'revised';
  later_from?: string;
  later_to?: string;
  statement_id?: string;
  reason: string;
}

/** An earlier decrease still waiting for its adjustment note (T-0460, RQ-0267). */
export interface WaitingDecrease extends MissingAdjustmentNote {
  period_from: string;
  period_to: string;
  /** The day that period was recorded as lodged, or null: no lodgement record covers it. */
  lodged_on: string | null;
  /** Where it is claimed once the note is held: G1 and 1A, or 1B (`ato_adjustment`). */
  claimed_at: 'g1_1a' | '1b';
  /** A note recorded for it that does not count for this BAS. */
  note_no: string | null;
  note_issued_on: string | null;
  /** The customer's legal name (review 1 m3). Optional for older servers. */
  party_name?: string;
  /** The lodgement record that claims it now, recorded after this BAS was lodged (review 1 m1). */
  claimed_now_in?: { from: string; to: string } | null;
  /** T-0464 re-review 5 v1: carried in by LedgerForce once the note is held, or claimed by hand. */
  carry?: 'automatic' | 'by_hand';
}

/** T-0464 re-review 2: an earlier lodged BAS, with the decreases its record claims. */
export interface CorrectionSource {
  lodgement_id: string;
  from: string;
  to: string;
  claimed: { source_type: string; source_id: string; decrease_tax: string }[];
}

/**
 * T-0464 re-review 2 (ADR-0140 A13): GST of an earlier lodged BAS this BAS reported: a difference
 * of its labels (signed: positive is more GST on this BAS) or a double claim paid back.
 */
export type StatementCorrection =
  | { kind: 'labels'; source_lodgement_id: string; amount: string }
  | {
      kind: 'double_claim';
      source_lodgement_id: string;
      source_type: string;
      source_id: string;
      amount: string;
    };

export interface SnapshotDecrease {
  source_type: MissingAdjustmentNote['source_type'];
  source_id: string;
  entry_id: string;
  treatment: 'excluded' | 'claimed_in_period' | 'carried_in';
  decrease_net: string;
  decrease_tax: string;
  /** T-0464 review 1 M3: answered by the preparer. */
  checked?: boolean;
}

/** One version of a lodged BAS record (T-0464, ADR-0140 A10). */
export interface LodgedBasRecordVersion {
  version: number;
  origin: LodgedBasSnapshot['origin'];
  lodged_on: string;
  revised_on: string | null;
  reason: string | null;
  recorded_by: string | null;
  recorded_at: string;
  recorded_on: string;
  superseded: boolean;
  /** T-0464 review 1 M5: the labels this version stored, as presented on the BAS, or null. */
  presented_labels?: Record<string, string> | null;
  label_form?: 'raw' | 'presented' | null;
  lodged_with_ato?: boolean;
  ato_reference?: string | null;
  latest_confirmed?: boolean;
}

/** What a lodged BAS reported (T-0457; T-0464 adds entered records, revisions and corrections). */
export interface LodgedBasSnapshot {
  snapshot_id: string;
  lodgement_id: string;
  origin: 'at_lodgement' | 'preparer_confirmed' | 'entered' | 'revision' | 'correction';
  labels: Record<string, string> | null;
  decreases: SnapshotDecrease[];
  recorded_by: string | null;
  recorded_at: string;
  /** The day it was recorded (company time zone); absent from older responses. */
  recorded_on?: string;
  /** T-0464: the version of the record (0 = stored with the lodgement or confirmation). */
  version?: number;
  lodged_on?: string;
  revised_on?: string | null;
  reason?: string | null;
  /** Every version, oldest first; all but the last are superseded. */
  history?: LodgedBasRecordVersion[];
  /** T-0464 review 1 B1: raw (LedgerForce's preparation) or presented (entered by the preparer). */
  label_form?: 'raw' | 'presented' | null;
  presented_labels?: Record<string, string> | null;
  lodged_with_ato?: boolean;
  ato_reference?: string | null;
  /** T-0464 re-review 2: corrections of earlier BASs; a revision confirmed as the latest. */
  corrections?: (
    | StatementCorrection
    | { kind: 'entry' | 'allocation'; source_lodgement_id: string; source_id: string }
  )[];
  latest_confirmed?: boolean;
}

/** T-0464: a decrease a statement for a lodged BAS can list. */
export interface StatementCandidate {
  source_type: MissingAdjustmentNote['source_type'];
  source_id: string;
  contract_id: string;
  reference: string;
  entry_id: string;
  entry_date: string;
  decrease_net: string;
  decrease_tax: string;
  /** Dated in the BAS's own period, or earlier (carried in). */
  own_period: boolean;
  /** T-0488 DL-1755: its adjustment note number, and whether another decrease shares reference and date. */
  adjustment_note_no?: string | null;
  shares_reference_and_date?: boolean;
}

/** T-0464: `POST /tax/bas/lodgements/:id/statements`. */
export interface RecordStatement {
  company_id: string;
  kind: 'entered' | 'revision' | 'correction';
  reason: string;
  lodged_on?: string;
  revised_on?: string;
  /** As presented on the BAS (the 14 labels of the page); only the labels filled in. */
  labels?: Record<string, string>;
  claimed: { source_type: string; source_id: string }[];
  /** T-0464 review 1 M3: the decreases the preparer checked against the BAS as lodged. */
  checked?: { source_type: string; source_id: string }[];
  /** Revision: confirmed as lodged with the ATO (required), and its ATO reference. */
  lodged_with_ato?: boolean;
  ato_reference?: string;
  /** Re-review 2 R4, revision only: the latest revision the ATO holds. */
  latest_confirmed?: boolean;
  /** Re-review 2 R1/R2: corrections of earlier BASs this BAS reported. */
  corrections?: StatementCorrection[];
}

export interface ConfirmationCandidate extends MissingAdjustmentNote {
  kind: 'own_period' | 'carried_in';
  held_at_lodgement?: boolean;
}

export interface LodgedBasWarning extends DecreaseTotals {
  code:
    | 'LODGED_ATTRIBUTION_DIFFERS'
    | 'LODGEMENT_RECORDED_LATE'
    | 'EARLIER_PERIOD_NOT_LODGED'
    | 'LODGEMENT_NEEDS_CONFIRMATION'
    | 'CARRIED_PAST_UNRECORDED_PERIOD'
    | 'CARRY_ASSUMED_BY_UNCONFIRMED'
    | 'LATER_PERIOD_NOT_RECORDED'
    | 'PERIOD_OVERLAPS_LODGEMENT'
    | 'STORED_CLAIM_AFTER_LODGEMENT_DAY'
    // T-0464 review 1 (ADR-0140 A11).
    | 'CLAIMED_IN_ANOTHER_BAS'
    | 'DECREASE_CLAIMED_TWICE'
    | 'STATEMENT_LABELS_DIFFER'
    | 'REVISIONS_OUT_OF_ORDER'
    // T-0464 re-review 3 (ADR-0140 A13), headings re-review 4 u2.
    | 'DECREASE_CLAIM_COUNT'
    | 'LABEL_CORRECTION_UNCHECKED'
    | 'STATEMENT_LABELS_INCOMPLETE'
    // T-0465 (ADR-0140 A12, DL-1798).
    | 'LODGED_PERIOD_CHANGED';
  message: string;
  from: string | null;
  to: string | null;
  decreases: MissingAdjustmentNote[];
  /** Periods without a lodgement record the warning is about (ADR-0140 A5). */
  periods?: { from: string; to: string }[];
}

export interface ConfirmLodgement {
  company_id: string;
  claimed: { source_type: string; source_id: string }[];
}

export interface CarriedDecrease extends MissingAdjustmentNote {
  source_from: string;
  source_to: string;
  source_lodged_on: string;
}

export interface MovedDecrease extends MissingAdjustmentNote {
  direction: 'excluded' | 'carried_in';
  source_from: string | null;
  source_to: string | null;
}

/** GST collected control movement reconciled to the reported 1A (T-0427 AC-4). */
export interface GstReconciliation {
  gst_control: string;
  excluded_tax: string;
  carried_in_tax: string;
  control_after_moves: string;
  reported_1a: string;
  /** GST-ADJ decreases of GST collected reported at 1B (T-0456); absent from older responses. */
  adjustment_1b?: string;
  /** T-0465: GST of changes of earlier lodged periods included; of this period since its record. */
  included_changes_tax?: string;
  changes_since_lodgement?: string;
  unexplained: string;
  moved: MovedDecrease[];
}

export interface RecordLodgement {
  company_id: string;
  from: string;
  to: string;
  lodged_on: string;
  reference?: string;
}

export interface RangeQuery {
  from?: string | null | undefined;
  to: string;
}

export interface GlDetailQuery extends RangeQuery {
  accountId?: string | undefined;
  partyId?: string | undefined;
}

export interface ReportsClient {
  companies(): Promise<ReportCompany[]>;
  trialBalance(companyId: string, q: RangeQuery): Promise<TrialBalance>;
  profitAndLoss(companyId: string, q: { from: string; to: string }): Promise<ProfitAndLoss>;
  balanceSheet(companyId: string, asAt: string): Promise<BalanceSheet>;
  glDetail(companyId: string, q: GlDetailQuery): Promise<GlDetail>;
  agedReceivables(companyId: string, asOf: string): Promise<Aged>;
  agedPayables(companyId: string, asOf: string): Promise<Aged>;
  basDefaultPeriod(companyId: string): Promise<BasDefaultPeriod>;
  basOldestUnrecordedPeriod(companyId: string): Promise<BasOldestUnrecordedPeriod>;
  basPreparation(companyId: string, q: { from: string; to: string }): Promise<BasPreparation>;
  recordLodgement(body: RecordLodgement, idempotencyKey: string): Promise<BasLodgement>;
  confirmLodgement(
    lodgementId: string,
    body: ConfirmLodgement,
    idempotencyKey: string,
  ): Promise<LodgedBasSnapshot>;
  /** T-0464: a new version of a lodged BAS record. */
  recordStatement(
    lodgementId: string,
    body: RecordStatement,
    idempotencyKey: string,
  ): Promise<LodgedBasSnapshot>;
  /** T-0465: answer changes of a lodged period. */
  answerLodgedChanges(
    lodgementId: string,
    body: AnswerLodgedChanges,
    idempotencyKey: string,
  ): Promise<{ lodgement_id: string; keys: string[]; replayed: boolean }>;
}

/** `?company_id=…&from=…` in the given order, leaving out empty values. */
export function query(pairs: [string, string | null | undefined][]): string {
  const p = new URLSearchParams();
  for (const [k, v] of pairs) if (v) p.append(k, v);
  return `?${p.toString()}`;
}

export function createReportsClient(env: Pick<AppEnv, 'apiBase' | 'fetch'>): ReportsClient {
  async function post<T>(path: string, body: unknown, key: string): Promise<T> {
    const res = await env.fetch(`${env.apiBase}${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'idempotency-key': key,
      },
      body: JSON.stringify(body),
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new AdminApiError(res.status, data);
    return data as T;
  }
  async function get<T>(path: string): Promise<T> {
    const res = await env.fetch(`${env.apiBase}${path}`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new AdminApiError(res.status, data);
    return data as T;
  }
  return {
    companies: () => get('/companies'),
    trialBalance: (co, q) =>
      get(
        `/gl/trial-balance${query([
          ['company_id', co],
          ['from', q.from],
          ['to', q.to],
        ])}`,
      ),
    profitAndLoss: (co, q) =>
      get(
        `/gl/profit-and-loss${query([
          ['company_id', co],
          ['from', q.from],
          ['to', q.to],
        ])}`,
      ),
    balanceSheet: (co, asAt) =>
      get(
        `/gl/balance-sheet${query([
          ['company_id', co],
          ['as_at', asAt],
        ])}`,
      ),
    glDetail: (co, q) =>
      get(
        `/gl/detail${query([
          ['company_id', co],
          ['from', q.from],
          ['to', q.to],
          ['account_id', q.accountId],
          ['party_id', q.partyId],
        ])}`,
      ),
    agedReceivables: (co, asOf) =>
      get(
        `/ar/aged-receivables${query([
          ['company_id', co],
          ['as_of', asOf],
        ])}`,
      ),
    agedPayables: (co, asOf) =>
      get(
        `/ap/aged-payables${query([
          ['company_id', co],
          ['as_of', asOf],
        ])}`,
      ),
    basDefaultPeriod: (co) => get(`/tax/bas/default-period${query([['company_id', co]])}`),
    basOldestUnrecordedPeriod: (co) =>
      get(`/tax/bas/oldest-unrecorded-period${query([['company_id', co]])}`),
    basPreparation: (co, q) =>
      get(
        `/tax/bas/single-supply${query([
          ['company_id', co],
          ['from', q.from],
          ['to', q.to],
        ])}`,
      ),
    recordLodgement: (body, key) => post('/tax/bas/lodgements', body, key),
    confirmLodgement: (lodgementId, body, key) =>
      post(`/tax/bas/lodgements/${encodeURIComponent(lodgementId)}/confirmation`, body, key),
    recordStatement: (lodgementId, body, key) =>
      post(`/tax/bas/lodgements/${encodeURIComponent(lodgementId)}/statements`, body, key),
    answerLodgedChanges: (lodgementId, body, key) =>
      post(`/tax/bas/lodgements/${encodeURIComponent(lodgementId)}/changes/answers`, body, key),
  };
}
