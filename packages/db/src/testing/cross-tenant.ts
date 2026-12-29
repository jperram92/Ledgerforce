/**
 * SS-PLAT-04 (formerly SS-PLAT-RLS) — reusable cross-tenant isolation checks (design §6.7, AGENTS.md §4).
 *
 *  - findRlsViolations(): every table with a tenant_id column, and every table in the app/audit
 *    schemas, must have RLS ENABLED + FORCED, at least one policy, a tenant_id column (unless it
 *    is in GLOBAL_TABLES), and lf_app must not own it or hold TRUNCATE/TRIGGER on it
 *    (TRUNCATE is not subject to RLS). Every view there must be security_invoker (ADR-0061).
 *  - defineCrossTenantSuite(): discovers every tenant_id table from information_schema at
 *    collection time and generates, per table, tests proving tenant A (as lf_app) cannot
 *    SELECT/aggregate, UPDATE, DELETE, TRUNCATE or INSERT-as-B tenant B's rows, plus positive
 *    controls so the suite can never pass vacuously. New tables are covered automatically; rows
 *    are generated from the catalog (types, NOT NULL, foreign keys). If a new table has a CHECK
 *    constraint the generator cannot satisfy, add a column override to DEFAULT_ROW_OVERRIDES.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import type pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../tenant.ts';

type Queryable = pg.Pool | pg.ClientBase;

export interface TableRef {
  schema: string;
  table: string;
  qualified: string;
}

/** Tables in RLS_SCHEMAS that legitimately have no tenant_id column (protected by own policy). */
export const GLOBAL_TABLES: readonly string[] = [
  'app.tenant',
  // Provider webhook tokens consumed before tenant routing (ADR-0099 addendum, r11 F2): no lf_app
  // grant, lf_migrator-only policies, reached only through app.consume_inbound_webhook_token().
  'app.inbound_webhook_token',
];
export const RLS_SCHEMAS: readonly string[] = ['app', 'audit'];

/**
 * Tables whose rows can only commit together with companion rows, because a deferred constraint
 * trigger checks them at commit (journal: at least two balanced lines, ADR-0004; a payment batch
 * cancellation: its batch cancelled, ADR-0116). The generator
 * seeds these as superuser with `session_replication_role = replica` in one transaction (a test
 * harness step only; lf_app cannot do this). Their INSERT positive control checks the row inside
 * the transaction and rolls back, so RLS WITH CHECK is still exercised at the statement.
 */
export const COMMIT_WITH_COMPANIONS: readonly string[] = [
  'app.journal_entry',
  'app.journal_line',
  // A cancellation row commits only with its batch cancelled (migration 0090, T-0266).
  'app.payment_batch_cancellation',
  // T-0465 (migration `ar_bas_lodged_period_changes`): a lodgement's input set commits only with
  // exactly the inputs it declares, and both only in the transaction that records the lodgement
  // (their positive control records a lodgement first, IN_TRANSACTION_PARENTS).
  'app.bas_lodgement_input_set',
  'app.bas_lodgement_input',
];

const isPool = (q: Queryable): q is pg.Pool => 'totalCount' in q;

type Overrides = Readonly<Record<string, Readonly<Record<string, () => string>>>>;

let seededLodgements = 0;
/**
 * The period of the next seeded BAS lodgement: October 2026 first, then a month earlier each time.
 * `start` begins a new lodgement (period_from is generated before period_to).
 */
function seededLodgementMonth(start: boolean): string {
  if (start) seededLodgements++;
  const first = new Date(Date.UTC(2026, 10 - seededLodgements, 1));
  const last = new Date(Date.UTC(2026, 11 - seededLodgements, 0));
  return (start ? first : last).toISOString().slice(0, 10);
}

