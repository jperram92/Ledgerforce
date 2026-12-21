-- 0113 — The Stripe payout failure record is tied to its payout's GP-027 accounts and arrival date
-- (T-0448, the T-0402 security review L2, ADR-0142, GP-061, DL-1621). Owner:
-- packages/connectors/stripe. Reserved as 0113 for this round; the runner refuses gaps and the
-- base ends at 0111, so it is 0112 here until the lead renumbers it at merge (DL-1570 practice).
--
-- A second BEFORE INSERT guard on app.stripe_payout_failure, beside 0108's (which is not
-- touched). Defence in depth under the posting engine (only the engine writes entries of source
-- payments_stripe_payout_failure, and the connector already checks both rules before it posts):
--   1. failed_on is on or after the payout's arrival date (app.stripe_payout.arrival_date);
--   2. the failure entry has exactly two lines: Dr the account GP-027 credited last (the Stripe
--      clearing account) and Cr the account GP-027 debited first (the payout bank account), each
--      for the record's amount and nothing else. The accounts come from the payout's own GP-027
--      entry, never from today's Stripe settings (they may have changed since).
-- Rows of another tenant (or no tenant) are left to RLS, as 0056/0107/0108. Not SECURITY DEFINER;
-- search_path pinned. Forward-only and additive: nothing is dropped, renamed or relaxed.

CREATE FUNCTION app.stripe_payout_failure_lines_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  arrival       date;
  payout_entry  uuid;
  bank_acct     uuid;
  clearing_acct uuid;
  n_lines       integer;
  n_clearing    integer;
  n_bank        integer;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides (as migrations 0056, 0107, 0108)
  END IF;
  SELECT p.arrival_date, p.entry_id INTO arrival, payout_entry FROM app.stripe_payout p
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id
     AND p.stripe_payout_id = NEW.stripe_payout_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Stripe payout % has no GP-027 record in company %', NEW.stripe_payout_id, NEW.company_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stripe_payout_failure_payout';
  END IF;
  IF NEW.failed_on < arrival THEN
    RAISE EXCEPTION 'payout failure of % dated % is before the payout arrival date %',
      NEW.stripe_payout_id, NEW.failed_on, arrival
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stripe_payout_failure_date';
  END IF;
  -- GP-027 writes the bank debit first and the clearing credit last (payout.ts).
  SELECT l.account_id INTO bank_acct FROM app.journal_line l
   WHERE l.tenant_id = NEW.tenant_id AND l.entry_id = payout_entry AND l.debit > 0
   ORDER BY l.line_no ASC LIMIT 1;
  SELECT l.account_id INTO clearing_acct FROM app.journal_line l
   WHERE l.tenant_id = NEW.tenant_id AND l.entry_id = payout_entry AND l.credit > 0
   ORDER BY l.line_no DESC LIMIT 1;
  SELECT count(*),
         count(*) FILTER (WHERE l.account_id = clearing_acct AND l.debit = NEW.amount AND l.credit = 0),
         count(*) FILTER (WHERE l.account_id = bank_acct AND l.credit = NEW.amount AND l.debit = 0)
    INTO n_lines, n_clearing, n_bank
    FROM app.journal_line l
   WHERE l.tenant_id = NEW.tenant_id AND l.entry_id = NEW.entry_id;
  IF bank_acct IS NULL OR clearing_acct IS NULL OR n_lines <> 2 OR n_clearing <> 1 OR n_bank <> 1 THEN
    RAISE EXCEPTION 'the failure entry of payout % must be Dr its GP-027 clearing account / Cr its GP-027 bank account for %',
      NEW.stripe_payout_id, NEW.amount
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stripe_payout_failure_lines';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION app.stripe_payout_failure_lines_guard() IS
  'T-0448 (0113): a payout failure record is Dr the GP-027 clearing / Cr the GP-027 bank account of its payout, dated on or after arrival.';
CREATE TRIGGER stripe_payout_failure_lines_guard BEFORE INSERT ON app.stripe_payout_failure
  FOR EACH ROW EXECUTE FUNCTION app.stripe_payout_failure_lines_guard();
