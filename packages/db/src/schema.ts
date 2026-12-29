/**
 * Kysely table types for the platform schema (migrations 0001–0014). Keep in step with
 * packages/db/migrations; the db tests exercise every table through these types.
 */
import type { ColumnType, Generated, Insertable, Selectable } from 'kysely';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** tenant_id defaults to current_setting('app.tenant_id') — optional on insert, never updated. */
type TenantId = ColumnType<string, string | undefined, never>;
/** A column of a view: selectable, never inserted or updated. */
type ReadOnly<T> = ColumnType<T, never, never>;

export interface TenantTable {
  id: Generated<string>;
  name: string;
  status: Generated<'active' | 'suspended' | 'closed'>;
  /** Login URL segment /t/<slug>/ (migration 0014, ADR-0016); NULL = no login URL. */
  slug: string | null;
  created_at: Timestamp;
}

export interface CompanyTable {
  id: Generated<string>;
  tenant_id: TenantId;
  name: string;
  legal_name: string | null;
  abn: string | null;
  base_currency: string;
  status: Generated<'active' | 'archived'>;
  created_at: Timestamp;
  /** Migration 0032 (T-0118, postings.md Q8): GST rounding rule. */
  tax_rounding: Generated<'total_invoice' | 'per_line_2dp'>;
}

/** Migration platform_company_limit (T-0516, ADR-0150): lf_app SELECT only; no row = 1. */
export interface TenantCompanyLimitTable {
  tenant_id: TenantId;
  max_companies: number;
  set_at: Generated<Date>;
}

/** Migration platform_company_limit (T-0516, ADR-0150): replay record of POST /companies. */
export interface CompanyCreationTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  idempotency_key: string;
  /** Hex SHA-256 of the answers. */
  request_hash: string;
  created_by: string;
  created_at: Generated<Date>;
}

/** Migration 0032 (T-0118): tax code per company, effective-dated; a rate change is a new row. */
export interface TaxCodeTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  code: string;
  name: string;
  kind:
    'taxable' | 'gst_free' | 'input_taxed' | 'bas_excluded' | 'import' | 'capital' | 'adjustment';
  /** NUMERIC(18,8) text, a fraction ("0.10000000"). */
  rate: string;
  /** Inclusive range; written as YYYY-MM-DD, read as Date (pg date). */
  effective_from: ColumnType<Date, string, never>;
  effective_to: ColumnType<Date | null, string | null | undefined, string | null>;
  sales_labels: Generated<string[]>;
  purchase_labels: Generated<string[]>;
  /** NULL = the company's GST_COLLECTED / GST_PAID system role. */
  collected_account_id: string | null;
  paid_account_id: string | null;
  verify: Generated<boolean>;
  status: Generated<'active' | 'inactive'>;
  created_at: Timestamp;
}

export interface AppUserTable {
  id: Generated<string>;
  tenant_id: TenantId;
  email: string;
  display_name: string;
  idp_subject: string | null;
  idp_issuer: string | null;
  status: Generated<'invited' | 'active' | 'disabled'>;
  /** Bumped to revoke every session of the user (ADR-0016). */
  session_epoch: Generated<number>;
  created_at: Timestamp;
  /** Migration 0022 (ADR-0027): joiner — who invited the user; NULL = provisioning. */
  invited_by: string | null;
  /** Migration 0022 (ADR-0027): leaver — set by the database when the status becomes disabled. */
  disabled_at: ColumnType<Date | null, never, never>;
  disabled_by: string | null;
  disable_reason: string | null;
  /** Active user who inherits the leaver's pending approvals (app.approval_assignee). */
  successor_user_id: string | null;
}

/** Personal API token (migration 0022, ADR-0027). Only the SHA-256 of the secret is stored. */
export interface ApiTokenTable {
  id: Generated<string>;
  tenant_id: TenantId;
  user_id: string;
  name: string;
  /** Permission ids; effective permissions = scopes ∩ the owner's current role permissions. */
  scopes: string[];
  secret_sha256: string;
  /** The database clock (trigger), whatever is sent. */
  created_at: Timestamp;
  expires_at: Timestamp;
  last_used_at: Timestamp | null;
  revoked_at: Timestamp | null;
  revoked_by: string | null;
  revoke_reason: string | null;
}

export interface SessionTable {
  id: Generated<string>;
  tenant_id: TenantId;
  user_id: string;
  secret_sha256: string;
  created_at: Timestamp;
  last_seen_at: Timestamp;
  absolute_expires_at: Timestamp;
  idle_timeout_seconds: number;
  user_session_epoch: number;
  amr: Generated<string[]>;
  acr: string | null;
  /** Migration 0019 (ADR-0025): last active IdP authentication; NULL = never fresh. */
  auth_time: Timestamp | null;
  revoked_at: Timestamp | null;
  revoke_reason: string | null;
}

/** OIDC pre-auth record (migration 0014, ADR-0016): 10 minutes, single use. */
export interface AuthRequestTable {
  id: Generated<string>;
  tenant_id: TenantId;
  state: string;
  nonce: string;
  code_verifier: string;
  created_at: Timestamp;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  /** Migration 0019 (ADR-0025): set for a step-up of that session; NULL for a login. */
  session_id: string | null;
  max_age_seconds: number | null;
  return_to: string | null;
}

/** Role grant (migration 0016, ADR-0023). Never deleted: revoked once by setting revoked_at. */
export interface UserRoleTable {
  id: Generated<string>;
  tenant_id: TenantId;
  user_id: string;
  role: string;
  granted_at: Timestamp;
  granted_by: string | null;
  revoked_at: Timestamp | null;
  revoked_by: string | null;
  revoke_reason: string | null;
}

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

/** Chart of accounts (migration 0005, design §3.2). Never deleted: archive instead. */
export interface AccountTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  code: string;
  name: string;
  type: AccountType;
  subtype: string;
  normal_balance: 'debit' | 'credit';
  currency: string | null;
  postable: Generated<boolean>;
  is_control: Generated<boolean>;
  status: Generated<'active' | 'archived'>;
  default_tax_code: string | null;
  required_dimensions: Generated<string[]>;
  created_at: Timestamp;
}

/** System role → account per company (migration 0005). Guarded by triggers; never deleted. */
export interface AccountSystemRoleTable {
  tenant_id: TenantId;
  company_id: string;
  role: string;
  account_id: string;
  bound_at: Timestamp;
}

/**
 * Period-end system role → account per company (migration 0062, ADR-0061): same shape and
 * guards as app.account_system_role, for the roles app.system_role_is_extended() accepts.
 */
export type AccountSystemRoleExtTable = AccountSystemRoleTable;

/**
 * Every system role binding, core (0005) and period-end (0062): security_invoker view, read-only.
 * Readers that resolve any role use this instead of either table (ADR-0061).
 */
export interface AccountRoleBindingView {
  tenant_id: ReadOnly<string>;
  company_id: ReadOnly<string>;
  role: ReadOnly<string>;
  account_id: ReadOnly<string>;
  bound_at: ReadOnly<Date>;
}

/** Analysis dimension (migration 0006). code, company and primary_slot are immutable. */
export interface DimensionTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  code: string;
  name: string;
  primary_slot: 1 | 2 | null;
  status: Generated<'active' | 'archived'>;
  created_at: Timestamp;
}

export interface DimensionValueTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  dimension_id: string;
  code: string;
  name: string;
  status: Generated<'active' | 'archived'>;
  created_at: Timestamp;
}

/**
 * Deduplicated dimension combination (migration 0006). INSERT/SELECT only for lf_app; the trigger
 * overwrites dimension_ids, hash and the primary columns, so callers supply company_id and value_ids.
 */
export interface DimensionSetTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  value_ids: Generated<string[]>;
  dimension_ids: Generated<string[]>;
  /** Computed by trigger; any supplied value is replaced. */
  hash: ColumnType<string, string | undefined, never>;
  primary1_value_id: string | null;
  primary2_value_id: string | null;
  created_at: Timestamp;
}

/** NUMERIC as returned by pg (string) and accepted on insert as a decimal string (ADR-0005). */
type Numeric = ColumnType<string, string, string>;

/** Journal header (migration 0007). Ledger table: SELECT/INSERT only, written by packages/ledger. */
export interface JournalEntryTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  entry_no: string | null;
  entry_date: ColumnType<Date, Date | string, Date | string>;
  period_id: string | null;
  source_type: string;
  source_id: string | null;
  status: 'draft' | 'posted' | 'reversed';
  reversal_of_id: string | null;
  idempotency_key: string;
  memo: string | null;
  created_by: string | null;
  approved_by: string | null;
  created_at: Timestamp;
  posted_at: Timestamp | null;
  /** Hash-chain fields (migration 0009): written only by the database at commit. */
  chain_seq: ColumnType<string | null, null | undefined, never>;
  prev_hash: ColumnType<string | null, null | undefined, never>;
  hash: ColumnType<string | null, null | undefined, never>;
}

/** Tip of a company's hash chain (migration 0009). SELECT only for lf_app. */
export interface JournalChainHeadTable {
  tenant_id: TenantId;
  company_id: string;
  last_seq: ColumnType<string, never, never>;
  last_hash: ColumnType<string | null, never, never>;
  last_entry_id: ColumnType<string | null, never, never>;
  updated_at: ColumnType<Date, never, never>;
}

