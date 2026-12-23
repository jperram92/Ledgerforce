-- 0115 — app.bank_reconciliation: a completed reconciliation never changes (T-0454 security review
-- F2, DL-1657). Owner: packages/modules/bank.
--
-- 0057 granted lf_app UPDATE (status, reopened_by, reopened_at, reopen_reason) so that a reopen flow
-- would need no schema change, but no trigger guarded it, and 0114's lock and READ COMMITTED check
-- fire on INSERT only. A direct lf_app caller could reopen a reconciliation, unmatch a covered
-- line and set the row back to 'completed' with the reopened_* columns cleared, in one transaction
-- or concurrently with an unmatch, and at REPEATABLE READ. No application code updates this table
-- and the reopen flow (with a reason, DL-0326) is not designed yet.
--
-- This BEFORE UPDATE trigger, for every caller and every column:
-- * refuses a transaction that is not READ COMMITTED (25000, bank_read_committed), as 0114;
-- * takes the bank-account row lock FOR NO KEY UPDATE (as 0114), so an UPDATE waits for a
--   completion, an unmatch or an undo of the account in progress;
-- * refuses any change of any column (23514, bank_reconciliation_immutable); a no-op update
--   passes. A reopen flow will replace this function forward-only (CREATE OR REPLACE) with the
--   transitions it needs (completed → reopened with reason, by and at; reopened final).
-- Corrections to the 0114 header: its READ COMMITTED refusal and its lock now also cover UPDATE
-- of this table (they did not); "no path takes them the other way round" holds for module paths
-- only — a direct UPDATE locks its row before its BEFORE trigger takes the account lock, so a
-- direct caller racing the module can get a detected deadlock (40P01), never a bad state.
-- Rows of another tenant are invisible to lf_app under RLS; the tenant skip mirrors 0114.
-- SECURITY INVOKER, search_path pinned. No table, column or grant is added; no ledger write.

CREATE FUNCTION app.bank_reconciliation_update_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'bank reconciliation writes need READ COMMITTED (this transaction is %)',
      current_setting('transaction_isolation')
      USING ERRCODE = 'invalid_transaction_state', CONSTRAINT = 'bank_read_committed';
  END IF;
  IF OLD.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides
  END IF;
  PERFORM 1 FROM app.bank_account b
    WHERE b.tenant_id = OLD.tenant_id AND b.id = OLD.bank_account_id
      FOR NO KEY UPDATE;
  IF NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'bank reconciliation % (to %) is completed and never changes; no reopen flow exists yet',
      OLD.id, OLD.as_of
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_reconciliation_immutable';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER bank_reconciliation_update_guard BEFORE UPDATE ON app.bank_reconciliation
  FOR EACH ROW EXECUTE FUNCTION app.bank_reconciliation_update_guard();