/** Column values the generic generator cannot guess (CHECK constraints). */
export const DEFAULT_ROW_OVERRIDES: Overrides = {
  'app.app_user': { email: () => `user-${randomBytes(4).toString('hex')}@example.test` },
  // T-0516 (ADR-0150): the replay record's request_hash is a hex SHA-256.
  'app.company_creation': { request_hash: () => randomBytes(32).toString('hex') },
  'audit.audit_log': { actor_type: () => 'system' },
  'app.session': {
    secret_sha256: () => randomBytes(32).toString('hex'),
    created_at: () => '2026-01-01T00:00:00Z',
    last_seen_at: () => '2026-01-01T00:00:00Z',
    absolute_expires_at: () => '2026-01-01T12:00:00Z',
  },
  // OIDC pre-auth (migration 0014): base64url tokens; at most 10 minutes between created and expiry.
  'app.auth_request': {
    state: () => randomBytes(32).toString('base64url'),
    nonce: () => randomBytes(32).toString('base64url'),
    code_verifier: () => randomBytes(32).toString('base64url'),
    created_at: () => '2026-01-01T00:00:00Z',
    expires_at: () => '2026-01-01T00:10:00Z',
  },
  // Role grants (migration 0016): a known role template; inserted active (no revoke columns).
  'app.user_role': { role: () => 'auditor' },
  'app.account': {
    code: () => String(100_000 + (randomBytes(3).readUIntBE(0, 3) % 900_000)),
    type: () => 'asset',
    subtype: () => 'current_asset',
    normal_balance: () => 'debit',
  },
  // Its generated parent account is an active, postable, non-control asset (overrides above).
  'app.account_system_role': { role: () => 'UNDEPOSITED_FUNDS' },
  // Period-end roles (migration 0062): PREPAYMENTS takes the same active, postable asset account.
  'app.account_system_role_ext': { role: () => 'PREPAYMENTS' },
  'app.dimension': { code: () => `dim_${randomBytes(4).toString('hex')}` },
  'app.dimension_value': { code: () => `v${randomBytes(4).toString('hex')}` },
  // Trigger-computed; the generator only needs to satisfy NOT NULL (the value is replaced).
  'app.dimension_set': { hash: () => '0'.repeat(64) },
  'app.journal_entry': { status: () => 'draft', source_type: () => 'manual_journal' },
  'app.journal_line': { debit: () => '1.0000' },
  // Balance rows (migration 0023): an ISO currency code.
  'app.account_balance': { currency: () => 'AUD' },
  'app.number_series': { code: () => `s_${randomBytes(4).toString('hex')}` },
  'app.party_role': { role: () => 'customer' },
  'app.party_address': { kind: () => 'billing' },
  // An active contact role needs an active party role (trigger); a generated party has none.
  'app.party_contact_role': { role: () => 'billing_to', active: () => 'false' },
  'app.party_bank_account': {
    id: () => randomUUID(),
    bsb: () => '062-000',
    account_number_last3: () => '123',
    account_number_ct: () => '\\x01',
    account_number_iv: () => `\\x${'00'.repeat(12)}`,
    account_number_tag: () => `\\x${'00'.repeat(16)}`,
    dek_wrapped: () => `\\x${'00'.repeat(60)}`,
    kek_id: () => 'k1',
    enc_version: () => '1',
    source: () => 'ui',
  },
  'app.bank_account': {
    id: () => randomUUID(),
    bsb: () => '062-000',
    account_number_last3: () => '678',
    account_number_ct: () => '\\x01',
    account_number_iv: () => `\\x${'00'.repeat(12)}`,
    account_number_tag: () => `\\x${'00'.repeat(16)}`,
    dek_wrapped: () => `\\x${'00'.repeat(60)}`,
    kek_id: () => 'k1',
    enc_version: () => '1',
    currency: () => 'AUD',
  },
  'app.bank_statement': {
    format: () => 'csv',
    file_sha256: () => randomBytes(32).toString('hex'),
  },
  'app.bank_statement_line': { dedupe_key: () => `h:${randomBytes(32).toString('hex')}` },
  // Period control (migration 0018). Overrides are recordable only in an "override" cell: the
  // prerequisite soft-closes the generated period and gives granted_by the finance_admin role.
  'app.period_override': { source_type: () => 'manual_journal' },
  'app.period_reopen_request': { to_status: () => 'soft_closed' },
  'app.period_status_change': { from_status: () => 'open', to_status: () => 'ar_locked' },
  // SoD (migration 0021): known step and rule ids; a recorded exception has no reviewer; a
  // Monday week start. Settings and acknowledgements need an Owner (prerequisites below).
  'app.sod_action': { subject_type: () => 'bill', step: () => 'bill.enter' },
  'app.sod_exception': {
    rule: () => 'SOD_BILL_SELF_APPROVAL',
    subject_type: () => 'bill',
    step: () => 'bill.approve',
    kind: () => 'recorded_exception',
  },
  'app.sod_exception_ack': { week_start: () => '2026-10-19' },
  'app.sod_settings': { report_timezone: () => 'Australia/Sydney' },
  // API tokens (migration 0022): a token-allowed scope, a SHA-256 digest, an expiry within 366
  // days of created_at, which is the database clock (default, and forced for lf_app).
  'app.api_token': {
    scopes: () => '{ar.read}',
    secret_sha256: () => randomBytes(32).toString('hex'),
    expires_at: () => new Date(Date.now() + 30 * 86_400_000).toISOString(),
  },
  // Transactional outbox (migration 0024): dotted topic, snake_case aggregate and handler names.
  'app.outbox_event': { topic: () => 'ledger.entry.posted', aggregate_type: () => 'journal_entry' },
  'app.outbox_inbox': { handler: () => 'test.handler' },
  // Delivery failures and Sync issues (migration 0030): handler/connector names, an error name
  // and kind, an open issue.
  'app.outbox_delivery_failure': {
    handler: () => 'test.handler',
    error_name: () => 'Error',
    error_kind: () => 'unavailable',
    error_code: () => 'SERVER_UNAVAILABLE',
    http_status: () => '503',
  },
  // T-0054: payment batches (currency/total/count CHECKs; an item without a bank account is an exclusion).
  'app.payment_batch': {
    currency: () => 'AUD',
    total: () => '1',
    payment_count: () => '1',
    status: () => 'draft',
  },
  'app.payment_batch_item': {
    amount: () => '1',
    excluded_reason: () => 'NO_VERIFIED_BANK_DETAILS',
  },
  // T-0055: customer refunds (method/status CHECKs; requested, so the nullable entry_id/paid_on stay empty) and
  // their batch lines (an exclusion needs no bank account).
  'app.customer_refund': {
    currency: () => 'AUD',
    amount: () => '1',
    method: () => 'bank_batch',
    status: () => 'requested',
  },
  'app.payment_batch_refund': {
    amount: () => '1',
    excluded_reason: () => 'NO_VERIFIED_BANK_DETAILS',
  },
  // T-0057: bank confirmation of a batch (bank reference length CHECK).
  'app.payment_batch_confirmation': { bank_reference: () => 'BANK-REF-1' },
  // T-0241 (migration 0089): a recorded ABA file and a cancellation (format, length, status CHECKs).
  'app.payment_batch_bank_file': {
    format: () => 'aba',
    file_name: () => 'PB-000001-20261129.aba',
    payment_count: () => '1',
    total: () => '1',
  },
  'app.payment_batch_cancellation': {
    reason: () => 'Cross-tenant seed',
    status_before: () => 'draft',
    release_count: () => '0',
  },
  // T-0060: bank matching (migration 0050) — a rule's JSON definition; a manual match (no rule);
  // a rule suggestion (its rule and account are set by the PREREQUISITES hook below).
  'app.bank_match_rule': {
    definition: () =>
      '{"match": "all", "conditions": [{"field": "text", "op": "contains", "value": "x"}]}',
  },
  'app.bank_match': { source_kind: () => 'journal_entry', method: () => 'manual' },
  'app.bank_match_suggestion': { kind: () => 'rule' },
  // T-0403: a Stripe payout suggestion (kind and basis checked by the 0107 guard; the payout and
  // the line are set by the PREREQUISITES hook below).
  'app.bank_match_entry_suggestion': { source_kind: () => 'stripe_payout', basis: () => 'amount' },
  // T-0080: opening balance at conversion (balance date = conversion date − 1) and its documents
  // (kind, non-zero amount, GST of the same sign, due date not before the document date).
  'app.opening_balance': {
    conversion_date: () => '2026-11-01',
    balance_date: () => '2026-10-31',
  },
  'app.opening_balance_item': {
    kind: () => 'ar',
    amount: () => '1',
    gst_amount: () => '0',
    document_date: () => '2026-10-01',
    due_date: () => '2026-10-31',
  },
  // T-0051: bills inbox and attachments (CHECK-constrained hashes and types).
  'app.bill_inbox_item': {
    message_id: () => `<${randomBytes(6).toString('hex')}@test>`,
    raw_sha256: () => randomBytes(32).toString('hex'),
    status: () => 'new',
  },
  // T-0127: bills inbox IMAP mailbox (migration 0073): a complete sealed password.
  'app.bill_inbox_mailbox': {
    id: () => randomUUID(),
    host: () => `imap-${randomBytes(4).toString('hex')}.example.test`,
    username: () => 'bills@example.test',
    folder: () => 'INBOX',
    password_ct: () => '\\x01',
    password_iv: () => `\\x${'00'.repeat(12)}`,
    password_tag: () => `\\x${'00'.repeat(16)}`,
    password_dek_wrapped: () => `\\x${'00'.repeat(60)}`,
    password_kek_id: () => 'k1',
    password_enc_version: () => '1',
    status: () => 'superseded',
    last_error: () => 'timeout',
    // T-0216 (migration 0082, reserved 0084): oauth_provider is set exactly on oauth2 rows.
    auth_method: () => 'password',
  },
  // T-0216 (migration 0082, reserved 0084): mailbox OAuth pre-authorization (hash, PKCE verifier, 10-minute TTL).
  'app.bill_inbox_oauth_request': {
    id: () => randomUUID(),
    state_sha256: () => randomBytes(32).toString('hex'),
    code_verifier: () => randomBytes(32).toString('base64url'),
    provider: () => 'google',
    username: () => 'bills@example.test',
    folder: () => 'INBOX',
    created_at: () => '2026-01-01T00:00:00Z',
    expires_at: () => '2026-01-01T00:10:00Z',
  },
  // T-0215: inbound address (26-char base32 token, globally unique) and webhook receipts.
  'app.bill_inbox_address': {
    id: () => randomUUID(),
    token: () =>
      [...randomBytes(26)].map((b) => 'abcdefghijklmnopqrstuvwxyz234567'[b % 32]).join(''),
    status: () => 'superseded',
  },
  'app.inbound_webhook_receipt': {
    provider: () => 'mailgun',
    provider_token: () => randomBytes(25).toString('hex'),
  },
  // T-0223 (migration 0093): signed-body delivery receipts (SHA-256 replay key).
  'app.inbound_delivery_receipt': {
    provider: () => 'sendgrid',
    replay_sha256: () => `\\x${randomBytes(32).toString('hex')}`,
  },
  'app.document_attachment': {
    owner_type: () => 'bill_inbox_item',
    content_type: () => 'application/pdf',
    size_bytes: () => '1',
    sha256: () => randomBytes(32).toString('hex'),
  },
  // T-0119: stored document renditions (PDF only, size = octet_length(content)).
  // T-0408 (migration 0106): sha256 must be the hex SHA-256 of content, so both are fixed.
  'app.document_rendition': {
    document_type: () => 'customer_invoice',
    content_type: () => 'application/pdf',
    size_bytes: () => '1',
    content: () => '\\x25',
    sha256: () =>
      createHash('sha256')
        .update(Buffer.from([0x25]))
        .digest('hex'),
    // T-0487 (migration 0120): a version with its printed account recorded, so a generated reissue
    // of it needs no review; the review seed stores its own legacy version (PREREQUISITES).
    remittance_printed: () => 'none',
    document_snapshot: () => '{}',
  },
  // T-0470 (migration 0118): a later version of a stored rendition; same PDF CHECKs as above, a
  // version of at least 2, a known reason, and "none printed" (no bank-account parent needed).
  'app.document_rendition_reissue': {
    document_type: () => 'customer_invoice',
    content_type: () => 'application/pdf',
    size_bytes: () => '1',
    content: () => '\\x25',
    sha256: () =>
      createHash('sha256')
        .update(Buffer.from([0x25]))
        .digest('hex'),
    version: () => '2',
    reason: () => 'remittance_changed',
    remittance_printed: () => 'none',
    document_snapshot: () => '{}',
  },
  // T-0487 (migration 0120): a review of a legacy rendition (its generated parent has no marker);
  // `mismatch` needs no confirmations; reason and digest CHECKs.
  'app.document_rendition_review': {
    document_type: () => 'customer_invoice',
    outcome: () => 'mismatch',
    seller_matches: () => 'false',
    buyer_matches: () => 'false',
    lines_match: () => 'false',
    reason: () => 'cross-tenant seed review',
    snapshot_sha256: () => 'a'.repeat(64),
    sync_issue_ids: () => '{}',
  },
  // T-0050: supplier bills (draft so lines may be inserted; totals CHECKs).
  'app.supplier_bill': {
    status: () => 'draft',
    currency: () => 'AUD',
    net_total: () => '1',
    tax_total: () => '0',
    gross_total: () => '1',
  },
  'app.supplier_bill_line': { tax_code: () => 'GST' },
  // T-0048: write-off record (gross = allowance + expense + GST adjustment).
  'app.bad_debt_write_off': {
    gross: () => '1',
    allowance: () => '1',
    expense: () => '0',
    gst_adjustment: () => '0',
  },
  // T-0047: prepayments and deposits (supply type CHECK; gross = net + tax; amounts > 0).
  'app.customer_prepayment': {
    supply_type: () => 'progressive_periodic',
    gross: () => '1',
    net: () => '1',
    tax: () => '0',
  },
  'app.prepayment_application': { net: () => '1', tax: () => '0' },
  // T-0203: single-supply contracts (basis CHECK, whole cents, gross = net + tax, status CHECK).
  'app.single_supply_contract': {
    gst_basis: () => 'accrual',
    known_net: () => '1',
    reference: () => 'C-1',
  },
  'app.single_supply_attribution': { attributed_tax: () => '1' },
  'app.single_supply_receipt': { gross: () => '1', net: () => '1', tax: () => '0' },
  'app.single_supply_contract_status': { status: () => 'finalised' },
  // T-0204: single-supply finalisation (final_net > 0; no change → change columns zero, NULLs empty).
  'app.single_supply_finalisation': {
    final_net: () => '1',
    price_change_net: () => '0',
    price_change_tax: () => '0',
  },
  // T-0217: single-supply cancellation (decision CHECK; no entry → zero decrease) and refund.
  'app.single_supply_cancellation': {
    refund_decision: () => 'agreed',
    reason: () => 'Cancelled',
    decrease_net: () => '0',
    decrease_tax: () => '0',
  },
  'app.single_supply_refund': {
    gross: () => '1',
    net: () => '1',
    tax: () => '0',
    reason: () => 'Refund',
  },
  // T-0231: receipt reversal (reason; treatment matches its period: equal dates → same_period)
  // and the attribution renewal (whole cents).
  'app.single_supply_receipt_reversal': {
    reason: () => 'Reversed',
    bas_treatment: () => 'same_period',
  },
  'app.single_supply_attribution_renewal': { attributed_tax: () => '1' },
  // T-0232: contract variation (non-zero whole-cent change; no entry → change_tax 0; reason).
  'app.single_supply_variation': {
    varied_net: () => '1',
    change_net: () => '1',
    change_tax: () => '0',
    reason: () => 'Varied',
  },
  'app.sales_invoice_deposit': { net: () => '1', tax: () => '0' },
  // T-0293: adjustment note (known source type; gross = net + tax; issued on the source date).
  'app.adjustment_note': {
    source_type: () => 'single_supply_variation',
    decrease_net: () => '1',
    decrease_tax: () => '0',
    decrease_gross: () => '1',
    issue_date: () => '2026-11-01',
    source_date: () => '2026-11-01',
    reason: () => 'Decrease',
    adjusts: () => 'GST attributed',
  },
  // T-0419: BAS lodgement (lodged after the period end). T-0464 re-review 2: each lodgement seeded
  // is a month earlier than the one before (October 2026 first), so a row with two lodgements
  // (an included correction names an earlier lodged BAS) gets two distinct periods.
  'app.bas_lodgement': {
    period_from: () => seededLodgementMonth(true),
    period_to: () => seededLodgementMonth(false),
    lodged_on: () => '2026-11-21',
  },
  // T-0457: lodged BAS snapshot (origin, label code, treatment and source CHECKs; positive amounts).
  'app.bas_lodgement_snapshot': { origin: () => 'at_lodgement' },
  'app.bas_lodgement_snapshot_label': { label: () => 'G1', amount: () => '1' },
  'app.bas_lodgement_snapshot_decrease': {
    treatment: () => 'excluded',
    source_type: () => 'single_supply_variation',
    decrease_net: () => '1',
    decrease_tax: () => '1',
  },
  // T-0528: the warning kept with a recorded BAS (kind CHECK; missing days before the start).
  'app.bas_lodgement_books_start': {
    kind: () => 'opening_balance',
    starts_on: () => '2026-09-01',
    missing_from: () => '2026-07-01',
    missing_to: () => '2026-08-31',
  },
  // T-0464: lodgement statement (kind and revision CHECKs; day after the generated period; a
  // reason for an entered statement; version 1).
  'app.bas_lodgement_statement': {
    kind: () => 'entered',
    version: () => '1',
    lodged_on: () => '2026-11-21',
    reason: () => 'As lodged',
    // T-0464 review 1 B1: statements hold presented labels.
    label_form: () => 'presented',
  },
  'app.bas_lodgement_statement_label': { label: () => 'G1', amount: () => '1' },
  'app.bas_lodgement_statement_decrease': {
    treatment: () => 'excluded',
    source_type: () => 'single_supply_variation',
    decrease_net: () => '1',
    decrease_tax: () => '1',
  },
  // T-0464 re-review 2 (migration 0121): a label correction (item key and amount CHECKs).
  'app.bas_lodgement_included_correction': { item_key: () => 'labels', amount: () => '1' },
  // T-0465 (migration `ar_bas_lodged_period_changes`): basis and counts; an entry input; an answer
  // that names a later BAS period (answer, change key and reason CHECKs).
  'app.bas_lodgement_input_set': {
    basis: () => 'accrual',
    entry_count: () => '1',
    allocation_count: () => '0',
    included_count: () => '0',
  },
  'app.bas_lodgement_input': { kind: () => 'entry' },
  'app.bas_lodged_change_answer': {
    change_key: () => 'entry:01900000-0000-7000-8000-000000000465',
    answer: () => 'included_later',
    later_from: () => '2026-12-01',
    later_to: () => '2026-12-31',
    reason: () => 'Included in a later BAS',
  },
  // T-0046: customer receipts (method CHECK, amount > 0).
  'app.customer_receipt': { method: () => 'eft', amount: () => '1' },
  // T-0045: credit notes (reason CHECK; gross > 0; draft so lines may be inserted).
  'app.credit_note': {
    status: () => 'draft',
    reason_code: () => 'goodwill',
    net_total: () => '1',
    tax_total: () => '0',
    gross_total: () => '1',
  },
  'app.credit_note_line': {
    invoice_line_no: () => '1',
    net: () => '1',
    tax: () => '0',
    gross: () => '1',
  },
  // T-0043: billable lines and batches (CHECK-constrained codes).
  'app.billing_line': { quantity: () => '1', tax_code: () => 'GST', status: () => 'pending' },
  'app.billing_batch': { billing_format: () => 'BATCH', status: () => 'preview' },
  'app.billing_batch_item': { status: () => 'preview' },
  // T-0042: sent document emails (purpose CHECK; at least one To address).
  'app.email_delivery': {
    purpose: () => 'invoice',
    to_addrs: () => '{to@example.test}',
  },
  // T-0073: Stripe payment links (CHECK-constrained Stripe id, https URL, cents, status pairing).
  'app.stripe_payment_link': {
    amount_due: () => '1.00',
    currency: () => 'AUD',
    stripe_id: () => `plink_${randomBytes(6).toString('hex')}`,
    url: () => `https://buy.stripe.com/test_${randomBytes(6).toString('hex')}`,
    idempotency_key: () => `lf-plink-v1-${randomBytes(6).toString('hex')}`,
    status: () => 'active',
  },
  // T-0074: Stripe events acted on and refunds (CHECK-constrained Stripe ids, cents, status).
  'app.stripe_webhook_event': {
    event_id: () => `evt_${randomBytes(6).toString('hex')}`,
    event_type: () => 'payment_intent.succeeded',
    payment_intent_id: () => `pi_${randomBytes(6).toString('hex')}`,
    amount: () => '1.00',
    currency: () => 'AUD',
  },
  'app.stripe_refund': {
    payment_intent_id: () => `pi_${randomBytes(6).toString('hex')}`,
    amount: () => '1.00',
    currency: () => 'AUD',
    stripe_refund_id: () => `re_${randomBytes(6).toString('hex')}`,
    stripe_status: () => 'succeeded',
    idempotency_key: () => `lf-refund-v1-${randomBytes(6).toString('hex')}`,
  },
  // T-0229 (migration 0087, ADR-0112): a recorded Stripe refund that Stripe failed.
  'app.stripe_refund_failure': {
    event_id: () => `evt_${randomBytes(6).toString('hex')}`,
    event_type: () => 'refund.updated',
    stripe_status: () => 'failed',
    failure_reason: () => 'declined',
  },
  // T-0078: a completed close checklist step (step and period status are CHECK-constrained, 0061).
  'app.close_checklist_step': { step: () => 'ar_lock', period_status: () => 'ar_locked' },
  // T-0123: a setup wizard completion record (step 1–10 and outcome are CHECK-constrained, 0065).
  'app.setup_wizard_step': { step: () => '1', outcome: () => 'validated' },
  // T-0075: a Stripe payout record (gross − fee − fee GST = amount, CHECK in migration 0060).
  'app.stripe_payout': {
    stripe_payout_id: () => `po_${randomBytes(6).toString('hex')}`,
    currency: () => 'AUD',
    amount: () => '1.00',
    gross: () => '1.00',
    fee: () => '0',
    fee_gst: () => '0',
  },
  // T-0402: a Stripe payout failure record (migration 0108/0109; regex CHECKs on its Stripe ids).
  'app.stripe_payout_failure': {
    failure_balance_transaction: () => `txn_${randomBytes(6).toString('hex')}`,
    failure_code: () => 'account_closed',
  },
  // T-0041: billing format template records (CHECK-constrained codes; posted needs a series).
  'app.billing_format': {
    code: () => `F_${randomBytes(4).toString('hex').toUpperCase()}`,
    line_source: () => 'manual',
    grouping: () => 'per_account',
    tax_treatment: () => 'exclusive',
    number_series: () => 'ar_invoice_document',
    pdf_layout: () => 'invoice-v1',
    email_template: () => 'invoice',
    payment_link: () => 'none',
    status: () => 'active',
  },
  // T-0040: invoice header and line CHECKs.
  'app.sales_invoice': { status: () => 'draft', pricing: () => 'exclusive', currency: () => 'AUD' },
  'app.sales_invoice_line': { quantity: () => '1', tax_code: () => 'GST' },
  // T-0038: posting profiles, products and Salesforce mapping hooks (CHECK-constrained codes).
  'app.party_posting_profile': {
    code: () => `P_${randomBytes(4).toString('hex').toUpperCase()}`,
    kind: () => 'customer',
    default_tax_code: () => 'GST',
    status: () => 'active',
  },
  'app.product_posting_profile': {
    code: () => `R_${randomBytes(4).toString('hex').toUpperCase()}`,
    default_tax_code: () => 'GST',
    status: () => 'active',
  },
  'app.product': {
    sku: () => `SKU-${randomBytes(4).toString('hex')}`,
    unit_price: () => '1.0000',
    currency: () => 'AUD',
    tax_code: () => 'GST',
    salesforce_product2_id: () => `01t${randomBytes(8).toString('hex').slice(0, 15)}`,
    status: () => 'active',
  },
  'app.salesforce_profile_mapping': {
    kind: () => 'product_family',
    source_value: () => `family-${randomBytes(4).toString('hex')}`,
  },
  // T-0118: a fresh code per row, so generated rows never overlap another range of the same code.
  'app.tax_code': {
    code: () => `T${randomBytes(4).toString('hex').toUpperCase()}`,
    kind: () => 'taxable',
    rate: () => '0.1',
    status: () => 'active',
    effective_from: () => '2000-07-01',
    effective_to: () => '2099-12-31',
  },
  // T-0158 (migration 0067): a known basis and frequency; a random 1st of a month, so two rows of
  // one company never share effective_from.
  'app.tax_settings': {
    effective_from: () =>
      `${String(2000 + (randomBytes(1)[0] ?? 0))}-${String(1 + ((randomBytes(1)[0] ?? 0) % 12)).padStart(2, '0')}-01`,
    gst_basis: () => 'accrual',
    bas_frequency: () => 'quarterly',
  },
  'app.sync_issue': {
    handler: () => 'test.handler',
    connector: () => 'test',
    status: () => 'open',
    error_name: () => 'Error',
    error_kind: () => 'unavailable',
    error_code: () => 'SERVER_UNAVAILABLE',
    http_status: () => '503',
  },
  // Bank-detail changes (migration 0025): a generated notice has no recipient email, which
  // the table allows only as 'no_recipient'. Settings need an Owner (prerequisite below).
  'app.bank_detail_change_notice': { status: () => 'no_recipient' },
  // Remittance account notices (migration 0072, T-0191): same shape; a generated notice has no
  // recipient, which the table allows only as 'no_recipient'.
  'app.remittance_account_notice': { status: () => 'no_recipient' },
  // Security notice deliveries (T-0197, ADR-0092): a sent attempt to a valid address; the notice
  // it belongs to is seeded by the prerequisite below.
  'app.security_notice_delivery': {
    notice_kind: () => 'bank_details_changed',
    outcome: () => 'sent',
    to_addr: () => 'to@example.test',
  },
  // Retry-now of a failed security notice (T-0209, ADR-0097): the released attempt (attempt 1,
  // failed) is seeded by the prerequisite below.
  'app.security_notice_retry': {
    notice_kind: () => 'bank_details_changed',
    after_attempt: () => '1',
  },
  // Acknowledgement of a no-recipient notice (T-0289, ADR-0129): the notice is seeded by the
  // prerequisite below; the note meets the 10-character minimum.
  'app.security_notice_acknowledgement': {
    notice_kind: () => 'bank_details_changed',
    note: () => 'Phoned the supplier on the number on file.',
  },
  // Salesforce Pub/Sub subscriber state (migration 0026): a CDC channel name, a cdc:/event: key,
  // an opaque replay id; a resync request for a rejected replay id has no entity or records.
  'app.salesforce_replay_cursor': { channel: () => '/data/AccountChangeEvent' },
  'app.salesforce_event_inbox': {
    idempotency_key: () => `event:${randomUUID()}`,
    replay_id: () => '\\x01',
  },
  'app.salesforce_resync_request': { reason: () => 'replay_id_invalid' },
  // Processed inbound changes (migration 0048, Line A 0050, T-0065): a settled issue row of a fresh key.
  'app.salesforce_inbound_change': {
    entity_name: () => 'Account',
    record_id: () => `001${randomBytes(8).toString('hex').slice(0, 15)}`,
    commit_number: () => String(randomBytes(4).readUInt32BE()),
    sequence_number: () => '1',
    change_type: () => 'UPDATE',
    transaction_key: () => `tx-${randomUUID()}`,
    source: () => '/data/AccountChangeEvent',
    outcome: () => 'issue',
    target_type: () => 'party',
    issue_code: () => 'TEST_ISSUE',
    issue_message: () => 'test issue',
    duplicate_count: () => '0',
    last_duplicate_source: () => '/data/AccountChangeEvent',
  },
  // Per-object inbound sync mode and polling watermark (migration 0051, T-0066).
  'app.salesforce_sync_object': {
    entity_name: () => `Obj${randomBytes(4).toString('hex')}`,
    mode: () => 'polling',
    poll_interval_seconds: () => '900',
    overlap_seconds: () => '300',
    last_poll_source: () => 'poll:Account',
    last_poll_records: () => '0',
    last_poll_error: () => 'test error',
  },
  // Salesforce billing source (migration 0052, T-0069): trigger setting, mirrored headers/lines.
  // Nightly reconciliation run log (migration 0053): a succeeded run has no error.
  'app.salesforce_reconciliation_run': { outcome: () => 'succeeded' },
  'app.salesforce_billing_settings': {
    invoice_trigger: () => 'opportunity',
    won_stages: () => '{Closed Won}',
  },
  'app.salesforce_billing_source': {
    entity_name: () => 'Opportunity',
    record_id: () => `006${randomBytes(8).toString('hex').slice(0, 15)}`,
    account_record_id: () => `001${randomBytes(8).toString('hex').slice(0, 15)}`,
    currency: () => 'AUD',
  },
  'app.salesforce_billing_source_line': {
    entity_name: () => 'OpportunityLineItem',
    record_id: () => `00k${randomBytes(8).toString('hex').slice(0, 15)}`,
    parent_record_id: () => `006${randomBytes(8).toString('hex').slice(0, 15)}`,
    product2_record_id: () => `01t${randomBytes(8).toString('hex').slice(0, 15)}`,
  },
  // Open items and allocations (migration 0028). Seeded rows (superuser, no tenant set) are
  // stored as generated: an AR item of +1, an allocation of 1 with no FX difference. A row
  // inserted by lf_app is filled and checked by triggers (prerequisites below).
  'app.subledger_entry': { control_role: () => 'AR_CONTROL' },
  'app.allocation': { fx_difference: () => '0' },
  // Manual journals (migration 0029): a draft holds a JSON array of at least two lines.
  'app.manual_journal': { status: () => 'draft', lines: () => '[{}, {}]' },
  // Salesforce JWT bearer connection (migration 0017): a complete sealed key and certificate facts.
  'app.salesforce_connection': {
    id: () => randomUUID(),
    login_url: () => 'https://test.salesforce.com',
    username: () => `integration-${randomBytes(4).toString('hex')}@example.test`,
    consumer_key: () => `3MVG9${randomBytes(8).toString('hex')}`,
    private_key_ct: () => '\\x01',
    private_key_iv: () => `\\x${'00'.repeat(12)}`,
    private_key_tag: () => `\\x${'00'.repeat(16)}`,
    private_key_dek_wrapped: () => `\\x${'00'.repeat(60)}`,
    private_key_kek_id: () => 'k1',
    private_key_enc_version: () => '1',
    cert_not_after: () => '2027-01-01T00:00:00Z',
    cert_sha256: () => randomBytes(32).toString('hex'),
  },
  // Key pair LedgerForce made (migration 0125, T-0518): a sealed key and a certificate-shaped PEM.
  'app.salesforce_key_pair': {
    id: () => randomUUID(),
    private_key_ct: () => '\\x01',
    private_key_iv: () => `\\x${'00'.repeat(12)}`,
    private_key_tag: () => `\\x${'00'.repeat(16)}`,
    private_key_dek_wrapped: () => `\\x${'00'.repeat(60)}`,
    private_key_kek_id: () => 'k1',
    private_key_enc_version: () => '1',
    certificate_pem: () => '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
    cert_sha256: () => randomBytes(32).toString('hex'),
    cert_not_before: () => '2026-01-01T00:00:00Z',
    cert_not_after: () => '2027-01-01T00:00:00Z',
    status: () => 'pending',
  },
};