/**
 * Posted totals per company/account/period/dimension set/currency (migration 0023, T-0027).
 * Maintained by the database from journal_line; SELECT only for lf_app.
 */
export interface AccountBalanceTable {
  tenant_id: ColumnType<string, never, never>;
  company_id: ColumnType<string, never, never>;
  account_id: ColumnType<string, never, never>;
  period_id: ColumnType<string, never, never>;
  dimension_set_id: ColumnType<string, never, never>;
  currency: ColumnType<string, never, never>;
  debit_total: ColumnType<string, never, never>;
  credit_total: ColumnType<string, never, never>;
  txn_debit_total: ColumnType<string, never, never>;
  txn_credit_total: ColumnType<string, never, never>;
  updated_at: ColumnType<Date, never, never>;
}

/**
 * AR/AP open item (migration 0028, T-0028): one per journal line on an AR_CONTROL/AP_CONTROL
 * account. The writer gives company, entry, line and optionally due date; the database fills
 * the rest from the line. Amounts signed like the GL (debit +). SELECT/INSERT for lf_app.
 */
export interface SubledgerEntryTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  entry_id: string;
  line_no: number;
  due_date: ColumnType<string, string | null | undefined, never>;
  control_role: ColumnType<'AR_CONTROL' | 'AP_CONTROL', never, never>;
  account_id: ColumnType<string, never, never>;
  party_id: ColumnType<string | null, never, never>;
  source_type: ColumnType<string, never, never>;
  document_id: ColumnType<string | null, never, never>;
  document_date: ColumnType<string, never, never>;
  currency: ColumnType<string, never, never>;
  original_amount: ColumnType<string, never, never>;
  open_amount: ColumnType<string, never, never>;
  base_original_amount: ColumnType<string, never, never>;
  base_open_amount: ColumnType<string, never, never>;
  created_at: ColumnType<Date, never, never>;
}

/**
 * Allocation between two open items (migration 0028, T-0028). Append-only; the database
 * computes currency, base releases and fx_difference and maintains the items' open amounts.
 */
export interface AllocationTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  from_entry_id: string;
  to_entry_id: string;
  amount: string;
  currency: ColumnType<string, never, never>;
  from_base_amount: ColumnType<string, never, never>;
  to_base_amount: ColumnType<string, never, never>;
  fx_difference: ColumnType<string, never, never>;
  allocation_date: string;
  reversal_of_id: ColumnType<string | null, string | null | undefined, never>;
  idempotency_key: string;
  memo: ColumnType<string | null, string | null | undefined, never>;
  created_by: ColumnType<string | null, string | null | undefined, never>;
  created_at: ColumnType<Date, never, never>;
}

/** Journal line in base currency (migration 0007): exactly one of debit/credit > 0. */
export interface JournalLineTable {
  tenant_id: TenantId;
  company_id: string;
  entry_id: string;
  line_no: number;
  account_id: string;
  debit: ColumnType<string, string | undefined, string>;
  credit: ColumnType<string, string | undefined, string>;
  txn_currency: string;
  txn_amount: Numeric;
  fx_rate: Numeric;
  tax_code_id: string | null;
  tax_amount: Numeric | null;
  dimension_set_id: string;
  party_id: string | null;
  memo: string | null;
}

/** Gapless per-company document counter (migration 0010). Advance via app.next_document_number(). */
export interface NumberSeriesTable {
  tenant_id: TenantId;
  company_id: string;
  code: string;
  prefix: Generated<string>;
  pad_width: Generated<number>;
  /** bigint as a decimal string. */
  next_value: ColumnType<string, string | undefined, string>;
  status: Generated<'active' | 'archived'>;
  created_at: Timestamp;
}

/** Party (migration 0011, design §4.2). Company-scoped; archive, never delete. */
export interface PartyTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  legal_name: string;
  trading_name: string | null;
  abn: string | null;
  tax_id: string | null;
  tax_status: string | null;
  currency: string | null;
  credit_limit: string | null;
  default_dimension_set_id: string | null;
  delivery_preference: Generated<'email' | 'peppol' | 'post'>;
  /** 18-character form only. */
  salesforce_account_id: string | null;
  status: Generated<'active' | 'archived'>;
  created_at: Timestamp;
  /** Migration 0033 (T-0038): posting profiles when the party buys / sells to us. */
  customer_profile_id: Generated<string | null>;
  supplier_profile_id: Generated<string | null>;
  /** Migration 0127 (T-0538): Idempotency-Key of POST /suppliers; null otherwise. */
  creation_key: ColumnType<string | null, string | null | undefined, never>;
  /** Migration 0127 (T-0538, DL-1865): why a second party shares an ABN already recorded. */
  same_abn_reason: ColumnType<string | null, string | null | undefined, string | null>;
}

/** Migration 0033 (T-0038, design §4.4): who — control account and default tax code. */
export interface PartyPostingProfileTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  code: string;
  name: string;
  kind: 'customer' | 'supplier';
  control_account_id: string;
  default_tax_code: string;
  status: Generated<'active' | 'archived'>;
  created_at: Timestamp;
}

/** Migration 0033 (T-0038, design §4.4): what — revenue, expense, COGS, discount accounts. */
export interface ProductPostingProfileTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  code: string;
  name: string;
  revenue_account_id: string;
  expense_account_id: string | null;
  cogs_account_id: string | null;
  discount_account_id: string | null;
  default_tax_code: string;
  status: Generated<'active' | 'archived'>;
  created_at: Timestamp;
}

/** Migration 0033 (T-0038): a sellable item. */
export interface ProductTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  sku: string;
  name: string;
  description: string | null;
  product_profile_id: string;
  /** NUMERIC(19,4) text. */
  unit_price: string | null;
  currency: string | null;
  tax_code: string | null;
  /** 18-character form only. */
  salesforce_product2_id: string | null;
  status: Generated<'active' | 'archived'>;
  created_at: Timestamp;
}

/** Migration 0035 (T-0040): sales invoice; frozen once posted. */
/** Migration 0061 (T-0078): a completed month-end close checklist step (UC-10). Insert-only. */
export interface CloseChecklistStepTable {
  tenant_id: TenantId;
  company_id: string;
  period_id: string;
  step: 'ar_lock' | 'ap_lock' | 'bank_recs' | 'accruals' | 'tb_review' | 'soft_close' | 'hard_lock';
  completed_by: string;
  completed_at: Timestamp;
  period_status: 'open' | 'ar_locked' | 'ap_locked' | 'soft_closed' | 'hard_locked';
  detail: ColumnType<unknown, string | undefined, never>;
}

/**
 * Migration 0065 (T-0123, ADR-0067): setup wizard completion record per company and step (1–10).
 * Written once (ON CONFLICT DO NOTHING); 'no_history' only for step 9, with a reason.
 */
export interface SetupWizardStepTable {
  tenant_id: TenantId;
  company_id: string;
  step: number;
  outcome: 'validated' | 'no_history';
  reason: string | null;
  completed_by: string | null;
  completed_at: Timestamp;
}

/** Migration 0059 (T-0068): overdue reminder steps per company (UC-04). Steps are disabled, never deleted. */
export interface ArReminderScheduleTable {
  tenant_id: TenantId;
  company_id: string;
  step: number;
  days_overdue: number;
  enabled: Generated<boolean>;
  created_at: Timestamp;
}

/** Migration 0059 (T-0068): overdue reminder log, one row per invoice and step. Insert-only. */
export interface ArReminderTable {
  tenant_id: TenantId;
  company_id: string;
  invoice_id: string;
  step: number;
  run_date: ColumnType<Date, string, never>;
  days_overdue: number;
  amount_due: string;
  created_at: Timestamp;
}

/** Migration 0063 (T-0129): per-party reminder pause, insert-only history; latest row wins. */
export interface ArReminderPauseTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  paused: boolean;
  reason: string;
  set_by: string;
  set_at: Timestamp;
  idempotency_key: string;
}

export interface SalesInvoiceTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  status: Generated<'draft' | 'posted' | 'void'>;
  invoice_no: string | null;
  issue_date: ColumnType<Date, string, string>;
  due_date: ColumnType<Date, string, string>;
  pricing: Generated<'exclusive' | 'inclusive'>;
  currency: string;
  reference: string | null;
  source_key: string | null;
  net_total: string | null;
  tax_total: string | null;
  gross_total: string | null;
  warnings: ColumnType<unknown, string | undefined, string>;
  created_by: string | null;
  approved_by: string | null;
  approved_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  entry_id: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  /** Migration 0036 (T-0041). */
  billing_format_id: Generated<string | null>;
  /** Migration 0042 (T-0047): deposit invoices credit CUSTOMER_PREPAYMENTS. */
  kind: Generated<'standard' | 'deposit'>;
  /** Migration 0051 (T-0074): the Salesforce Opportunity this invoice bills. */
  salesforce_opportunity_id: Generated<string | null>;
  /** Migration 0052 (T-0069): document note, e.g. the lock-date policy moved the date. */
  note: Generated<string | null>;
}

