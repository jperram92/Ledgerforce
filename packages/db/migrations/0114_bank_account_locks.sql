-- 0114 — Bank reconciliation locks in the database (T-0454, DL-1615, T-0446/T-0447 security review
-- DL-1631 L1, L3, L4; DL-1638..DL-1641). Owner: packages/modules/bank.
-- Reserved number 0115; built as file 0114 because 0114 was not on the base yet (the runner refuses
-- gaps). Renumber at merge if another 0114 lands first.
--
-- * L1: app.stripe_payout_lock_key(text) is the one place the Stripe payout advisory-lock key is
--   defined. Its value is unchanged (hashtextextended('stripe_payout:' || id, 0)), so a connector
--   and a guard of two versions still meet during a rolling deploy. The 0112 guard is replaced
--   (CREATE OR REPLACE, forward-only) to call it; the connector's lockPayout calls it too.
-- * L3: the bank-account row lock that the module takes (completeReconciliation, unmatchLine,
--   undoFailedPayoutPair, runMatching, reconcileFailedPayoutPair) is also taken by the database,
--   by app.bank_account_lock_guard(), BEFORE:
--     - INSERT on app.bank_reconciliation (a completion),
--     - UPDATE OF status on app.bank_match (an unmatch; fires before the 0057 guard, name order),
--     - UPDATE on app.bank_book_offset (a pair undo; fires before the 0111 guard, name order).
--   A direct lf_app unmatch or undo therefore waits for a completion in progress, and the 0057 /
--   0111 guards' next statement (a fresh READ COMMITTED snapshot) sees the completed row. Lock
--   order: bank account → statement/line/offset, as in the module; no path takes them the other
--   way round. The mode is FOR NO KEY UPDATE: it conflicts with itself (so the lockers still
--   serialise) but not with the FOR KEY SHARE that a bank_match insert's foreign-key check takes
--   on app.bank_account, which removes the reconcileFailedPayoutPair/recordMatch deadlock (I2).
-- * L4: the guards of 0057, 0110, 0111, 0112 and the lock above rely on READ COMMITTED (each
--   statement takes a fresh snapshot after a lock wait). app.bank_read_committed_guard() refuses a
--   write to app.bank_match, app.bank_book_offset or app.bank_reconciliation from a REPEATABLE
--   READ or SERIALIZABLE transaction (25000, constraint bank_read_committed). The app always uses
--   READ COMMITTED (withTenant); reads at any level are unaffected.
-- Rows of another tenant (or no tenant) are skipped so RLS refuses them, as in 0056/0110/0112.
-- SECURITY INVOKER, search_path pinned. No table, column or grant is added; no ledger write.

CREATE FUNCTION app.stripe_payout_lock_key(payout_id text) RETURNS bigint
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $$ SELECT hashtextextended('stripe_payout:' || payout_id, 0) $$;
COMMENT ON FUNCTION app.stripe_payout_lock_key(text) IS
  'Transaction advisory lock key of a Stripe payout: taken by the connector (lockPayout) and the 0112 bank_match guard (T-0454 L1).';

CREATE OR REPLACE FUNCTION app.bank_match_payout_failure_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  payout_id text;
  posted    date;
  failed    date;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides
  END IF;
  SELECT p.stripe_payout_id INTO payout_id FROM app.stripe_payout p
   WHERE p.tenant_id = NEW.tenant_id AND p.entry_id = NEW.journal_entry_id;
  IF payout_id IS NULL THEN
    RETURN NEW; -- not a payout's GP-027 entry
  END IF;
  -- The connector's payout lock (0114: one key function, shared with lockPayout).
  PERFORM pg_advisory_xact_lock(app.stripe_payout_lock_key(payout_id));
  SELECT l.posted_on INTO posted FROM app.bank_statement_line l
   WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.statement_line_id;
  SELECT x.failed_on INTO failed FROM app.stripe_payout_failure x
   WHERE x.tenant_id = NEW.tenant_id AND x.stripe_payout_id = payout_id AND x.failed_on <= posted;
  IF failed IS NOT NULL THEN
    RAISE EXCEPTION 'PAYOUT_FAILED: Stripe payout % failed on %; its entry % cannot explain a statement line dated %',
      payout_id, failed, NEW.journal_entry_id, posted
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_match_payout_failed';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION app.bank_read_committed_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'bank reconciliation writes need READ COMMITTED (this transaction is %)',
      current_setting('transaction_isolation')
      USING ERRCODE = 'invalid_transaction_state', CONSTRAINT = 'bank_read_committed';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION app.bank_account_lock_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'bank reconciliation writes need READ COMMITTED (this transaction is %)',
      current_setting('transaction_isolation')
      USING ERRCODE = 'invalid_transaction_state', CONSTRAINT = 'bank_read_committed';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides
  END IF;
  PERFORM 1 FROM app.bank_account b
    WHERE b.tenant_id = NEW.tenant_id AND b.id = NEW.bank_account_id
      FOR NO KEY UPDATE;
  RETURN NEW;
END
$$;

-- Completion, unmatch, undo: the bank-account lock (and READ COMMITTED).
CREATE TRIGGER bank_reconciliation_account_lock BEFORE INSERT ON app.bank_reconciliation
  FOR EACH ROW EXECUTE FUNCTION app.bank_account_lock_guard();
CREATE TRIGGER bank_match_account_lock BEFORE UPDATE OF status ON app.bank_match
  FOR EACH ROW EXECUTE FUNCTION app.bank_account_lock_guard();
CREATE TRIGGER bank_book_offset_account_lock BEFORE UPDATE ON app.bank_book_offset
  FOR EACH ROW EXECUTE FUNCTION app.bank_account_lock_guard();

-- Match and pair inserts (0056/0110/0112 guards): READ COMMITTED only, no bank-account lock (a
-- match insert holds its line first; locking the account there would invert the lock order).
-- The "0" in the name makes these fire before every other BEFORE INSERT trigger of the table
-- (name order), so the refusal comes before any lock wait or other check.
CREATE TRIGGER bank_match_0_read_committed BEFORE INSERT ON app.bank_match
  FOR EACH ROW EXECUTE FUNCTION app.bank_read_committed_guard();
CREATE TRIGGER bank_book_offset_0_read_committed BEFORE INSERT ON app.bank_book_offset
  FOR EACH ROW EXECUTE FUNCTION app.bank_read_committed_guard();