/**
 * Rows a generated row needs besides its foreign-key parents, created as superuser like those
 * parents, because a trigger checks for them (the rule itself stays intact).
 */
export const PREREQUISITES: Readonly<
  // A hook may also fill a value the generic generator leaves empty (e.g. a nullable foreign key
  // a CHECK constraint requires), by setting it on the row before insert.
  Record<string, (admin: Queryable, row: Map<string, string>) => Promise<void>>
> = {
  // A reissue must supersede the current version of its document (migration 0118 chain trigger):
  // its generated parent is the original, version 1.
  'app.document_rendition_reissue': async (admin, row) => {
    const { rows } = await admin.query<{ id: string }>(
      `SELECT id FROM app.document_rendition
        WHERE tenant_id = $1 AND company_id = $2 AND document_type = $3 AND document_id = $4`,
      [
        row.get('tenant_id'),
        row.get('company_id'),
        row.get('document_type'),
        row.get('document_id'),
      ],
    );
    const original = rows[0]?.id;
    if (!original) throw new Error('cross-tenant seed: reissue without its original');
    row.set('supersedes_id', original);
  },
  // A review names the current legacy version of its document (migration 0120 guard): a version 1
  // without a marker, stored here for a document of its own.
  'app.document_rendition_review': async (admin, row) => {
    const documentId = randomUUID();
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO app.document_rendition
         (tenant_id, company_id, document_type, document_id, file_name, content_type, size_bytes,
          sha256, content)
       VALUES ($1, $2, $3, $4, 'seed.pdf', 'application/pdf', 1, $5, '\\x25'::bytea)
       RETURNING id`,
      [
        row.get('tenant_id'),
        row.get('company_id'),
        row.get('document_type'),
        documentId,
        createHash('sha256')
          .update(Buffer.from([0x25]))
          .digest('hex'),
      ],
    );
    const legacy = rows[0]?.id;
    if (!legacy) throw new Error('cross-tenant seed: no legacy rendition for the review');
    row.set('document_id', documentId);
    row.set('rendition_id', legacy);
  },
  // A Salesforce mapping row must name exactly one target profile (migration 0033): seed a
  // product posting profile of the same company and point the product_family mapping at it.
  'app.salesforce_profile_mapping': async (admin, row) => {
    const tenant = row.get('tenant_id') ?? '';
    const profile = await seedRow(
      admin,
      { schema: 'app', table: 'product_posting_profile', qualified: 'app.product_posting_profile' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([['company_id', row.get('company_id') ?? '']]),
    );
    row.set('product_profile_id', String(profile['id']));
  },
  // Bank details need an active supplier or employee role on the party (migration 0012).
  'app.party_bank_account': async (admin, row) => {
    await admin.query(
      `INSERT INTO app.party_role (tenant_id, company_id, party_id, role) VALUES ($1, $2, $3, 'supplier')
       ON CONFLICT DO NOTHING`,
      [row.get('tenant_id'), row.get('company_id'), row.get('party_id')],
    );
  },
  // Period overrides and settings need a user holding the period permission (migration 0018),
  // and an override needs a period whose status makes the cell "override".
  'app.period_override': async (admin, row) => {
    await grantFinanceAdmin(admin, row.get('tenant_id'), row.get('granted_by'));
    await admin.query(
      `UPDATE app.fiscal_period SET status = 'soft_closed' WHERE tenant_id = $1 AND id = $2`,
      [row.get('tenant_id'), row.get('period_id')],
    );
  },
  'app.period_settings': async (admin, row) => {
    await grantFinanceAdmin(admin, row.get('tenant_id'), row.get('set_by'));
  },
  // SoD settings and weekly acknowledgements need an active Owner (migration 0021).
  'app.sod_settings': async (admin, row) => {
    await grantRole(admin, row.get('tenant_id'), row.get('set_by'), 'owner');
  },
  'app.sod_exception_ack': async (admin, row) => {
    await grantRole(admin, row.get('tenant_id'), row.get('acknowledged_by'), 'owner');
  },
  // An API token's owner must be an active user (migration 0022).
  'app.api_token': async (admin, row) => {
    await admin.query(
      `UPDATE app.app_user SET status = 'active' WHERE tenant_id = $1 AND id = $2`,
      [row.get('tenant_id'), row.get('user_id')],
    );
  },
  // The bank-detail cooling-off setting needs an active Owner too (migration 0025).
  'app.bank_detail_settings': async (admin, row) => {
    await grantRole(admin, row.get('tenant_id'), row.get('set_by'), 'owner');
  },
  // An open item is filled from its journal line, which must be on an account bound to
  // AR_CONTROL (migration 0028): give the generated entry line 1 on the generated account and
  // bind it (re-binding the company's AR_CONTROL if a sibling row bound another account).
  'app.subledger_entry': async (admin, row) => {
    const tenant = row.get('tenant_id');
    const company = row.get('company_id');
    const account = row.get('account_id');
    await admin.query(
      `UPDATE app.account SET is_control = true, postable = true, status = 'active'
        WHERE tenant_id = $1 AND id = $2`,
      [tenant, account],
    );
    await admin.query(
      `INSERT INTO app.account_system_role (tenant_id, company_id, role, account_id)
       VALUES ($1, $2, 'AR_CONTROL', $3)
       ON CONFLICT (tenant_id, company_id, role) DO UPDATE SET account_id = EXCLUDED.account_id`,
      [tenant, company, account],
    );
    // The company's dimension set if it has one (sets are unique per company and hash).
    const existing = await admin.query<{ id: string }>(
      `SELECT id::text FROM app.dimension_set WHERE tenant_id = $1 AND company_id = $2 LIMIT 1`,
      [tenant, company],
    );
    const set =
      existing.rows[0] ??
      (await seedRow(
        admin,
        { schema: 'app', table: 'dimension_set', qualified: 'app.dimension_set' },
        tenant ?? '',
        DEFAULT_ROW_OVERRIDES,
        1,
        new Map([['company_id', company ?? '']]),
      ));
    await asReplica(admin, (q) =>
      q.query(
        // eslint-disable-next-line lf/no-direct-ledger-write -- superuser seed of generated test rows (DL-0189), as the generic seedRow does
        `INSERT INTO app.journal_line (tenant_id, company_id, entry_id, line_no, account_id, debit,
                                       credit, txn_currency, txn_amount, fx_rate, dimension_set_id)
         VALUES ($1, $2, $3, $4, $5, 1, 0, 'AAA', 1, 1, $6)`,
        [tenant, company, row.get('entry_id'), row.get('line_no'), account, set.id],
      ),
    );
  },
  // An allocation pairs a debit item with a credit item of one account, party and currency:
  // turn the generated "to" item into a credit on the "from" item's account (as a seed step,
  // with triggers off; the item guard refuses such an UPDATE otherwise).
  'app.allocation': async (admin, row) => {
    await asReplica(admin, (q) =>
      q.query(
        // eslint-disable-next-line lf/no-direct-ledger-write -- superuser seed of generated test rows (DL-0189), as the generic seedRow does
        `UPDATE app.subledger_entry t
            SET account_id = f.account_id, party_id = f.party_id, currency = f.currency,
                document_date = f.document_date,
                original_amount = -1, open_amount = -1, base_original_amount = -1, base_open_amount = -1
           FROM app.subledger_entry f
          WHERE t.tenant_id = $1 AND t.id = $2 AND f.tenant_id = $1 AND f.id = $3`,
        [row.get('tenant_id'), row.get('to_entry_id'), row.get('from_entry_id')],
      ),
    );
  },
  // A confirmation needs a released batch and the batch's own posted ap_payment entry
  // (migration 0048 insert guard): release the generated batch (draft → released is allowed)
  // and, as a seed step with triggers off, make the generated entry that batch's payment entry.
  'app.payment_batch_confirmation': async (admin, row) => {
    await admin.query(
      `UPDATE app.payment_batch SET status = 'released' WHERE tenant_id = $1 AND id = $2`,
      [row.get('tenant_id'), row.get('batch_id')],
    );
    await asReplica(admin, (q) =>
      q.query(
        // eslint-disable-next-line lf/no-direct-ledger-write -- superuser seed of generated test rows (DL-0189), as the generic seedRow does
        `UPDATE app.journal_entry SET status = 'posted', posted_at = coalesce(posted_at, now()), source_type = 'ap_payment',
                source_id = $3
          WHERE tenant_id = $1 AND id = $2`,
        [row.get('tenant_id'), row.get('entry_id'), row.get('batch_id')],
      ),
    );
  },
  // A bank file is recorded only for a released batch (migration 0089 insert guard): release the
  // generated batch (draft → released is allowed). A cancellation needs a draft batch (generated).
  'app.payment_batch_bank_file': async (admin, row) => {
    await admin.query(
      `UPDATE app.payment_batch SET status = 'released' WHERE tenant_id = $1 AND id = $2`,
      [row.get('tenant_id'), row.get('batch_id')],
    );
  },
  // A match needs a line of its bank account and a posted entry that moves the bank's GL account
  // by the line amount (migration 0050 insert guard): seed a statement and a 1.0000 line on the
  // generated bank account, then, as a seed step with triggers off, post the generated entry with
  // one 1.0000 debit on the bank's GL account. source_kind journal_entry names the entry itself.
  'app.bank_match': async (admin, row) => {
    const tenant = row.get('tenant_id') ?? '';
    const company = row.get('company_id') ?? '';
    const bank = await admin.query<{ gl: string; currency: string }>(
      `SELECT gl_account_id::text AS gl, currency FROM app.bank_account WHERE tenant_id = $1 AND id = $2`,
      [tenant, row.get('bank_account_id')],
    );
    const { gl = '', currency = 'AUD' } = bank.rows[0] ?? {};
    const fixed = new Map([
      ['company_id', company],
      ['bank_account_id', row.get('bank_account_id') ?? ''],
    ]);
    const statement = await seedRow(
      admin,
      { schema: 'app', table: 'bank_statement', qualified: 'app.bank_statement' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([...fixed, ['currency', currency]]),
    );
    const line = await seedRow(
      admin,
      { schema: 'app', table: 'bank_statement_line', qualified: 'app.bank_statement_line' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([...fixed, ['statement_id', String(statement['id'])], ['amount', '1.0000']]),
    );
    row.set('statement_line_id', String(line['id']));
    row.set('source_id', row.get('journal_entry_id') ?? '');
    const set = await seedRow(
      admin,
      { schema: 'app', table: 'dimension_set', qualified: 'app.dimension_set' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([
        ['company_id', company],
        ['hash', randomBytes(32).toString('hex')],
      ]),
    );
    await asReplica(admin, async (q) => {
      await q.query(
        // eslint-disable-next-line lf/no-direct-ledger-write -- superuser seed of generated test rows (DL-0189), as the generic seedRow does
        `UPDATE app.journal_entry SET status = 'posted', posted_at = coalesce(posted_at, now())
          WHERE tenant_id = $1 AND id = $2`,
        [tenant, row.get('journal_entry_id')],
      );
      await q.query(
        // eslint-disable-next-line lf/no-direct-ledger-write -- superuser seed of generated test rows (DL-0189), as the generic seedRow does
        `INSERT INTO app.journal_line (tenant_id, company_id, entry_id, line_no, account_id, debit,
                                       credit, txn_currency, txn_amount, fx_rate, dimension_set_id)
         VALUES ($1, $2, $3, 9001, $4, 1, 0, 'AUD', 1, 1, $5)`,
        [tenant, company, row.get('journal_entry_id'), gl, set['id']],
      );
    });
  },
  // A payout suggestion needs a line of its bank account and a payout of its company that posted
  // its entry (migration 0107 insert guard): seed a statement and a line on the generated bank
  // account and a Stripe payout whose entry is the generated journal entry.
  'app.bank_match_entry_suggestion': async (admin, row) => {
    const tenant = row.get('tenant_id') ?? '';
    const company = row.get('company_id') ?? '';
    const bank = await admin.query<{ currency: string }>(
      `SELECT currency FROM app.bank_account WHERE tenant_id = $1 AND id = $2`,
      [tenant, row.get('bank_account_id')],
    );
    const fixed = new Map([
      ['company_id', company],
      ['bank_account_id', row.get('bank_account_id') ?? ''],
    ]);
    const statement = await seedRow(
      admin,
      { schema: 'app', table: 'bank_statement', qualified: 'app.bank_statement' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([...fixed, ['currency', bank.rows[0]?.currency ?? 'AUD']]),
    );
    const line = await seedRow(
      admin,
      { schema: 'app', table: 'bank_statement_line', qualified: 'app.bank_statement_line' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([...fixed, ['statement_id', String(statement['id'])], ['amount', '1.0000']]),
    );
    row.set('statement_line_id', String(line['id']));
    const payout = await seedRow(
      admin,
      { schema: 'app', table: 'stripe_payout', qualified: 'app.stripe_payout' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([
        ['company_id', company],
        ['entry_id', row.get('journal_entry_id') ?? ''],
      ]),
    );
    row.set('source_id', String(payout['id']));
  },
  // A payout failure needs its company's own GP-027 payout record and its own posted
  // payments_stripe_payout_failure entry dated failed_on whose total is the amount (migration
  // 0108/0109 insert guard, T-0402), and since T-0448 (migration 0113) that entry must be
  // Dr the GP-027 clearing account / Cr the GP-027 bank account, failed_on >= arrival: seed a
  // GP-027 entry (Dr bank 1.00, Cr clearing 1.00) and a payout of 1.00 arriving 2026-11-17 on it,
  // and turn the generated entry into the posted failure entry (Dr clearing 1.00, Cr bank 1.00)
  // (seed step, triggers off).
  'app.stripe_payout_failure': async (admin, row) => {
    const tenant = row.get('tenant_id') ?? '';
    const company = row.get('company_id') ?? '';
    const entry = row.get('entry_id') ?? '';
    row.set('amount', '1.00');
    row.set('failed_on', '2026-11-20');
    const gp027 = await seedRow(
      admin,
      { schema: 'app', table: 'journal_entry', qualified: 'app.journal_entry' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([['company_id', company]]),
    );
    const payout = await seedRow(
      admin,
      { schema: 'app', table: 'stripe_payout', qualified: 'app.stripe_payout' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([
        ['company_id', company],
        ['entry_id', String(gp027['id'])],
        ['arrival_date', '2026-11-17'],
      ]),
    );
    row.set('stripe_payout_id', String(payout['stripe_payout_id']));
    const account = await seedRow(
      admin,
      { schema: 'app', table: 'account', qualified: 'app.account' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([['company_id', company]]),
    );
    const clearing = await seedRow(
      admin,
      { schema: 'app', table: 'account', qualified: 'app.account' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([['company_id', company]]),
    );
    const set = await seedRow(
      admin,
      { schema: 'app', table: 'dimension_set', qualified: 'app.dimension_set' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([
        ['company_id', company],
        ['hash', randomBytes(32).toString('hex')],
      ]),
    );
    await asReplica(admin, async (q) => {
      await q.query(
        // eslint-disable-next-line lf/no-direct-ledger-write -- superuser seed of generated test rows (DL-0189), as the generic seedRow does
        `UPDATE app.journal_entry SET status = 'posted', posted_at = coalesce(posted_at, now()),
                source_type = 'payments_stripe_payout_failure', entry_date = '2026-11-20'
          WHERE tenant_id = $1 AND id = $2`,
        [tenant, entry],
      );
      await q.query(
        // eslint-disable-next-line lf/no-direct-ledger-write -- superuser seed of generated test rows (DL-0189), as the generic seedRow does
        `INSERT INTO app.journal_line (tenant_id, company_id, entry_id, line_no, account_id, debit,
                                       credit, txn_currency, txn_amount, fx_rate, dimension_set_id)
         VALUES ($1, $2, $6, 1, $4, 1, 0, 'AUD', 1, 1, $5),
                ($1, $2, $6, 2, $7, 0, 1, 'AUD', 1, 1, $5),
                ($1, $2, $3, 9001, $7, 1, 0, 'AUD', 1, 1, $5),
                ($1, $2, $3, 9002, $4, 0, 1, 'AUD', 1, 1, $5)`,
        [tenant, company, entry, account['id'], set['id'], gp027['id'], clearing['id']],
      );
    });
  },
  // A book offset (migration 0110 insert guard, T-0436) needs a failed payout of its company whose
  // payout posted debit_entry_id and whose failure posted credit_entry_id, both posted and moving
  // the bank account's GL account by +1 and -1: seed the payout and its failure on the generated
  // entries, then post them with one line each on the bank's GL account (seed step, triggers off).
  'app.bank_book_offset': async (admin, row) => {
    const tenant = row.get('tenant_id') ?? '';
    const company = row.get('company_id') ?? '';
    const debit = row.get('debit_entry_id') ?? '';
    const credit = row.get('credit_entry_id') ?? '';
    const bank = await admin.query<{ gl: string }>(
      `SELECT gl_account_id::text AS gl FROM app.bank_account WHERE tenant_id = $1 AND id = $2`,
      [tenant, row.get('bank_account_id')],
    );
    const payout = await seedRow(
      admin,
      { schema: 'app', table: 'stripe_payout', qualified: 'app.stripe_payout' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([
        ['company_id', company],
        ['entry_id', debit],
      ]),
    );
    const failure = await admin.query<{ id: string }>(
      `INSERT INTO app.stripe_payout_failure (tenant_id, company_id, stripe_payout_id,
         failure_balance_transaction, failure_code, failed_on, amount, entry_id)
       VALUES ($1, $2, $3, $4, 'account_closed', '2026-11-20', 1, $5) RETURNING id::text`,
      [
        tenant,
        company,
        payout['stripe_payout_id'],
        `txn_${randomBytes(6).toString('hex')}`,
        credit,
      ],
    );
    row.set('source_kind', 'stripe_payout_failure');
    row.set('source_id', failure.rows[0]?.id ?? '');
    const set = await seedRow(
      admin,
      { schema: 'app', table: 'dimension_set', qualified: 'app.dimension_set' },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([
        ['company_id', company],
        ['hash', randomBytes(32).toString('hex')],
      ]),
    );
    await asReplica(admin, async (q) => {
      for (const [entry, dr, cr, lineNo] of [
        [debit, 1, 0, 9003],
        [credit, 0, 1, 9004],
      ] as const) {
        await q.query(
          // eslint-disable-next-line lf/no-direct-ledger-write -- superuser seed of generated test rows (DL-0189), as the generic seedRow does
          `UPDATE app.journal_entry SET status = 'posted', posted_at = coalesce(posted_at, now())
            WHERE tenant_id = $1 AND id = $2`,
          [tenant, entry],
        );
        await q.query(
          // eslint-disable-next-line lf/no-direct-ledger-write -- superuser seed of generated test rows (DL-0189), as the generic seedRow does
          `INSERT INTO app.journal_line (tenant_id, company_id, entry_id, line_no, account_id, debit,
                                         credit, txn_currency, txn_amount, fx_rate, dimension_set_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'AUD', 1, 1, $8)`,
          [tenant, company, entry, lineNo, bank.rows[0]?.gl ?? '', dr, cr, set['id']],
        );
      }
    });
  },
  // A rule suggestion names its rule and suggested account (CHECK, migration 0050): seed a rule of
  // the same company and take the rule's account.
  'app.bank_match_suggestion': async (admin, row) => {
    const rule = await seedRow(
      admin,
      { schema: 'app', table: 'bank_match_rule', qualified: 'app.bank_match_rule' },
      row.get('tenant_id') ?? '',
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([['company_id', row.get('company_id') ?? '']]),
    );
    row.set('rule_id', String(rule['id']));
    row.set('account_id', String(rule['account_id']));
  },
  // An opening balance must point at its company's own posted ledger_opening_balance entry dated
  // the balance date (migration 0058 insert guard): make the generated entry that, as a seed step
  // with triggers off.
  'app.opening_balance': async (admin, row) => {
    await asReplica(admin, (q) =>
      q.query(
        // eslint-disable-next-line lf/no-direct-ledger-write -- superuser seed of generated test rows (DL-0189), as the generic seedRow does
        `UPDATE app.journal_entry SET status = 'posted', posted_at = coalesce(posted_at, now()),
                source_type = 'ledger_opening_balance', entry_date = $3
          WHERE tenant_id = $1 AND id = $2`,
        [row.get('tenant_id'), row.get('entry_id'), row.get('balance_date')],
      ),
    );
  },
  // A company bank account needs its GL account to be an asset of subtype bank (migration 0013).
  // Migration 0071 (T-0180): a change names a bank account other than the previous one (NULL),
  // so seed an account of the row's company and name it.
  'app.remittance_account_change': async (admin, row) => {
    const account = await seedRow(
      admin,
      { schema: 'app', table: 'bank_account', qualified: 'app.bank_account' },
      row.get('tenant_id') ?? '',
      DEFAULT_ROW_OVERRIDES,
      1,
      new Map([['company_id', row.get('company_id') ?? '']]),
    );
    row.set('bank_account_id', String(account['id']));
  },
  // A delivery names exactly one notice (T-0197, migration 0075): seed a bank-detail notice of
  // the same tenant and point the row at it.
  'app.security_notice_delivery': async (admin, row) => {
    const notice = await seedRow(
      admin,
      {
        schema: 'app',
        table: 'bank_detail_change_notice',
        qualified: 'app.bank_detail_change_notice',
      },
      row.get('tenant_id') ?? '',
      DEFAULT_ROW_OVERRIDES,
      1,
    );
    row.set('bank_detail_notice_id', String(notice['id']));
  },
  // A retry releases the latest failed attempt of an unsent notice (T-0209, insert guard): seed a
  // bank-detail notice of the same tenant and its failed attempt 1, and point the row at them.
  'app.security_notice_retry': async (admin, row) => {
    const tenant = row.get('tenant_id') ?? '';
    const notice = await seedRow(
      admin,
      {
        schema: 'app',
        table: 'bank_detail_change_notice',
        qualified: 'app.bank_detail_change_notice',
      },
      tenant,
      DEFAULT_ROW_OVERRIDES,
      1,
    );
    await admin.query(
      `INSERT INTO app.security_notice_delivery
         (tenant_id, notice_kind, bank_detail_notice_id, attempt, outcome, to_addr, subject,
          error_name, next_attempt_at)
       VALUES ($1, 'bank_details_changed', $2, 1, 'failed', 'to@example.test', 'Security notice',
               'Error', clock_timestamp() + interval '1 minute')`,
      [tenant, notice['id']],
    );
    row.set('bank_detail_notice_id', String(notice['id']));
    row.delete('remittance_notice_id');
  },
  // An acknowledgement names one no-recipient notice of its tenant (T-0289): seed a bank-detail
  // notice (generated as no_recipient) and point the row at it.
  'app.security_notice_acknowledgement': async (admin, row) => {
    const notice = await seedRow(
      admin,
      {
        schema: 'app',
        table: 'bank_detail_change_notice',
        qualified: 'app.bank_detail_change_notice',
      },
      row.get('tenant_id') ?? '',
      DEFAULT_ROW_OVERRIDES,
      1,
    );
    row.set('bank_detail_notice_id', String(notice['id']));
    row.delete('remittance_notice_id');
    // The acknowledger must be an active Owner or Finance Admin (insert guard).
    await grantRole(admin, row.get('tenant_id'), row.get('acknowledged_by'), 'owner');
  },
  // Migration 0077 (T-0189, ADR-0091): a resend's key is fixed by its id; seeded unconfirmed. Its
  // refund must be an approved, requested Stripe refund (insert guard): make the generated parent
  // one (method is immutable for lf_app, so as a seed step with triggers off) and approve it.
  'app.customer_refund_stripe_resend': async (admin, row) => {
    row.set('idempotency_key', `lf-refund-v3-${row.get('id') ?? ''}`);
    row.delete('confirmed_by');
    row.delete('confirmed_at');
    const tenant = row.get('tenant_id') ?? '';
    const refund = row.get('refund_id') ?? '';
    await asReplica(admin, (q) =>
      q.query(
        `UPDATE app.customer_refund SET method = 'stripe', status = 'requested'
          WHERE tenant_id = $1 AND id = $2`,
        [tenant, refund],
      ),
    );
    await admin.query(
      `INSERT INTO app.customer_refund_approval (tenant_id, company_id, refund_id, approved_by)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [tenant, row.get('company_id'), refund, row.get('requested_by')],
    );
  },
  // T-0457 L1 (migration 0117): a snapshot row can be added only while its snapshot declares more
  // rows than it has, and a decrease row must name a real decrease of the company. The generated
  // parent snapshot declares none, so raise its counts (superuser, triggers off: the snapshot is
  // otherwise immutable) and, for a decrease, seed a variation posted by the row's entry.
  'app.bas_lodgement_snapshot_label': async (admin, row) => {
    await openSnapshot(admin, row);
  },
  'app.bas_lodgement_snapshot_decrease': async (admin, row) => {
    await openSnapshot(admin, row);
    await asReplica(admin, async (q) => {
      const v = await seedRow(
        q,
        {
          schema: 'app',
          table: 'single_supply_variation',
          qualified: 'app.single_supply_variation',
        },
        row.get('tenant_id') ?? '',
        DEFAULT_ROW_OVERRIDES,
        1,
        new Map([
          ['company_id', row.get('company_id') ?? ''],
          ['entry_id', row.get('entry_id') ?? ''],
        ]),
      );
      row.set('source_type', 'single_supply_variation');
      row.set('source_id', String(v['id']));
    });
  },
  // T-0464 (migration 0121): as for snapshot rows, open the generated statement and, for a
  // decrease, seed a variation posted by the row's entry.
  'app.bas_lodgement_statement_label': async (admin, row) => {
    await openStatement(admin, row);
  },
  'app.bas_lodgement_statement_decrease': async (admin, row) => {
    await openStatement(admin, row);
    await asReplica(admin, async (q) => {
      const v = await seedRow(
        q,
        {
          schema: 'app',
          table: 'single_supply_variation',
          qualified: 'app.single_supply_variation',
        },
        row.get('tenant_id') ?? '',
        DEFAULT_ROW_OVERRIDES,
        1,
        new Map([
          ['company_id', row.get('company_id') ?? ''],
          ['entry_id', row.get('entry_id') ?? ''],
        ]),
      );
      row.set('source_type', 'single_supply_variation');
      row.set('source_id', String(v['id']));
    });
  },
  // T-0464 re-review 2: an included correction is stored with its statement, as for labels.
  'app.bas_lodgement_included_correction': async (admin, row) => {
    await asReplica(admin, async (q) => {
      // The generated statement is moved to the row's lodgement (the guard checks it), which
      // exists with that company: the statement stays consistent.
      await q.query(
        `UPDATE app.bas_lodgement_statement
            SET correction_count = 1000, company_id = $3, lodgement_id = $4
          WHERE tenant_id = $1 AND id = $2`,
        [
          row.get('tenant_id'),
          row.get('record_id'),
          row.get('company_id'),
          row.get('lodgement_id'),
        ],
      );
    });
  },
  'app.bank_account': async (admin, row) => {
    await admin.query(`UPDATE app.account SET subtype = 'bank' WHERE tenant_id = $1 AND id = $2`, [
      row.get('tenant_id'),
      row.get('gl_account_id'),
    ]);
  },
};