/** Migration 0042 (T-0047): prepayment received before an invoice (GP-020). */
export interface CustomerPrepaymentTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  receipt_date: ColumnType<Date, string, never>;
  supply_type: 'progressive_periodic' | 'unknown_total' | 'gst_free' | 'security_deposit';
  gross: string;
  net: string;
  tax: string;
  tax_code_id: string | null;
  account_id: string;
  idempotency_key: string;
  entry_id: string;
  created_by: string | null;
  created_at: Timestamp;
}

export interface PrepaymentApplicationTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  prepayment_id: string;
  invoice_id: string;
  application_date: ColumnType<Date, string, never>;
  net: string;
  tax: string;
  entry_id: string;
  created_at: Timestamp;
}

/** Migration 0076 (T-0203, ADR-0089): a single supply with a known total. Immutable. */
export interface SingleSupplyContractTable {
  id: ColumnType<string, string | undefined, never>;
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  reference: string;
  contract_date: ColumnType<Date, string, never>;
  /** NUMERIC(19,4) text, whole cents, > 0. */
  known_net: string;
  tax_code_id: string;
  gst_basis: 'cash' | 'accrual';
  dimension_value_id: string;
  confirmed_by: string;
  confirmed_at: Timestamp;
  idempotency_key: string;
}

/** Migration 0076: the one accruals attribution of a contract's whole GST (GP-040a). */
export interface SingleSupplyAttributionTable {
  tenant_id: TenantId;
  company_id: string;
  contract_id: string;
  attribution_date: ColumnType<Date, string, never>;
  attributed_tax: string;
  entry_id: string;
  created_at: Timestamp;
}

/** Migration 0076: a receipt on a single-supply contract (GP-040a/b, GP-020 on cash). */
export interface SingleSupplyReceiptTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  contract_id: string;
  receipt_date: ColumnType<Date, string, never>;
  gross: string;
  net: string;
  tax: string;
  account_id: string;
  entry_id: string;
  idempotency_key: string;
  created_by: string | null;
  created_at: Timestamp;
}

/** Migration 0076: finalised / cancelled successor row of a contract; none = open. */
export interface SingleSupplyContractStatusTable {
  tenant_id: TenantId;
  company_id: string;
  contract_id: string;
  status: 'finalised' | 'cancelled';
  status_date: ColumnType<Date, string, never>;
  entry_id: string | null;
  set_by: string | null;
  set_at: Timestamp;
}

/** Migration 0078 (T-0204): the final tax invoice of a single-supply contract (GP-045). */
export interface SingleSupplyFinalisationTable {
  tenant_id: TenantId;
  company_id: string;
  contract_id: string;
  invoice_id: string;
  entry_id: string;
  invoice_date: ColumnType<Date, string, never>;
  final_net: Numeric;
  price_change_net: Numeric;
  price_change_tax: Numeric;
  variation_date: ColumnType<Date | null, string | null | undefined, never>;
  variation_reason: string | null;
  idempotency_key: string;
  created_by: string | null;
  created_at: Timestamp;
}

export interface SingleSupplyCancellationTable {
  tenant_id: TenantId;
  company_id: string;
  contract_id: string;
  cancel_date: ColumnType<Date, string, never>;
  refund_decision: 'agreed' | 'undecided';
  reason: string;
  entry_id: string | null;
  decrease_net: Numeric;
  decrease_tax: Numeric;
  idempotency_key: string;
  created_by: string | null;
  created_at: Timestamp;
}

/** A BAS period recorded as lodged (migration 0109, T-0419, ADR-0140 A2); immutable. */
export interface BasLodgementTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  period_from: ColumnType<Date, string, never>;
  period_to: ColumnType<Date, string, never>;
  lodged_on: ColumnType<Date, string, never>;
  reference: string | null;
  recorded_by: string | null;
  created_at: Timestamp;
  /** T-0499 review 4 (DL-1837): the basis the BAS was made on, set by the database at recording. */
  gst_basis: ColumnType<'cash' | 'accrual' | null, never, never>;
}

/** What a lodged BAS reported (migration 0116, T-0457, ADR-0140 A4); immutable. */
export interface BasLodgementSnapshotTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  lodgement_id: string;
  origin: 'at_lodgement' | 'preparer_confirmed';
  recorded_by: string | null;
  created_at: Timestamp;
  /** Rows the snapshot declares; checked at commit, none can be added later (migration 0117). */
  label_count: Generated<number>;
  decrease_count: Generated<number>;
}

/** Reported labels of an at_lodgement snapshot (migration 0116, T-0457); immutable. */
export interface BasLodgementSnapshotLabelTable {
  tenant_id: TenantId;
  snapshot_id: string;
  label: string;
  amount: string;
}

/** Decreases a lodged BAS left out, claimed in period or carried in (migration 0116); immutable. */
export interface BasLodgementSnapshotDecreaseTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  snapshot_id: string;
  treatment: 'excluded' | 'claimed_in_period' | 'carried_in';
  source_type: string;
  source_id: string;
  entry_id: string;
  decrease_net: string;
  decrease_tax: string;
}

/** A version of a lodged BAS record (migration ar_bas_lodgement_statement, T-0464, ADR-0140 A10); immutable. */
export interface BasLodgementStatementTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  lodgement_id: string;
  version: number;
  kind: 'entered' | 'revision' | 'correction' | 'at_lodgement' | 'preparer_confirmed';
  lodged_on: string;
  revised_on: string | null;
  reason: string | null;
  label_count: Generated<number>;
  decrease_count: Generated<number>;
  /** Review 1 B1: 'presented' for statements, 'raw' for the recording kinds. */
  label_form: Generated<'raw' | 'presented'>;
  lodged_with_ato: Generated<boolean>;
  ato_reference: string | null;
  /** Re-review 2 R4: the preparer checked this revision is the latest the ATO holds. */
  latest_confirmed: Generated<boolean>;
  /** Re-review 2: the included corrections this statement declares. */
  correction_count: Generated<number>;
  recorded_by: string | null;
  created_at: Timestamp;
}

/**
 * GST of an earlier lodged BAS a later BAS record version paid back or corrected (migration ar_bas_lodgement_statement,
 * T-0464 re-review 2, ADR-0140 A13); immutable.
 */
export interface BasLodgementIncludedCorrectionTable {
  tenant_id: TenantId;
  company_id: string;
  lodgement_id: string;
  record_id: string;
  source_lodgement_id: string;
  item_key: string;
  amount: string | null;
}

/** Labels of a lodgement statement (migration ar_bas_lodgement_statement); immutable. */
export interface BasLodgementStatementLabelTable {
  tenant_id: TenantId;
  statement_id: string;
  label: string;
  amount: string;
}

/** Decreases of a lodgement statement (migration ar_bas_lodgement_statement); immutable. */
export interface BasLodgementStatementDecreaseTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  statement_id: string;
  treatment: 'excluded' | 'claimed_in_period' | 'carried_in';
  source_type: string;
  source_id: string;
  entry_id: string;
  decrease_net: string;
  decrease_tax: string;
  /** Review 1 M3: the preparer answered for this decrease. */
  checked: Generated<boolean>;
}

/** Adjustment note issued for a decreasing adjustment (migration 0104, T-0293, ADR-0140); immutable. */
export interface AdjustmentNoteTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  adjustment_note_no: string;
  issue_date: ColumnType<Date, string, never>;
  source_type:
    | 'single_supply_cancellation'
    | 'single_supply_refund'
    | 'single_supply_final_invoice'
    | 'single_supply_variation';
  source_id: string;
  source_date: ColumnType<Date, string, never>;
  contract_id: string;
  party_id: string;
  entry_id: string;
  reason: string;
  decrease_net: string;
  decrease_tax: string;
  decrease_gross: string;
  adjusts: string;
  issued_by: string | null;
  created_at: Timestamp;
}

export interface SingleSupplyRefundTable {
  tenant_id: TenantId;
  company_id: string;
  contract_id: string;
  refund_date: ColumnType<Date, string, never>;
  gross: Numeric;
  net: Numeric;
  tax: Numeric;
  account_id: string;
  entry_id: string;
  reason: string;
  created_by: string;
  approved_by: string;
  idempotency_key: string;
  created_at: Timestamp;
}

export interface SingleSupplyReceiptReversalTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  contract_id: string;
  receipt_id: string;
  reversal_date: ColumnType<Date, string, never>;
  reason: string;
  reversed_entry_id: string;
  entry_id: string;
  unattributes: boolean;
  bas_treatment: 'same_period' | 'error_correction';
  bas_period_start: ColumnType<Date, string, never>;
  bas_period_end: ColumnType<Date, string, never>;
  idempotency_key: string;
  created_by: string | null;
  created_at: Timestamp;
}

export interface SingleSupplyAttributionRenewalTable {
  tenant_id: TenantId;
  company_id: string;
  contract_id: string;
  after_reversal_id: string;
  attribution_date: ColumnType<Date, string, never>;
  attributed_tax: Numeric;
  entry_id: string;
  created_at: Timestamp;
}

