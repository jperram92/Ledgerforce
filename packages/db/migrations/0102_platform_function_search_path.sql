-- 0102 — Every LedgerForce function resolves names with pg_catalog first and pg_temp last
-- (T-0323; T-0315 security review INFO-3, DL-1302; RQ-0217; DL-1310, DL-1311).
-- Owner: packages/db (platform). Merged as 0102 (T-0322 took 0101; DL-1325); built locally as 0101 because
-- the runner refuses gaps. The lead renumbers at merge (nothing else refers to the number). Any
-- function a migration merged before this one adds must be added to the list below.
--
-- PostgreSQL searches the session's temporary schema for relation and data type names BEFORE
-- pg_catalog unless pg_temp is named in search_path (PostgreSQL 16/17 docs, search_path and
-- "Writing SECURITY DEFINER Functions Safely"). A function without its own search_path runs with
-- the caller's. app.sod_is_superuser() (0021) reads unqualified pg_roles, so a session that may
-- create temp objects could run CREATE TEMP VIEW pg_roles AS SELECT current_user::name rolname,
-- true rolsuper and turn off the database clock stamping of every SoD guard and of the 0100
-- receipt trigger; app.sod_settings_check() (0021) reads unqualified pg_timezone_names. Today only
-- bootstrap/02_database_grants.sql (no TEMPORARY for lf_app or lf_backup) prevents it.
--
-- Audit (RQ-0217 Finding 2): all 154 functions in schemas app and audit after 0100. The 23
-- SECURITY DEFINER functions already pin pg_catalog, pg_temp. Not pinned: 129 functions running
-- with the caller's search_path (90 trigger functions: immutability, balance, hash chain, period,
-- SoD, tenant checks; 32 SQL and 7 other PL/pgSQL helpers), plus app.sod_is_superuser().
-- app.bill_inbox_mailbox_secret_guard() (0083) pins pg_catalog, app, which still searches pg_temp
-- first. None of them names an app or audit object unqualified and none calls an app function
-- unqualified, so pg_catalog, pg_temp changes no resolution except the temp-schema shadowing it
-- is meant to stop.
--
-- Cost: an SQL function with a SET clause is no longer inlined by the planner (clauses.c
-- inline_function); the 32 SQL helpers are called from triggers, CHECK constraints and module
-- queries, never from a row-level security policy, so the effect is a per-call GUC save/restore.
--
-- Forward-only: ALTER FUNCTION … SET and one CREATE OR REPLACE that keeps the contract (same
-- signature, language, volatility and result; EXECUTE grants are kept).

-- 1. The superuser check names the catalog explicitly as well as pinning the path.
CREATE OR REPLACE FUNCTION app.sod_is_superuser() RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false)
$$;

-- 2. The one pinned path that left pg_temp implicit (searched first).
ALTER FUNCTION app.bill_inbox_mailbox_secret_guard() SET search_path = pg_catalog, app, pg_temp;

-- 3. Every other function that ran with the caller's search_path.
ALTER FUNCTION app.abn_is_valid(abn text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.account_balance_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.account_guard_bound() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.account_required_dimensions_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.account_system_role_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.allocation_immutable() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.api_token_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.api_token_insert_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.app_user_check_successor(p_tenant uuid, p_successor uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.app_user_lifecycle_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.app_user_offboard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.approval_assignee(p_user uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.ar_settings_remittance_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.assert_account_fits_role(acct app.account, role text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_account_aba_archived_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_account_gl_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_account_remittance_release() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_detail_change_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_detail_change_notice_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_detail_change_sod_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_detail_cooling_off_hours() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_detail_settings_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_detail_step_up_fresh(p_tenant uuid, p_user uuid, p_session uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_match_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_match_unmatch_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.bank_statement_line_period_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.credit_note_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.credit_note_line_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.customer_refund_approval_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.customer_refund_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.customer_refund_paid_needs_approval() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.customer_refund_stripe_resend_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.dimension_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.dimension_set_canonicalise() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.dimension_set_immutable() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.dimension_set_missing_required(p_account_id uuid, p_set_id uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.dimension_value_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.fiscal_period_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.fiscal_year_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.inbound_delivery_receipt_insert_unlinked() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.inbound_delivery_receipt_link_once() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.journal_assert_balanced(p_tenant uuid, p_entry uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.journal_balance_trigger() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.journal_canonical_v1(p_tenant uuid, p_entry uuid, p_chain_seq bigint, p_prev_hash text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.journal_entry_immutable() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.journal_entry_no_client_chain() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.journal_entry_period_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.journal_line_immutable() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.journal_line_not_chained() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.ledger_no_truncate() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.manual_journal_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.manual_journal_insert_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.manual_journal_sod_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.next_document_number(p_company uuid, p_series text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.note_holds_number(note text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.ns(v text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.number_series_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.opening_balance_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.party_bank_account_holder_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.party_bank_account_status_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.party_contact_role_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.party_payment_eligibility(p_parties uuid[]) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.payment_batch_bank_file_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.payment_batch_cancellation_committed() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.payment_batch_cancellation_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.payment_batch_confirmation_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.payment_batch_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.payment_batch_insert_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.payment_batch_money_out(p_tenant uuid, p_company uuid, p_batch uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.payment_batch_not_cancelled_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.payment_batch_refund_needs_approval() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.payment_batch_refund_requested_only() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.period_current_payout_setting(p_tenant uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.period_decision(status text, source_class text, payout_under_ar_lock text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.period_lock_key(id uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.period_never_removed() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.period_override_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.period_reopen_request_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.period_settings_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.period_status_rank(status text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.permission_known(p text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.remittance_account_change_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.remittance_account_change_sod_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.remittance_account_notice_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.role_allows_audit_read(p_role text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.role_allows_bank_detail_permission(role text, permission text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.role_allows_period_permission(role text, permission text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.role_allows_sod_manage(role text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.role_template_exists(role text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sales_invoice_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sales_invoice_line_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.salesforce_billing_source_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.salesforce_billing_source_line_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.salesforce_inbound_change_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.salesforce_reconciliation_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.salesforce_sync_object_deletes_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.salesforce_sync_object_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.security_notice_acknowledgement_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.security_notice_retry_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sod_action_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sod_exception_ack_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sod_exception_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sod_exception_report(p_week_start date) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sod_never_changed() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sod_report_timezone() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sod_rule_known(rule text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sod_settings_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sod_step_known(step text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.source_type_class(source_type text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.subledger_entry_from_line() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.subledger_entry_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.supplier_bill_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.supplier_bill_line_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.sync_issue_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.system_role_allows(role text, account_type text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.system_role_is_control(role text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.system_role_is_extended(role text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.tax_code_no_overlap() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.token_scope_allowed(p text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.token_scopes_valid(scopes text[]) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.user_has_bank_detail_permission(p_tenant uuid, p_user uuid, p_permission text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.user_has_period_permission(p_tenant uuid, p_user uuid, p_permission text) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.user_is_active(p_user uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.user_may_manage_sod(p_tenant uuid, p_user uuid) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.user_role_grant_check() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.user_role_guard() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.user_role_revoke_sessions() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION app.uuid_generate_v7() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION audit.reject_mutation() SET search_path = pg_catalog, pg_temp;