/** Let rows be added to a generated snapshot (superuser seed step only; migration 0117). */
async function openSnapshot(admin: Queryable, row: Map<string, string>): Promise<void> {
  await asReplica(admin, (q) =>
    q.query(
      `UPDATE app.bas_lodgement_snapshot SET label_count = 1000, decrease_count = 1000
        WHERE tenant_id = $1 AND id = $2`,
      [row.get('tenant_id'), row.get('snapshot_id')],
    ),
  );
}

/** Let rows be added to a generated statement (superuser seed step only; migration 0121). */
async function openStatement(admin: Queryable, row: Map<string, string>): Promise<void> {
  await asReplica(admin, (q) =>
    q.query(
      `UPDATE app.bas_lodgement_statement SET label_count = 1000, decrease_count = 1000
        WHERE tenant_id = $1 AND id = $2`,
      [row.get('tenant_id'), row.get('statement_id')],
    ),
  );
}

/** Run `fn` in one transaction with triggers off (superuser seed step only; lf_app cannot). */
async function asReplica(admin: Queryable, fn: (q: Queryable) => Promise<unknown>): Promise<void> {
  const client = isPool(admin) ? await admin.connect() : admin;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await fn(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    if (isPool(admin)) (client as pg.PoolClient).release();
  }
}