/** T-0232 (0093, ADR-0125): a contract variation dated at agreement (GP-057). Immutable. */
export interface SingleSupplyVariationTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  contract_id: string;
  variation_date: ColumnType<Date, string, never>;
  varied_net: Numeric;
  change_net: Numeric;
  change_tax: Numeric;
  entry_id: string | null;
  reason: string;
  idempotency_key: string;
  created_by: string | null;
  created_at: Timestamp;
}

export interface SalesInvoiceDepositTable {
  tenant_id: TenantId;
  company_id: string;
  invoice_id: string;
  deposit_invoice_id: string;
  net: string;
  tax: string;
  tax_code_id: string | null;
}

/** Migration 0038 (T-0043): billable line, pending until a batch invoices it. */
export interface BillingLineTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  product_id: string | null;
  product_profile_id: string;
  description: string;
  quantity: string;
  unit_price: string;
  tax_code: string | null;
  bill_date: ColumnType<Date, string, string>;
  source_ref: string | null;
  status: Generated<'pending' | 'invoiced' | 'cancelled'>;
  invoice_id: string | null;
  created_at: Timestamp;
}

export interface BillingBatchTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  period_from: ColumnType<Date, string, never>;
  period_to: ColumnType<Date, string, never>;
  issue_date: ColumnType<Date, string, never>;
  billing_format: Generated<string>;
  status: Generated<'preview' | 'approved' | 'posted' | 'cancelled'>;
  idempotency_key: string;
  invoice_count: number;
  ready_count: number;
  net_total: string;
  tax_total: string;
  gross_total: string;
  created_by: string | null;
  created_at: Timestamp;
  /** Migration 0039 (T-0044). */
  approved_by: Generated<string | null>;
  approved_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

export interface BillingBatchItemTable {
  tenant_id: TenantId;
  company_id: string;
  batch_id: string;
  item_no: number;
  party_id: string;
  line_ids: string[];
  net: string | null;
  tax: string | null;
  gross: string | null;
  warnings: ColumnType<unknown, string | undefined, string>;
  status: Generated<'preview' | 'posted' | 'failed'>;
  invoice_id: string | null;
  /** Migration 0039 (T-0044): the exception list. */
  failure_code: Generated<string | null>;
  failure_message: Generated<string | null>;
  attempts: Generated<number>;
}

/** Migration 0037 (T-0042, ADR-0046): sent document emails, deduped per document. */
export interface EmailDeliveryTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  purpose: 'invoice' | 'statement' | 'reminder' | 'remittance';
  dedupe_key: string;
  to_addrs: string[];
  cc_addrs: Generated<string[]>;
  subject: string;
  message_id: string | null;
  sent_at: Timestamp;
}

/**
 * Migration 0075 (T-0197, ADR-0092): one row per attempt to email a security notice. Append-only;
 * exactly one notice id is set, matching notice_kind; at most one 'sent' row per notice.
 */
export interface SecurityNoticeDeliveryTable {
  id: Generated<string>;
  tenant_id: TenantId;
  notice_kind: 'remittance_account_changed' | 'bank_details_changed';
  remittance_notice_id: string | null;
  bank_detail_notice_id: string | null;
  attempt: number;
  outcome: 'sent' | 'failed';
  to_addr: string;
  subject: string;
  message_id: string | null;
  error_name: string | null;
  error_code: string | null;
  smtp_code: number | null;
  error_message: string | null;
  next_attempt_at: Date | null;
  attempted_at: Timestamp;
}

/**
 * Migration 0080 (T-0209, ADR-0097): an administrator released the latest failed attempt of a
 * security notice for an immediate retry. Append-only; one row per released attempt.
 */
export interface SecurityNoticeRetryTable {
  id: Generated<string>;
  tenant_id: TenantId;
  notice_kind: 'remittance_account_changed' | 'bank_details_changed';
  remittance_notice_id: string | null;
  bank_detail_notice_id: string | null;
  after_attempt: number;
  requested_by: string;
  requested_at: Timestamp;
}

/** Migration 0094 (T-0289, ADR-0129): how a no-recipient security notice was confirmed. */
export interface SecurityNoticeAcknowledgementTable {
  id: Generated<string>;
  tenant_id: TenantId;
  notice_kind: 'remittance_account_changed' | 'bank_details_changed';
  remittance_notice_id: string | null;
  bank_detail_notice_id: string | null;
  note: string;
  acknowledged_by: string;
  acknowledged_at: Timestamp;
}

/** Migration 0049 (T-0073, RQ-0115): Stripe Payment Link per invoice and amount due. */
export interface StripePaymentLinkTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  invoice_id: string;
  amount_due: Numeric;
  currency: string;
  stripe_id: string;
  url: string;
  livemode: boolean;
  idempotency_key: string;
  status: Generated<'active' | 'deactivated'>;
  created_at: Generated<Date>;
  deactivated_at: Date | null;
}

/** Migration 0051 (T-0074): Stripe connector settings per company (postings Q2). */
export interface StripeSettingsTable {
  tenant_id: TenantId;
  company_id: string;
  clearing_account_id: string;
  /** Migration 0060 (T-0075): Stripe fees expense account (GP-027). */
  fee_account_id: Generated<string | null>;
  /** Migration 0060 (T-0075): the bank GL account payouts arrive in (GP-027). */
  payout_account_id: Generated<string | null>;
  /** Migration 0060 (T-0075): the Stripe supplier party named on the fee line (GP-027). */
  stripe_party_id: Generated<string | null>;
  updated_at: Generated<Date>;
}

/** Migration 0060 (T-0075): a Stripe payout and its GP-027 entry; insert-only. */
export interface StripePayoutTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  stripe_payout_id: string;
  arrival_date: ColumnType<Date, string, never>;
  currency: string;
  amount: string;
  gross: string;
  fee: string;
  fee_gst: string;
  gst_evidence: Generated<'pending_tax_invoice'>;
  entry_id: string;
  /** Migration 0104 (T-0130): bank-match references, nullable. */
  statement_descriptor: ColumnType<string | null, string | null | undefined, never>;
  trace_id: ColumnType<string | null, string | null | undefined, never>;
  created_at: Timestamp;
}

/** Migration 0108 (reserved 0109; T-0402, ADR-0142): a payout that failed after paid and its GP-061 entry; insert-only. */
export interface StripePayoutFailureTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  stripe_payout_id: string;
  failure_balance_transaction: string;
  failure_code: string | null;
  failed_on: ColumnType<Date, string, never>;
  /** T-0496 (RQ-0263): the failure balance transaction's created instant; NULL before then. */
  failed_at: ColumnType<Date | null, string | Date | null | undefined, never>;
  amount: string;
  entry_id: string;
  received_at: Timestamp;
}

/** Migration 0051 (T-0074, ADR-0049): Stripe events acted on, stored once; insert-only. */
export interface StripeWebhookEventTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  event_id: string;
  event_type: 'payment_intent.succeeded';
  livemode: boolean;
  event_created_at: Date;
  payment_intent_id: string;
  invoice_id: string;
  amount: Numeric;
  currency: string;
  receipt_id: string;
  received_at: Generated<Date>;
}

/** Migration 0051 (T-0074): customer-credit refund sent to Stripe (GP-006 Stripe variant). */
export interface StripeRefundTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  credit_note_id: string;
  payment_intent_id: string;
  amount: Numeric;
  currency: string;
  refund_date: ColumnType<Date, string, never>;
  stripe_refund_id: string;
  stripe_status: 'pending' | 'requires_action' | 'succeeded';
  idempotency_key: string;
  entry_id: string;
  created_by: string | null;
  created_at: Generated<Date>;
}

/**
 * Migration 0087 (reserved 0089; T-0229, ADR-0112): a recorded Stripe refund that Stripe later
 * failed or canceled, and its GP-053 reversal. Append-only.
 */
export interface StripeRefundFailureTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  stripe_refund_id: string;
  refund_id: string;
  event_id: string;
  event_type: 'refund.updated' | 'refund.failed' | 'charge.refund.updated';
  livemode: boolean;
  event_created_at: Date;
  stripe_status: 'failed' | 'canceled';
  failure_reason: string | null;
  entry_id: string;
  reversal_entry_id: string;
  failed_on: ColumnType<Date, string, never>;
  received_at: Generated<Date>;
}

/** Migration 0036 (T-0041, design §4.3): billing format template record. */
export interface BillingFormatTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  code: string;
  name: string;
  posted: Generated<boolean>;
  line_source: string;
  grouping: 'per_account' | 'per_opportunity';
  tax_treatment: 'exclusive' | 'inclusive';
  number_series: string | null;
  pdf_layout: string;
  email_template: string;
  payment_link: Generated<'none' | 'stripe'>;
  status: Generated<'active' | 'archived'>;
  created_at: Timestamp;
}

export interface SalesInvoiceLineTable {
  tenant_id: TenantId;
  company_id: string;
  invoice_id: string;
  line_no: number;
  product_id: string | null;
  product_profile_id: string;
  description: string;
  quantity: string;
  unit_price: string;
  amount: string;
  tax_code: string | null;
  net: string | null;
  tax: string | null;
  gross: string | null;
  /** Migration 0040 (T-0045): what the line posted to, set at approval. */
  account_id: Generated<string | null>;
  tax_code_id: Generated<string | null>;
}

/** Migration 0041 (T-0046): customer receipt, posted at once; immutable. */
export interface CustomerReceiptTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  receipt_no: string;
  receipt_date: ColumnType<Date, string, never>;
  amount: string;
  method: 'eft' | 'cheque' | 'cash' | 'card';
  account_id: string;
  reference: string | null;
  idempotency_key: string;
  entry_id: string;
  created_by: string | null;
  created_at: Timestamp;
}

/** Migration 0040 (T-0045): customer credit note against an invoice; frozen once posted. */
export interface CreditNoteTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  invoice_id: string;
  status: Generated<'draft' | 'posted' | 'void'>;
  credit_note_no: string | null;
  issue_date: ColumnType<Date, string, string>;
  reason_code: 'price_concession' | 'return' | 'scope_reduction' | 'billing_error' | 'goodwill';
  memo: string | null;
  net_total: string;
  tax_total: string;
  gross_total: string;
  created_by: string | null;
  approved_by: string | null;
  approved_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  entry_id: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface CreditNoteLineTable {
  tenant_id: TenantId;
  company_id: string;
  credit_note_id: string;
  line_no: number;
  invoice_line_no: number;
  description: string;
  account_id: string;
  tax_code_id: string | null;
  net: string;
  tax: string;
  gross: string;
}

export interface ArSettingsTable {
  tenant_id: TenantId;
  company_id: string;
  auto_approve: Generated<boolean>;
  auto_approve_threshold: string | null;
  updated_at: Timestamp;
  /** Migration 0043 (T-0048). */
  ecl_allowance_account_id: Generated<string | null>;
  bad_debt_account_id: Generated<string | null>;
  /** Migration 0067 (T-0158, ADR-0071): invoice branding, default terms, accepted methods. */
  brand_colour: Generated<string | null>;
  brand_accent_colour: Generated<string | null>;
  logo: Generated<Buffer | null>;
  logo_content_type: Generated<'image/png' | 'image/jpeg' | null>;
  default_payment_terms_days: Generated<number | null>;
  accepted_payment_methods: Generated<('bank_transfer' | 'stripe')[] | null>;
  /**
   * Migration 0071 (T-0180, ADR-0079): the invoice remittance bank account. Written only by an
   * approved app.remittance_account_change in the same transaction (database guard).
   */
  remittance_bank_account_id: Generated<string | null>;
}

/**
 * Migration 0077 (T-0189, ADR-0091): a resend of a Stripe refund document with its
 * own recorded Idempotency-Key `lf-refund-v3-<id>`, asked by one person, confirmed by another.
 */
export interface CustomerRefundStripeResendTable {
  tenant_id: TenantId;
  company_id: string;
  id: string;
  refund_id: string;
  requested_by: string;
  requested_at: Generated<Date>;
  reason: string;
  idempotency_key: string;
  /** The only update: set once, by someone other than requested_by (guard and CHECK). */
  confirmed_by: Generated<string | null>;
  /** Stamped by the guard trigger on confirmation; never written by the application. */
  confirmed_at: ColumnType<Date | null, never, never>;
}

/** Migration 0071 (T-0180, ADR-0079): maker-checker changes of the remittance bank account. */
export interface RemittanceAccountChangeTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  /** NULL asks to remove the remittance account. */
  bank_account_id: string | null;
  previous_bank_account_id: string | null;
  status: Generated<'requested' | 'approved' | 'rejected'>;
  requested_by: string;
  requested_at: Generated<Date>;
  decided_by: Generated<string | null>;
  decided_at: Generated<Date | null>;
  /** Set by the guard trigger on approval (xid8); never written by the application. */
  decided_xact: ColumnType<string | null, never, never>;
  reason: Generated<string | null>;
}

/**
 * Migration 0072 (T-0191, ADR-0086): notice of an approved remittance account change to each
 * active Owner and Finance Admin, written by the database. lf_app reads it and records delivery
 * only (status, sent_at); it never inserts.
 */
export interface RemittanceAccountNoticeTable {
  id: ColumnType<string, never, never>;
  tenant_id: ColumnType<string, never, never>;
  company_id: ColumnType<string, never, never>;
  change_id: ColumnType<string, never, never>;
  kind: ColumnType<'remittance_account_changed', never, never>;
  recipient_user_id: ColumnType<string | null, never, never>;
  recipient_name: ColumnType<string | null, never, never>;
  recipient_email: ColumnType<string | null, never, never>;
  status: ColumnType<'pending' | 'sent' | 'failed' | 'no_recipient', never, 'sent' | 'failed'>;
  /** Masked to the last 3 digits (ADR-0018). */
  payload: ColumnType<Record<string, unknown>, never, never>;
  created_at: ColumnType<Date, never, never>;
  sent_at: ColumnType<Date | null, never, Date | null>;
}

/** Migration 0067 (T-0158, ADR-0071): GST basis and BAS frequency per company, effective-dated. */
export interface TaxSettingsTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  /** The 1st of a month; pg returns a Date, so readers select to_char(…, 'YYYY-MM-DD'). */
  effective_from: ColumnType<Date, string, string>;
  gst_basis: 'cash' | 'accrual';
  bas_frequency: 'monthly' | 'quarterly' | 'annual';
  /** Migration 0095 (T-0283, ADR-0124): BAS presentation of sales adjustments; default net. */
  credit_note_bas: ColumnType<
    'net' | 'ato_adjustment',
    'net' | 'ato_adjustment' | undefined,
    'net' | 'ato_adjustment'
  >;
  set_by: string | null;
  set_at: Timestamp;
}

/** Migration 0045 (T-0051): inbound bill email — the draft bill awaiting coding. */
export interface BillInboxItemTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  message_id: string;
  raw_sha256: string;
  from_address: string | null;
  subject: string | null;
  party_id: string | null;
  status: Generated<'new' | 'no_attachment' | 'coded' | 'rejected'>;
  bill_id: string | null;
  received_at: Timestamp;
  /** r11 F6 (migration 0081): this message reused that item's Message-ID with different bytes. */
  message_id_conflict_of: string | null;
}

/** Migration 0073 (T-0127, ADR-0095): bills inbox IMAP mailbox — sealed password, poll cursor. */
export interface BillInboxMailboxTable {
  id: string;
  tenant_id: TenantId;
  company_id: string;
  host: string;
  port: Generated<number>;
  username: string;
  folder: Generated<string>;
  password_ct: Buffer;
  password_iv: Buffer;
  password_tag: Buffer;
  password_dek_wrapped: Buffer;
  password_kek_id: string;
  password_enc_version: number;
  status: Generated<'active' | 'superseded' | 'disabled'>;
  /** bigint as a decimal string. */
  uidvalidity: string | null;
  /** bigint as a decimal string. */
  last_uid: Generated<string>;
  refused_count: Generated<number>;
  last_polled_at: Timestamp | null;
  last_error: string | null;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  /** Migration 0083 (reserved 0084; T-0216, ADR-0105): oauth2 rows seal the refresh token in password_*. */
  auth_method: Generated<'password' | 'oauth2'>;
  oauth_provider: 'microsoft' | 'google' | null;
  secret_rotated_at: Timestamp | null;
  /** Migration 0086, reserved 0085 (T-0243, ADR-0108): a rotated refresh token could not be re-sealed. */
  secret_rotation_failed_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /**
   * Migration 0091 (T-0251, ADR-0117): the last poll was refused by the destination guard (shown
   * as host_not_allowed); never set together with last_error.
   */
  host_refused_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

/** Bills mailbox OAuth pre-authorization (migration 0083, reserved 0084, T-0216, ADR-0105 rule 3). */
export interface BillInboxOauthRequestTable {
  id: string;
  tenant_id: TenantId;
  company_id: string;
  state_sha256: string;
  /** NULL once consumed, cancelled or expired (migration 0086, reserved 0085, T-0243, ADR-0108). */
  code_verifier: ColumnType<string | null, string, null>;
  verifier_cleared_at: ColumnType<Date | null, never, Date>;
  provider: 'microsoft' | 'google';
  username: string;
  folder: Generated<string>;
  user_id: string;
  session_id: string;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  expires_at: ColumnType<Date, Date | string, never>;
  consumed_at: Timestamp | null;
}

/** Bills inbox inbound address (migration 0080, ADR-0099). */
export interface BillInboxAddressTable {
  id: string;
  tenant_id: TenantId;
  company_id: string;
  /** 26 characters base32 (a–z, 2–7); write-once. */
  token: string;
  status: Generated<'active' | 'superseded'>;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** Accepted provider inbound deliveries: single-use provider tokens (ADR-0099). */
export interface InboundWebhookReceiptTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  provider: 'mailgun';
  provider_token: string;
  inbox_item_id: string | null;
  received_at: ColumnType<Date, Date | string | undefined, never>;
}

/** Signed-body provider deliveries (T-0223, ADR-0126, migration 0093). */
export interface InboundDeliveryReceiptTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  provider: string;
  replay_sha256: Buffer;
  inbox_item_id: string | null;
  received_at: ColumnType<Date, Date | string | undefined, never>;
}

export interface DocumentAttachmentTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  owner_type: 'bill_inbox_item' | 'supplier_bill';
  owner_id: string;
  file_name: string;
  content_type: 'application/pdf';
  size_bytes: number;
  sha256: string;
  content: Buffer;
  created_at: Timestamp;
}