/** Activate a generated user and give it the Finance Admin role (period permissions). */
async function grantFinanceAdmin(
  admin: Queryable,
  tenantId: string | undefined,
  userId: string | undefined,
): Promise<void> {
  await grantRole(admin, tenantId, userId, 'finance_admin');
}

/** Activate a generated user and give it `role` (unless it already holds it). */
async function grantRole(
  admin: Queryable,
  tenantId: string | undefined,
  userId: string | undefined,
  role: string,
): Promise<void> {
  await admin.query(`UPDATE app.app_user SET status = 'active' WHERE tenant_id = $1 AND id = $2`, [
    tenantId,
    userId,
  ]);
  await admin.query(
    `INSERT INTO app.user_role (tenant_id, user_id, role)
     SELECT $1, $2, $3
      WHERE NOT EXISTS (SELECT 1 FROM app.user_role WHERE tenant_id = $1 AND user_id = $2
                          AND role = $3 AND revoked_at IS NULL)`,
    [tenantId, userId, role],
  );
}

export async function discoverTenantTables(db: Queryable): Promise<TableRef[]> {
  const { rows } = await db.query<{ schema: string; table: string }>(`
    SELECT c.table_schema AS schema, c.table_name AS table
      FROM information_schema.columns c
      JOIN information_schema.tables t USING (table_schema, table_name)
     WHERE c.column_name = 'tenant_id'
       AND t.table_type = 'BASE TABLE'
       AND c.table_schema NOT IN ('pg_catalog', 'information_schema')
       AND c.table_schema NOT LIKE 'pg\\_%'
     ORDER BY 1, 2`);
  return rows.map((r) => ({ ...r, qualified: `${r.schema}.${r.table}` }));
}