/** Migration 0103 (T-0119, ADR-0136): stored renditions (PDF) of issued documents; append-only. */
export interface DocumentRenditionTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  document_type: string;
  document_id: string;
  file_name: string;
  content_type: 'application/pdf';
  size_bytes: number;
  sha256: string;
  content: Buffer;
  source_event_id: string | null;
  /** Migration 0118 (T-0470): what the PDF prints; NULL = unknown (stored before 0118). */
  remittance_printed: Generated<'account' | 'none' | null>;
  remittance_bank_account_id: Generated<string | null>;
  /** Migration 0118 (T-0470 review M-1): what the PDF prints except bank details; NULL before 0118. */
  document_snapshot: ColumnType<unknown, string | null | undefined, never>;
  created_at: Timestamp;
}

/** Migration 0118 (T-0470, RQ-0256): later versions of a stored rendition; append-only. */
export interface DocumentRenditionReissueTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  document_type: string;
  document_id: string;
  version: number;
  supersedes_id: string;
  reason: 'remittance_changed' | 'remittance_unknown';
  file_name: string;
  content_type: 'application/pdf';
  size_bytes: number;
  sha256: string;
  content: Buffer;
  source_event_id: string | null;
  remittance_printed: 'account' | 'none';
  remittance_bank_account_id: string | null;
  document_snapshot: ColumnType<unknown, string, never>;
  created_at: Timestamp;
}

/** Migration 0120 (T-0487): a person's review of a legacy stored PDF; append-only. */
export interface DocumentRenditionReviewTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  document_type: string;
  document_id: string;
  rendition_id: string;
  outcome: 'reissue' | 'mismatch';
  seller_matches: boolean;
  buyer_matches: boolean;
  lines_match: boolean;
  reason: string;
  snapshot_sha256: string;
  sync_issue_ids: Generated<string[]>;
  idempotency_key: string;
  reviewed_by: string;
  reviewed_at: Timestamp;
}

/** Migration 0044 (T-0050): supplier bill; frozen once posted. */
export interface SupplierBillTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  status: Generated<'draft' | 'posted' | 'void'>;
  bill_no: string | null;
  supplier_ref: string;
  bill_date: ColumnType<Date, string, string>;
  due_date: ColumnType<Date, string, string>;
  currency: string;
  net_total: string;
  tax_total: string;
  gross_total: string;
  created_by: string | null;
  approved_by: string | null;
  approved_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  entry_id: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  /** Migration 0046 (T-0052): submitted for approval. */
  submitted_by: Generated<string | null>;
  submitted_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

/** Migration 0047 (T-0054): supplier payment batches. */
export interface PaymentBatchTable {
  id: string;
  tenant_id: TenantId;
  company_id: string;
  batch_no: string;
  payment_date: ColumnType<Date, string, string>;
  due_by: ColumnType<Date, string, string>;
  account_id: string;
  currency: string;
  total: string;
  payment_count: number;
  status: Generated<'draft' | 'partially_released' | 'released' | 'cancelled'>;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface PaymentBatchItemTable {
  tenant_id: TenantId;
  company_id: string;
  batch_id: string;
  line_no: number;
  bill_id: string;
  party_id: string;
  amount: string;
  bank_account_id: string | null;
  excluded_reason: 'BANK_DETAILS_COOLING_OFF' | 'NO_VERIFIED_BANK_DETAILS' | null;
  payable_from: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

export interface PaymentBatchReleaseTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  batch_id: string;
  released_by: string | null;
  released_at: Timestamp;
}

/** T-0241 / ADR-0116 (migration 0089, reserved 0092): one row per bank file produced. */
export interface PaymentBatchBankFileTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  batch_id: string;
  format: 'aba';
  file_name: string;
  payment_count: number;
  total: Numeric;
  exported_by: string | null;
  exported_at: Timestamp;
}

/** T-0241 / ADR-0116: why and by whom an unreleased batch was cancelled (one per batch). */
export interface PaymentBatchCancellationTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  batch_id: string;
  reason: string;
  status_before: 'draft' | 'partially_released';
  release_count: number;
  cancelled_by: string | null;
  cancelled_at: Timestamp;
}

export interface PaymentBatchConfirmationTable {
  tenant_id: TenantId;
  company_id: string;
  batch_id: string;
  /** GP-009 entry; for a batch of customer refunds only, its first refund's GP-006 entry (0049). */
  entry_id: string;
  confirmed_on: ColumnType<Date, string, string>;
  bank_reference: string | null;
  confirmed_by: string | null;
  confirmed_at: Timestamp;
  /** Migration 0127: the worker emails the advices by itself (false for older confirmations). */
  remittance_auto: ColumnType<boolean, boolean | undefined, never>;
}

/** Migration 0058 (T-0080): opening balance at conversion (GP-037). Insert-only. */
export interface OpeningBalanceTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  conversion_date: ColumnType<Date, string, never>;
  balance_date: ColumnType<Date, string, never>;
  entry_id: string;
  idempotency_key: string;
  created_by: string | null;
  created_at: Timestamp;
}

/** Migration 0058 (T-0080): an open AR/AP document behind one opening control line. Insert-only. */
export interface OpeningBalanceItemTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  opening_balance_id: string;
  kind: 'ar' | 'ap';
  line_no: number;
  party_id: string;
  document_no: string;
  document_date: ColumnType<Date, string, never>;
  due_date: ColumnType<Date, string, never>;
  amount: string;
  gst_amount: Generated<string>;
}

/** Migration 0055 (T-0055): customer refunds (GP-006). */
export interface CustomerRefundTable {
  id: string;
  tenant_id: TenantId;
  company_id: string;
  refund_no: string;
  party_id: string;
  refund_date: ColumnType<Date, string, string>;
  amount: string;
  currency: string;
  method: 'bank_batch' | 'stripe';
  reason: string | null;
  status: Generated<'requested' | 'paid' | 'cancelled'>;
  entry_id: string | null;
  paid_on: ColumnType<Date | null, string | null | undefined, string | null>;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** Migration 0070 (T-0152, ADR-0074): the approval of a requested customer refund. Append-only. */
export interface CustomerRefundApprovalTable {
  tenant_id: TenantId;
  company_id: string;
  refund_id: string;
  approved_by: string;
  approved_at: Timestamp;
}

/** Migration 0055 (T-0055): a customer refund paid (or excluded) in a payment batch. */
export interface PaymentBatchRefundTable {
  tenant_id: TenantId;
  company_id: string;
  batch_id: string;
  line_no: number;
  refund_id: string;
  party_id: string;
  amount: string;
  bank_account_id: string | null;
  excluded_reason: 'BANK_DETAILS_COOLING_OFF' | 'NO_VERIFIED_BANK_DETAILS' | null;
  payable_from: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

/** Migration 0127 (T-0124 AC-2, DL-1862): an opening AP item paid in a batch. Append-only. */
export interface PaymentBatchOpeningItemTable {
  tenant_id: TenantId;
  company_id: string;
  batch_id: string;
  line_no: number;
  opening_item_id: string;
  party_id: string;
  amount: string;
  bank_account_id: string | null;
  excluded_reason: 'BANK_DETAILS_COOLING_OFF' | 'NO_VERIFIED_BANK_DETAILS' | null;
  payable_from: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

/** Migration 0127 (T-0531, ADR-0153): one remittance advice attempt. Append-only. */
export interface PaymentBatchRemittanceTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  batch_id: string;
  party_id: string;
  attempt: number;
  origin: 'auto' | 'resend';
  status: 'sent' | 'already_sent' | 'no_recipient';
  recipients: ColumnType<string[], string[] | undefined, never>;
  sent_by: string | null;
  created_at: Timestamp;
}

export interface SupplierBillLineTable {
  tenant_id: TenantId;
  company_id: string;
  bill_id: string;
  line_no: number;
  account_id: string;
  description: string;
  amount: string;
  tax_code: string;
  tax_code_id: string | null;
  net: string | null;
  tax: string | null;
  gross: string | null;
}

/** Migration 0043 (T-0048): written write-off record (GP-024). */
export interface BadDebtWriteOffTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  invoice_id: string;
  party_id: string;
  write_off_date: ColumnType<Date, string, never>;
  reason: string;
  gross: string;
  allowance: string;
  expense: string;
  gst_adjustment: string;
  entry_id: string;
  created_by: string | null;
  created_at: Timestamp;
}

/** Migration 0034 (T-0039): party × product profile overrides; NULL = product default. */
export interface PostingProfileOverrideTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  party_profile_id: ColumnType<string, string, never>;
  product_profile_id: ColumnType<string, string, never>;
  revenue_account_id: string | null;
  expense_account_id: string | null;
  cogs_account_id: string | null;
  discount_account_id: string | null;
  tax_code: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** Migration 0033 (T-0038): Product2.Family / Account.Type → profile. */
export interface SalesforceProfileMappingTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  kind: 'product_family' | 'account_type';
  source_value: string;
  product_profile_id: string | null;
  party_profile_id: string | null;
  created_at: Timestamp;
}

export type PartyRole = 'customer' | 'supplier' | 'employee';
export type ContactRole = 'billing_to' | 'billing_cc' | 'statements' | 'remittance' | 'ap_contact';

export interface PartyRoleTable {
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  role: PartyRole;
  active: Generated<boolean>;
  created_at: Timestamp;
}

export interface PartyAddressTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  kind: 'billing' | 'shipping';
  line1: string;
  line2: string | null;
  city: string | null;
  state: string | null;
  postcode: string | null;
  country: Generated<string>;
}

export interface PartyContactTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  name: string;
  email: string | null;
  phone: string | null;
  salesforce_contact_id: string | null;
  status: Generated<'active' | 'archived'>;
  created_at: Timestamp;
}

export interface PartyContactRoleTable {
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  contact_id: string;
  role: ContactRole;
  active: Generated<boolean>;
  created_at: Timestamp;
}

/** Bank details (migration 0012, ADR-0018). Account number envelope-encrypted; lf_app may update status only. */
export interface PartyBankAccountTable {
  id: string;
  tenant_id: TenantId;
  company_id: string;
  party_id: string;
  bsb: ColumnType<string, string, never>;
  account_name: ColumnType<string, string, never>;
  account_number_last3: ColumnType<string, string, never>;
  account_number_ct: ColumnType<Buffer, Buffer, never>;
  account_number_iv: ColumnType<Buffer, Buffer, never>;
  account_number_tag: ColumnType<Buffer, Buffer, never>;
  dek_wrapped: ColumnType<Buffer, Buffer, never>;
  kek_id: ColumnType<string, string, never>;
  enc_version: ColumnType<number, number, never>;
  source: ColumnType<'ui' | 'api' | 'import', 'ui' | 'api' | 'import', never>;
  status: Generated<'pending_verification' | 'active' | 'superseded' | 'archived'>;
  created_by: ColumnType<string | null, string | null | undefined, never>;
  created_at: Timestamp;
}

/**
 * Company bank account (migration 0013, T-0058). One per bank GL account; account number
 * envelope-encrypted like party bank details (ADR-0018). lf_app may update name, status and
 * csv_mapping only.
 */
export interface BankAccountTable {
  id: string;
  tenant_id: TenantId;
  company_id: ColumnType<string, string, never>;
  gl_account_id: ColumnType<string, string, never>;
  name: string;
  currency: ColumnType<string, string, never>;
  bsb: ColumnType<string, string, never>;
  account_name: ColumnType<string, string, never>;
  account_number_last3: ColumnType<string, string, never>;
  account_number_ct: ColumnType<Buffer, Buffer, never>;
  account_number_iv: ColumnType<Buffer, Buffer, never>;
  account_number_tag: ColumnType<Buffer, Buffer, never>;
  dek_wrapped: ColumnType<Buffer, Buffer, never>;
  kek_id: ColumnType<string, string, never>;
  enc_version: ColumnType<number, number, never>;
  /** ABA header: updatable by lf_app while active (migration 0076, ADR-0094). */
  apca_user_id: ColumnType<string | null, string | null | undefined, string>;
  aba_user_name: ColumnType<string | null, string | null | undefined, string>;
  aba_fi_mnemonic: ColumnType<string | null, string | null | undefined, string>;
  /** The bank's CSV layout; validate with @ledgerforce/bank validateCsvMapping. */
  csv_mapping: ColumnType<unknown, string | null | undefined, string | null>;
  /**
   * T-0496 (RQ-0263): IANA zone the bank dates its lines in; default Australia/Sydney. T-0500
   * (0121): lf_app may update this column only, naming an active user in app.actor_user_id; the
   * database then writes statement_timezone_set_by and _confirmed_at (security review I4).
   */
  statement_timezone: ColumnType<string, string | undefined, string>;
  /** T-0500 (0121): who confirmed the zone; NULL = suggested, not confirmed. Set on insert; lf_app cannot update it. */
  statement_timezone_set_by: ColumnType<string | null, string | null | undefined, never>;
  /** T-0500 (0121): when it was confirmed; written by the database only. */
  statement_timezone_confirmed_at: ColumnType<Date | null, never, never>;
  status: Generated<'active' | 'archived'>;
  created_by: ColumnType<string | null, string | null | undefined, never>;
  created_at: Timestamp;
}

/** One imported statement file (migration 0013). lf_app may update status only. */
export interface BankStatementTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: ColumnType<string, string, never>;
  bank_account_id: ColumnType<string, string, never>;
  currency: ColumnType<string, string, never>;
  format: ColumnType<'csv' | 'ofx' | 'camt053', 'csv' | 'ofx' | 'camt053', never>;
  file_name: ColumnType<string | null, string | null | undefined, never>;
  file_sha256: ColumnType<string, string, never>;
  account_ref: ColumnType<string | null, string | null | undefined, never>;
  period_start: ColumnType<Date | null, string | null | undefined, never>;
  period_end: ColumnType<Date | null, string | null | undefined, never>;
  opening_balance: ColumnType<string | null, string | null | undefined, never>;
  closing_balance: ColumnType<string | null, string | null | undefined, never>;
  lines_total: ColumnType<number, number, never>;
  status: Generated<'imported' | 'voided'>;
  imported_by: ColumnType<string | null, string | null | undefined, never>;
  imported_at: Timestamp;
}

/** Normalised statement line (migration 0013). Imported data, not a ledger row; + money in. */
export interface BankStatementLineTable {
  id: Generated<string>;
  tenant_id: TenantId;
  company_id: ColumnType<string, string, never>;
  bank_account_id: ColumnType<string, string, never>;
  statement_id: ColumnType<string, string, never>;
  line_no: ColumnType<number, number, never>;
  posted_on: ColumnType<Date, string, never>;
  amount: ColumnType<string, string, never>;
  description: ColumnType<string, string, never>;
  reference: ColumnType<string | null, string | null | undefined, never>;
  bank_txn_id: ColumnType<string | null, string | null | undefined, never>;
  dedupe_key: ColumnType<string, string, never>;
  /** Split CAMT batch entry: the entry's bank reference (migration 0020, RQ-0028). */
  entry_ref: ColumnType<string | null, string | null | undefined, never>;
  /** Split CAMT batch entry: the part's position inside its entry, 1..n (migration 0020). */
  entry_tx_no: ColumnType<number | null, number | null | undefined, never>;
  status: Generated<'unmatched' | 'matched' | 'excluded'>;
  created_at: Timestamp;
}

/**
 * Salesforce connection (migration 0017, T-0063, ADR-0007). Private key and access token
 * envelope-encrypted (ADR-0018); lf_app may update the token cache, instance_url and status only.
 */
export interface SalesforceConnectionTable {
  id: string;
  tenant_id: TenantId;
  company_id: ColumnType<string, string, never>;
  auth_flow: ColumnType<
    'jwt_bearer' | 'authorization_code_pkce',
    'jwt_bearer' | 'authorization_code_pkce' | undefined,
    never
  >;
  login_url: ColumnType<string, string, never>;
  username: ColumnType<string, string, never>;
  consumer_key: ColumnType<string, string, never>;
  private_key_ct: ColumnType<Buffer | null, Buffer | null | undefined, never>;
  private_key_iv: ColumnType<Buffer | null, Buffer | null | undefined, never>;
  private_key_tag: ColumnType<Buffer | null, Buffer | null | undefined, never>;
  private_key_dek_wrapped: ColumnType<Buffer | null, Buffer | null | undefined, never>;
  private_key_kek_id: ColumnType<string | null, string | null | undefined, never>;
  private_key_enc_version: ColumnType<number | null, number | null | undefined, never>;
  cert_not_after: ColumnType<Date | null, Date | string | null | undefined, never>;
  cert_sha256: ColumnType<string | null, string | null | undefined, never>;
  instance_url: string | null;
  access_token_ct: Buffer | null;
  access_token_iv: Buffer | null;
  access_token_tag: Buffer | null;
  access_token_dek_wrapped: Buffer | null;
  access_token_kek_id: string | null;
  access_token_enc_version: number | null;
  access_token_obtained_at: ColumnType<Date | null, Date | string | null, Date | string | null>;
  status: Generated<'active' | 'superseded' | 'disabled'>;
  created_by: ColumnType<string | null, string | null | undefined, never>;
  created_at: Timestamp;
  /** Migration 0125 (T-0518, ADR-0151): set once from the token response, never changed. */
  org_id: ColumnType<string | null, string | null | undefined, string | null>;
  is_sandbox: ColumnType<boolean | null, boolean | null | undefined, never>;
  key_pair_id: ColumnType<string | null, string | null | undefined, never>;
  last_checked_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_check_result: string | null;
  disabled_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  disabled_by: string | null;
  refresh_claim_id: string | null;
  refresh_claimed_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  /** Migration 0125: the certificate-expiring Sync issue was raised (once per connection). */
  expiry_notified_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
}

/**
 * Key pairs LedgerForce made for the Salesforce connection (migration 0125, T-0518, ADR-0151).
 * The private key is sealed and never returned; lf_app may update status, connection_id and
 * used_at only, and a used or discarded row never changes (trigger).
 */