export interface RlsViolation {
  table: string;
  problems: string[];
}

export async function findRlsViolations(db: Queryable): Promise<RlsViolation[]> {
  const { rows } = await db.query<{
    qualified: string;
    rls: boolean;
    force: boolean;
    policies: number;
    has_tenant: boolean;
    app_truncate: boolean;
    app_trigger: boolean;
    app_owner: boolean;
  }>(
    `
    WITH candidates AS (
      SELECT c.oid, n.nspname, c.relname
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p')
         AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
         AND (n.nspname = ANY($1::text[])
              OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                           AND a.attname = 'tenant_id' AND NOT a.attisdropped))
    )
    SELECT k.nspname || '.' || k.relname AS qualified,
           c.relrowsecurity AS rls,
           c.relforcerowsecurity AS force,
           (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = k.oid) AS policies,
           EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = k.oid
                     AND a.attname = 'tenant_id' AND NOT a.attisdropped) AS has_tenant,
           has_table_privilege('lf_app', k.oid, 'TRUNCATE') AS app_truncate,
           has_table_privilege('lf_app', k.oid, 'TRIGGER') AS app_trigger,
           pg_get_userbyid(c.relowner) = 'lf_app' AS app_owner
      FROM candidates k JOIN pg_class c ON c.oid = k.oid
     ORDER BY 1`,
    [RLS_SCHEMAS],
  );
  const out: RlsViolation[] = [];
  for (const r of rows) {
    const problems: string[] = [];
    if (!r.rls) problems.push('RLS not enabled');
    if (!r.force) problems.push('RLS not forced');
    if (r.policies === 0) problems.push('no policy');
    if (!r.has_tenant && !GLOBAL_TABLES.includes(r.qualified)) {
      problems.push('no tenant_id column and not in GLOBAL_TABLES');
    }
    if (r.app_truncate) problems.push('lf_app has TRUNCATE (bypasses RLS)');
    if (r.app_trigger) problems.push('lf_app has TRIGGER');
    if (r.app_owner) problems.push('owned by lf_app');
    if (problems.length > 0) out.push({ table: r.qualified, problems });
  }
  // Views (ADR-0061): a view runs with its owner's rights unless security_invoker is set, so a
  // view in app/audit, or one exposing tenant_id, must be security_invoker to keep caller RLS.
  const views = await db.query<{ qualified: string }>(
    `SELECT n.nspname || '.' || c.relname AS qualified
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'v'
        AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
        AND (n.nspname = ANY($1::text[])
             OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                          AND a.attname = 'tenant_id' AND NOT a.attisdropped))
        AND NOT coalesce('security_invoker=true' = ANY(c.reloptions)
                         OR 'security_invoker=on' = ANY(c.reloptions), false)
      ORDER BY 1`,
    [RLS_SCHEMAS],
  );
  for (const v of views.rows) {
    out.push({
      table: v.qualified,
      problems: ["view is not security_invoker (would bypass the caller's RLS)"],
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Generic row generation from the catalog

interface ColumnInfo {
  name: string;
  udt: string;
  required: boolean; // NOT NULL, no default, not identity/generated
  insertable: boolean; // not identity ALWAYS / generated
  maxLen: number | null;
}

interface ForeignKey {
  columns: string[];
  ref: TableRef;
  refColumns: string[];
}

async function columnsOf(db: Queryable, t: TableRef): Promise<ColumnInfo[]> {
  const { rows } = await db.query<{
    name: string;
    udt: string;
    nullable: string;
    def: string | null;
    identity: string;
    identity_gen: string | null;
    generated: string;
    max_len: number | null;
  }>(
    `SELECT column_name AS name, udt_name AS udt, is_nullable AS nullable, column_default AS def,
            is_identity AS identity, identity_generation AS identity_gen, is_generated AS generated,
            character_maximum_length AS max_len
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY ordinal_position`,
    [t.schema, t.table],
  );
  return rows.map((r) => {
    const insertable = r.generated !== 'ALWAYS' && r.identity_gen !== 'ALWAYS';
    return {
      name: r.name,
      udt: r.udt,
      insertable,
      required: insertable && r.nullable === 'NO' && r.def === null && r.identity !== 'YES',
      maxLen: r.max_len,
    };
  });
}

async function foreignKeysOf(db: Queryable, t: TableRef): Promise<ForeignKey[]> {
  const { rows } = await db.query<{
    cols: string[];
    rschema: string;
    rtable: string;
    rcols: string[];
  }>(
    `SELECT array(SELECT a.attname FROM unnest(k.conkey) WITH ORDINALITY u(n, i)
                    JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.n ORDER BY u.i)::text[] AS cols,
            rn.nspname AS rschema, rc.relname AS rtable,
            array(SELECT a.attname FROM unnest(k.confkey) WITH ORDINALITY u(n, i)
                    JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.n ORDER BY u.i)::text[] AS rcols
       FROM pg_constraint k
       JOIN pg_class rc ON rc.oid = k.confrelid
       JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE k.contype = 'f' AND k.conrelid = format('%I.%I', $1::text, $2::text)::regclass`,
    [t.schema, t.table],
  );
  return rows.map((r) => ({
    columns: r.cols,
    ref: { schema: r.rschema, table: r.rtable, qualified: `${r.rschema}.${r.rtable}` },
    refColumns: r.rcols,
  }));
}

function valueFor(t: TableRef, c: ColumnInfo): string {
  const rnd = randomBytes(4).toString('hex');
  if (c.udt.startsWith('_')) return '{}';
  switch (c.udt) {
    case 'uuid':
      return randomUUID();
    case 'text':
    case 'varchar':
    case 'citext':
      return `x-${rnd}`.slice(0, c.maxLen ?? 64);
    case 'bpchar':
      return 'A'.repeat(c.maxLen ?? 1);
    case 'int2':
    case 'int4':
    case 'int8':
    case 'numeric':
      return '1';
    case 'bool':
      return 'false';
    case 'timestamptz':
    case 'timestamp':
      return new Date().toISOString();
    case 'date':
      return '2026-01-01';
    case 'json':
    case 'jsonb':
      return '{}';
    case 'inet':
      return '192.0.2.1';
    case 'bytea':
      return '\\x00';
    default:
      throw new Error(
        `cross-tenant row generator: no value for ${t.qualified}.${c.name} (${c.udt}); add it to DEFAULT_ROW_OVERRIDES`,
      );
  }
}

const quoteIdent = (s: string): string => `"${s.replace(/"/g, '""')}"`;
const quoteTable = (t: TableRef): string => `${quoteIdent(t.schema)}.${quoteIdent(t.table)}`;

/**
 * Build insertable column values for one row of `t` owned by `tenantId`. Required foreign-key
 * parents are created (as superuser) for the same tenant.
 */
export async function buildRow(
  admin: Queryable,
  t: TableRef,
  tenantId: string,
  overrides: Overrides = DEFAULT_ROW_OVERRIDES,
  depth = 0,
  fixed: ReadonlyMap<string, string> = new Map(),
): Promise<Map<string, string>> {
  if (depth > 8) throw new Error(`cross-tenant row generator: FK chain too deep at ${t.qualified}`);
  const cols = await columnsOf(admin, t);
  const fks = await foreignKeysOf(admin, t);
  // `fixed`: values the child already chose for columns this row is referenced by (e.g.
  // company_id shared by several composite foreign keys), so all parents agree.
  const values = new Map<string, string>(fixed);
  const byName = new Map(cols.map((c) => [c.name, c]));

  if (byName.has('tenant_id')) values.set('tenant_id', tenantId);
  for (const fk of fks) {
    // MATCH SIMPLE: a foreign key with any NULL column is not enforced, so a parent is needed
    // only when every column will be non-null (required or already chosen) and some is unset.
    const needed =
      fk.columns.every((c) => values.has(c) || byName.get(c)?.required) &&
      !fk.columns.every((c) => values.has(c));
    if (!needed) continue;
    if (fk.ref.qualified === 'app.tenant') {
      for (const c of fk.columns) values.set(c, tenantId);
      continue;
    }
    const parentFixed = new Map<string, string>();
    fk.columns.forEach((c, i) => {
      const v = values.get(c);
      const rc = fk.refColumns[i];
      if (v !== undefined && rc !== undefined && c !== 'tenant_id') parentFixed.set(rc, v);
    });
    const parent = await seedRow(admin, fk.ref, tenantId, overrides, depth + 1, parentFixed);
    fk.columns.forEach((c, i) => {
      const v = parent[fk.refColumns[i] ?? ''];
      values.set(c, v instanceof Date ? v.toISOString() : String(v));
    });
  }
  const tableOverrides = overrides[t.qualified] ?? {};
  for (const c of cols) {
    if (!c.insertable || values.has(c.name)) continue;
    const o = tableOverrides[c.name];
    if (o) values.set(c.name, o());
    else if (c.required) values.set(c.name, valueFor(t, c));
  }
  await PREREQUISITES[t.qualified]?.(admin, values);
  return values;
}

/** Insert one row for `tenantId` as superuser (bypasses RLS); returns the stored row. */
export async function seedRow(
  admin: Queryable,
  t: TableRef,
  tenantId: string,
  overrides: Overrides = DEFAULT_ROW_OVERRIDES,
  depth = 0,
  fixed: ReadonlyMap<string, string> = new Map(),
): Promise<Record<string, unknown>> {
  if (COMMIT_WITH_COMPANIONS.includes(t.qualified) && isPool(admin)) {
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      const row = await seedRow(client, t, tenantId, overrides, depth, fixed);
      await client.query('COMMIT');
      return row;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  const values = await buildRow(admin, t, tenantId, overrides, depth, fixed);
  const cols = [...values.keys()];
  const { rows } = await admin.query<Record<string, unknown>>(
    `INSERT INTO ${quoteTable(t)} (${cols.map(quoteIdent).join(', ')})
     VALUES (${cols.map((_, i) => `$${String(i + 1)}`).join(', ')}) RETURNING *`,
    [...values.values()],
  );
  return rows[0] ?? {};
}

// ---------------------------------------------------------------------------------------------
// The generated suite

interface SuiteDb<DB> {
  admin: pg.Pool;
  app: Kysely<DB>;
}

type Attempt<T> = { denied: false; value: T } | { denied: true };

/** Run fn; an insufficient_privilege / RLS violation (SQLSTATE 42501) counts as "denied". */
async function attempt<T>(fn: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { denied: false, value: await fn() };
  } catch (error) {
    if ((error as { code?: string }).code === '42501') return { denied: true };
    throw error;
  }
}

export async function defineCrossTenantSuite<DB>(
  db: SuiteDb<DB>,
  opts: { overrides?: Overrides; expectTables?: readonly string[] } = {},
): Promise<void> {
  const overrides = { ...DEFAULT_ROW_OVERRIDES, ...(opts.overrides ?? {}) };
  const tables = await discoverTenantTables(db.admin);
  const A = randomUUID();
  const B = randomUUID();
  const app = db.app;
  const asTenant = <T>(tenant: string, fn: (trx: Transaction<DB>) => Promise<T>) =>
    withTenant(app, tenant, fn);

  const privilege = async (t: TableRef, priv: string): Promise<boolean> => {
    const { rows } = await db.admin.query<{ p: boolean }>(
      `SELECT has_table_privilege('lf_app', $1::regclass, $2) AS p`,
      [quoteTable(t), priv],
    );
    return rows[0]?.p ?? false;
  };
  const snapshot = async (t: TableRef, tenant: string): Promise<string[]> => {
    const { rows } = await db.admin.query<{ j: string }>(
      `SELECT to_jsonb(x)::text AS j FROM ${quoteTable(t)} x WHERE tenant_id = $1 ORDER BY 1`,
      [tenant],
    );
    return rows.map((r) => r.j);
  };
  const count = async (t: TableRef, tenant: string): Promise<number> => {
    const { rows } = await db.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${quoteTable(t)} WHERE tenant_id = $1`,
      [tenant],
    );
    return rows[0]?.n ?? 0;
  };
  const insertAs = (trx: Transaction<DB>, t: TableRef, values: Map<string, string>) =>
    sql`INSERT INTO ${sql.table(t.qualified)} (${sql.join([...values.keys()].map((c) => sql.ref(c)))})
        VALUES (${sql.join([...values.values()])})`.execute(trx);

  const LODGEMENT: TableRef = {
    schema: 'app',
    table: 'bas_lodgement',
    qualified: 'app.bas_lodgement',
  };
  const INPUT_SET: TableRef = {
    schema: 'app',
    table: 'bas_lodgement_input_set',
    qualified: 'app.bas_lodgement_input_set',
  };
  /**
   * T-0465: rows a guard accepts only in the transaction that recorded their lodgement. The
   * positive control records a lodgement (and, for an input, its set) as tenant A in the same
   * transaction first, then inserts the row; the transaction rolls back.
   */
  const recordInTransaction = async (trx: Transaction<DB>, values: Map<string, string>) => {
    const l = await buildRow(db.admin, LODGEMENT, A, overrides);
    l.set('id', randomUUID());
    await insertAs(trx, LODGEMENT, l);
    values.set('lodgement_id', l.get('id') ?? '');
    values.set('company_id', l.get('company_id') ?? '');
  };
  const IN_TRANSACTION_PARENTS: Record<
    string,
    (trx: Transaction<DB>, values: Map<string, string>) => Promise<void>
  > = {
    'app.bas_lodgement_input_set': recordInTransaction,
    'app.bas_lodgement_input': async (trx, values) => {
      await recordInTransaction(trx, values);
      await insertAs(
        trx,
        INPUT_SET,
        new Map([
          ['tenant_id', A],
          ['company_id', values.get('company_id') ?? ''],
          ['lodgement_id', values.get('lodgement_id') ?? ''],
          ['basis', 'accrual'],
          ['entry_count', '1'],
          ['allocation_count', '0'],
          ['included_count', '0'],
        ]),
      );
    },
  };

  describe('SS-PLAT-04: RLS isolates tenants on every tenant table (generated from information_schema)', () => {
    beforeAll(async () => {
      await db.admin.query(
        `INSERT INTO app.tenant (id, name) VALUES ($1, 'RLS tenant A'), ($2, 'RLS tenant B')`,
        [A, B],
      );
      // Seeding follows foreign keys and so makes many companies per tenant: give A and B a high
      // company limit first (ADR-0150 decision 5). That is their seed row of the limit table.
      await db.admin.query(
        `INSERT INTO app.tenant_company_limit (tenant_id, max_companies) VALUES ($1, 1000), ($2, 1000)`,
        [A, B],
      );
      for (const t of tables) {
        if (t.qualified === 'app.tenant_company_limit') continue;
        await seedRow(db.admin, t, A, overrides);
        await seedRow(db.admin, t, B, overrides);
      }
    });

    it('discovers the tenant-owned tables (suite is not vacuous)', () => {
      expect(tables.length).toBeGreaterThan(0);
      for (const name of opts.expectTables ?? ['app.company', 'app.app_user', 'audit.audit_log']) {
        expect(tables.map((t) => t.qualified)).toContain(name);
      }
    });

    for (const t of tables) {
      describe(t.qualified, () => {
        it('SELECT: tenant A sees only its own rows, in reads and aggregates', async () => {
          const r = await attempt(() =>
            asTenant(A, (trx) =>
              sql<{ total: number; other: number; foreign: number }>`
                SELECT count(*)::int AS total,
                       count(*) FILTER (WHERE tenant_id = ${B})::int AS other,
                       count(*) FILTER (WHERE tenant_id IS DISTINCT FROM ${A})::int AS foreign
                  FROM ${sql.table(t.qualified)}`.execute(trx),
            ),
          );
          if (r.denied) {
            expect(await privilege(t, 'SELECT'), 'denied only because lf_app lacks SELECT').toBe(
              false,
            );
            return;
          }
          const row = r.value.rows[0];
          expect(row?.other).toBe(0);
          expect(row?.foreign).toBe(0);
          expect(row?.total).toBe(await count(t, A)); // positive control: A's rows are visible
          expect(row?.total).toBeGreaterThan(0);
        });

        it('SELECT: without a tenant context nothing is visible', async () => {
          const r = await attempt(() =>
            sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.table(t.qualified)}`.execute(
              app,
            ),
          );
          if (!r.denied) expect(r.value.rows[0]?.n).toBe(0);
        });

        it("UPDATE: tenant A cannot change tenant B's rows", async () => {
          const before = await snapshot(t, B);
          const r = await attempt(() =>
            asTenant(A, (trx) =>
              sql`UPDATE ${sql.table(t.qualified)} SET tenant_id = tenant_id WHERE tenant_id = ${B}`.execute(
                trx,
              ),
            ),
          );
          if (!r.denied) expect(r.value.numAffectedRows ?? 0n).toBe(0n);
          expect(await snapshot(t, B)).toEqual(before);
        });

        it('UPDATE: tenant A cannot move its own rows into tenant B', async () => {
          const before = await count(t, B);
          const r = await attempt(() =>
            asTenant(A, (trx) =>
              sql`UPDATE ${sql.table(t.qualified)} SET tenant_id = ${B} WHERE tenant_id = ${A}`.execute(
                trx,
              ),
            ),
          );
          expect(r.denied).toBe(true);
          expect(await count(t, B)).toBe(before);
        });

        it("DELETE: tenant A cannot delete tenant B's rows", async () => {
          const before = await snapshot(t, B);
          const r = await attempt(() =>
            asTenant(A, (trx) =>
              sql`DELETE FROM ${sql.table(t.qualified)} WHERE tenant_id = ${B}`.execute(trx),
            ),
          );
          if (!r.denied) expect(r.value.numAffectedRows ?? 0n).toBe(0n);
          expect(await snapshot(t, B)).toEqual(before);
        });

        it('TRUNCATE: lf_app cannot truncate (TRUNCATE ignores RLS)', async () => {
          const before = await snapshot(t, B);
          const r = await attempt(() =>
            asTenant(A, (trx) => sql`TRUNCATE ${sql.table(t.qualified)}`.execute(trx)),
          );
          expect(r.denied).toBe(true);
          expect(await snapshot(t, B)).toEqual(before);
        });

        it('INSERT: tenant A cannot insert a row owned by tenant B', async () => {
          const values = await buildRow(db.admin, t, B, overrides);
          const before = await count(t, B);
          const r = await attempt(() => asTenant(A, (trx) => insertAs(trx, t, values)));
          expect(r.denied).toBe(true);
          expect(await count(t, B)).toBe(before);
        });

        it('INSERT (positive control): tenant A can insert its own row when granted INSERT', async () => {
          const values = await buildRow(db.admin, t, A, overrides);
          const before = await count(t, A);
          if (COMMIT_WITH_COMPANIONS.includes(t.qualified)) {
            // Observe inside the transaction, then roll back before the deferred check runs.
            const rollback = new Error('rollback after positive control');
            let seen = -1;
            const r = await attempt(() =>
              asTenant(A, async (trx) => {
                await IN_TRANSACTION_PARENTS[t.qualified]?.(trx, values);
                await insertAs(trx, t, values);
                const n = await sql<{ n: number }>`
                  SELECT count(*)::int AS n FROM ${sql.table(t.qualified)} WHERE tenant_id = ${A}`.execute(
                  trx,
                );
                seen = n.rows[0]?.n ?? -1;
                throw rollback;
              }).catch((error: unknown) => {
                if (error !== rollback) throw error;
              }),
            );
            if (await privilege(t, 'INSERT')) {
              expect(r.denied).toBe(false);
              expect(seen).toBe(before + 1);
            } else {
              expect(r.denied).toBe(true);
            }
            expect(await count(t, A)).toBe(before);
            return;
          }
          const r = await attempt(() => asTenant(A, (trx) => insertAs(trx, t, values)));
          if (await privilege(t, 'INSERT')) {
            expect(r.denied).toBe(false);
            expect(await count(t, A)).toBe(before + 1);
          } else {
            expect(r.denied).toBe(true);
          }
        });
      });
    }

    describe('app.tenant (the tenant table itself)', () => {
      it('tenant A sees exactly its own tenant row', async () => {
        const rows = await asTenant(A, (trx) =>
          sql<{ id: string }>`SELECT id FROM app.tenant`.execute(trx),
        );
        expect(rows.rows.map((r) => r.id)).toEqual([A]);
      });

      it("tenant A cannot update or delete tenant B's row", async () => {
        const upd = await attempt(() =>
          asTenant(A, (trx) =>
            sql`UPDATE app.tenant SET name = 'pwned' WHERE id = ${B}`.execute(trx),
          ),
        );
        if (!upd.denied) expect(upd.value.numAffectedRows ?? 0n).toBe(0n);
        const del = await attempt(() =>
          asTenant(A, (trx) => sql`DELETE FROM app.tenant WHERE id = ${B}`.execute(trx)),
        );
        if (!del.denied) expect(del.value.numAffectedRows ?? 0n).toBe(0n);
        const { rows } = await db.admin.query(`SELECT name FROM app.tenant WHERE id = $1`, [B]);
        expect(rows).toEqual([{ name: 'RLS tenant B' }]);
      });

      it('tenant A cannot create another tenant row', async () => {
        const r = await attempt(() =>
          asTenant(A, (trx) =>
            sql`INSERT INTO app.tenant (id, name) VALUES (${randomUUID()}, 'rogue')`.execute(trx),
          ),
        );
        expect(r.denied).toBe(true);
      });
    });
  });
}