export interface SalesforceKeyPairTable {
  id: string;
  tenant_id: TenantId;
  company_id: ColumnType<string, string, never>;
  private_key_ct: ColumnType<Buffer, Buffer, never>;
  private_key_iv: ColumnType<Buffer, Buffer, never>;
  private_key_tag: ColumnType<Buffer, Buffer, never>;
  private_key_dek_wrapped: ColumnType<Buffer, Buffer, never>;
  private_key_kek_id: ColumnType<string, string, never>;
  private_key_enc_version: ColumnType<number, number, never>;
  certificate_pem: ColumnType<string, string, never>;
  cert_sha256: ColumnType<string, string, never>;
  cert_not_before: ColumnType<Date, Date | string, never>;
  cert_not_after: ColumnType<Date, Date | string, never>;
  status: ColumnType<'pending' | 'used' | 'discarded', 'pending' | undefined, 'used' | 'discarded'>;
  connection_id: string | null;
  idempotency_key: ColumnType<string | null, string | null | undefined, never>;
  created_by: ColumnType<string | null, string | null | undefined, never>;
  created_at: Timestamp;
  used_at: ColumnType<Date | null, never, Date | string>;
}

export interface AuditLogTable {
  id: ColumnType<string, never, never>;
  tenant_id: TenantId;
  occurred_at: Timestamp;
  actor_type: 'user' | 'system' | 'integration' | 'agent';
  actor_user_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  before: unknown;
  after: unknown;
  ip: string | null;
  user_agent: string | null;
  request_id: string | null;
  /** Migration 0022 (ADR-0027): the API token a request was made with. */
  api_token_id: string | null;
}

export interface Database {
  'app.tenant': TenantTable;
  'app.company': CompanyTable;
  'app.tenant_company_limit': TenantCompanyLimitTable;
  'app.company_creation': CompanyCreationTable;
  'app.tax_code': TaxCodeTable;
  'app.tax_settings': TaxSettingsTable;
  'app.app_user': AppUserTable;
  'app.session': SessionTable;
  'app.auth_request': AuthRequestTable;
  'app.user_role': UserRoleTable;
  'app.api_token': ApiTokenTable;
  'app.account': AccountTable;
  'app.account_system_role': AccountSystemRoleTable;
  'app.account_system_role_ext': AccountSystemRoleExtTable;
  'app.account_role_binding': AccountRoleBindingView;
  'app.dimension': DimensionTable;
  'app.dimension_value': DimensionValueTable;
  'app.dimension_set': DimensionSetTable;
  'app.journal_entry': JournalEntryTable;
  'app.journal_line': JournalLineTable;
  'app.journal_chain_head': JournalChainHeadTable;
  'app.account_balance': AccountBalanceTable;
  'app.subledger_entry': SubledgerEntryTable;
  'app.allocation': AllocationTable;
  'app.number_series': NumberSeriesTable;
  'app.party': PartyTable;
  'app.party_posting_profile': PartyPostingProfileTable;
  'app.product_posting_profile': ProductPostingProfileTable;
  'app.product': ProductTable;
  'app.salesforce_profile_mapping': SalesforceProfileMappingTable;
  'app.posting_profile_override': PostingProfileOverrideTable;
  'app.sales_invoice': SalesInvoiceTable;
  'app.ar_reminder_schedule': ArReminderScheduleTable;
  'app.ar_reminder': ArReminderTable;
  'app.ar_reminder_pause': ArReminderPauseTable;
  'app.close_checklist_step': CloseChecklistStepTable;
  'app.setup_wizard_step': SetupWizardStepTable;
  'app.sales_invoice_line': SalesInvoiceLineTable;
  'app.ar_settings': ArSettingsTable;
  'app.credit_note': CreditNoteTable;
  'app.customer_receipt': CustomerReceiptTable;
  'app.bad_debt_write_off': BadDebtWriteOffTable;
  'app.supplier_bill': SupplierBillTable;
  'app.payment_batch': PaymentBatchTable;
  'app.payment_batch_item': PaymentBatchItemTable;
  'app.payment_batch_release': PaymentBatchReleaseTable;
  'app.payment_batch_bank_file': PaymentBatchBankFileTable;
  'app.payment_batch_cancellation': PaymentBatchCancellationTable;
  'app.payment_batch_confirmation': PaymentBatchConfirmationTable;
  'app.customer_refund': CustomerRefundTable;
  'app.customer_refund_approval': CustomerRefundApprovalTable;
  'app.remittance_account_change': RemittanceAccountChangeTable;
  'app.customer_refund_stripe_resend': CustomerRefundStripeResendTable;
  'app.remittance_account_notice': RemittanceAccountNoticeTable;
  'app.opening_balance': OpeningBalanceTable;
  'app.opening_balance_item': OpeningBalanceItemTable;
  'app.payment_batch_refund': PaymentBatchRefundTable;
  'app.payment_batch_opening_item': PaymentBatchOpeningItemTable;
  'app.payment_batch_remittance': PaymentBatchRemittanceTable;
  'app.supplier_bill_line': SupplierBillLineTable;
  'app.bill_inbox_item': BillInboxItemTable;
  'app.bill_inbox_mailbox': BillInboxMailboxTable;
  'app.bill_inbox_oauth_request': BillInboxOauthRequestTable;
  'app.bill_inbox_address': BillInboxAddressTable;
  'app.inbound_webhook_receipt': InboundWebhookReceiptTable;
  'app.inbound_delivery_receipt': InboundDeliveryReceiptTable;
  'app.document_attachment': DocumentAttachmentTable;
  'app.document_rendition': DocumentRenditionTable;
  'app.document_rendition_reissue': DocumentRenditionReissueTable;
  'app.document_rendition_review': DocumentRenditionReviewTable;
  'app.customer_prepayment': CustomerPrepaymentTable;
  'app.prepayment_application': PrepaymentApplicationTable;
  'app.sales_invoice_deposit': SalesInvoiceDepositTable;
  'app.single_supply_contract': SingleSupplyContractTable;
  'app.single_supply_attribution': SingleSupplyAttributionTable;
  'app.single_supply_receipt': SingleSupplyReceiptTable;
  'app.single_supply_contract_status': SingleSupplyContractStatusTable;
  'app.single_supply_finalisation': SingleSupplyFinalisationTable;
  'app.single_supply_cancellation': SingleSupplyCancellationTable;
  'app.single_supply_refund': SingleSupplyRefundTable;
  'app.adjustment_note': AdjustmentNoteTable;
  'app.bas_lodgement': BasLodgementTable;
  'app.bas_lodgement_snapshot': BasLodgementSnapshotTable;
  'app.bas_lodgement_snapshot_label': BasLodgementSnapshotLabelTable;
  'app.bas_lodgement_snapshot_decrease': BasLodgementSnapshotDecreaseTable;
  'app.bas_lodgement_statement': BasLodgementStatementTable;
  'app.bas_lodgement_statement_label': BasLodgementStatementLabelTable;
  'app.bas_lodgement_statement_decrease': BasLodgementStatementDecreaseTable;
  'app.bas_lodgement_included_correction': BasLodgementIncludedCorrectionTable;
  'app.single_supply_receipt_reversal': SingleSupplyReceiptReversalTable;
  'app.single_supply_attribution_renewal': SingleSupplyAttributionRenewalTable;
  'app.single_supply_variation': SingleSupplyVariationTable;
  'app.credit_note_line': CreditNoteLineTable;
  'app.billing_format': BillingFormatTable;
  'app.email_delivery': EmailDeliveryTable;
  'app.security_notice_delivery': SecurityNoticeDeliveryTable;
  'app.security_notice_retry': SecurityNoticeRetryTable;
  'app.security_notice_acknowledgement': SecurityNoticeAcknowledgementTable;
  'app.stripe_payment_link': StripePaymentLinkTable;
  'app.stripe_settings': StripeSettingsTable;
  'app.stripe_payout': StripePayoutTable;
  'app.stripe_payout_failure': StripePayoutFailureTable;
  'app.stripe_webhook_event': StripeWebhookEventTable;
  'app.stripe_refund': StripeRefundTable;
  'app.stripe_refund_failure': StripeRefundFailureTable;
  'app.billing_line': BillingLineTable;
  'app.billing_batch': BillingBatchTable;
  'app.billing_batch_item': BillingBatchItemTable;
  'app.party_role': PartyRoleTable;
  'app.party_address': PartyAddressTable;
  'app.party_contact': PartyContactTable;
  'app.party_contact_role': PartyContactRoleTable;
  'app.party_bank_account': PartyBankAccountTable;
  'app.bank_account': BankAccountTable;
  'app.bank_statement': BankStatementTable;
  'app.bank_statement_line': BankStatementLineTable;
  'app.salesforce_connection': SalesforceConnectionTable;
  'app.salesforce_key_pair': SalesforceKeyPairTable;
  /** INSERT only for lf_app — do not use RETURNING (needs SELECT). */
  'audit.audit_log': AuditLogTable;
}

export type Company = Selectable<CompanyTable>;
export type NewCompany = Insertable<CompanyTable>;
export type AppUser = Selectable<AppUserTable>;
export type Account = Selectable<AccountTable>;
export type NewAccount = Insertable<AccountTable>;
export type NewAuditLog = Insertable<AuditLogTable>;
