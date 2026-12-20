-- 0109 — A Stripe payout that fails after it was paid (T-0402, RQ-0248, ADR-0142, GP-061,
-- DL-1567..DL-1570). Owners: packages/ledger (source type) and packages/connectors/stripe
-- (failure record). Reserved as 0109 for this round; the runner refuses gaps and the base ends at
-- 0107, so it is 0108 here until the lead renumbers it at merge (as 0087 was).
--
-- 1. Source type payments_stripe_payout_failure, period class `payout` (as GP-027): replaces the
--    body of app.source_type_class() from 0058 with the same CASE plus this one type, and keeps the
--    0102 search_path pin (period-matrix.ts SOURCE_TYPES is the mirror; period-control.db.test.ts
--    proves they agree for every cell).
-- 2. app.stripe_payout_failure: one row per Stripe payout (app.stripe_payout) that Stripe reported
--    `failed`, written in the same transaction as its GP-061 entry: the failure balance transaction
--    (`payout_failure`, UNIQUE), Stripe's failure_code, the failure date (= the entry date), the
--    amount (= the payout amount = the entry's total) and the entry. One per payout (UNIQUE: the
--    webhook and the nightly sweep can never both post it). Append-only for lf_app.
--    The guard (BEFORE INSERT; rows of another tenant are left to RLS, as 0056/0107) requires the
--    payout to be the company's own recorded GP-027 payout, the entry to be the company's own
--    posted payments_stripe_payout_failure entry dated failed_on, and the amount to equal both the
--    payout amount and the entry's total.
-- 3. Tenant-owned: RLS ENABLE + FORCE, tenant_isolation, lf_app SELECT and INSERT only. Forward-only
--    and additive: nothing is dropped, renamed or relaxed.

CREATE OR REPLACE FUNCTION app.source_type_class(source_type text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN source_type IN ('ar_invoice', 'ar_credit_note', 'ar_receipt', 'ar_refund', 'ar_write_off',
                         'ar_prepayment', 'ar_prepayment_application', 'payments_stripe_charge',
                         'ar_recovery') THEN 'ar'
    WHEN source_type IN ('ap_bill', 'ap_payment', 'payroll_pay_run', 'payroll_net_pay_batch',
                         'payroll_super_payment', 'payroll_sgc_assessment') THEN 'ap'
    WHEN source_type IN ('payments_stripe_payout', 'payments_stripe_tax_invoice',
                         'payments_stripe_payout_failure') THEN 'payout'
    WHEN source_type IN ('manual_journal', 'ar_ecl_adjustment', 'ledger_accrual',
                         'ledger_prepayment_release', 'ledger_recurring_depreciation',
                         'ledger_prior_period_adjustment', 'revrec_release',
                         'ledger_opening_balance') THEN 'journal'
    WHEN source_type = 'ledger_reversal' THEN 'reversal'
  END
$$;

COMMENT ON FUNCTION app.source_type_class(text) IS
  'Source type → period class (design 3.5). Mirrors SOURCE_TYPES in packages/ledger/src/period-matrix.ts (0109: payments_stripe_payout_failure).';

CREATE TABLE app.stripe_payout_failure (
  id                           uuid          PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id                    uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                             REFERENCES app.tenant (id),
  company_id                   uuid          NOT NULL,
  stripe_payout_id             text          NOT NULL CHECK (stripe_payout_id ~ '^po_[A-Za-z0-9]{8,64}$'),
  failure_balance_transaction  text          NOT NULL
                                             CHECK (failure_balance_transaction ~ '^txn_[A-Za-z0-9]{1,250}$'),
  failure_code                 text          CHECK (failure_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  failed_on                    date          NOT NULL,
  amount                       numeric(19,4) NOT NULL CHECK (amount > 0),
  entry_id                     uuid          NOT NULL,
  received_at                  timestamptz   NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, stripe_payout_id),
  UNIQUE (tenant_id, failure_balance_transaction),
  UNIQUE (tenant_id, entry_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, stripe_payout_id) REFERENCES app.stripe_payout (tenant_id, stripe_payout_id),
  FOREIGN KEY (tenant_id, company_id, entry_id) REFERENCES app.journal_entry (tenant_id, company_id, id)
);
COMMENT ON TABLE app.stripe_payout_failure IS
  'A Stripe payout that failed after it was paid, and its GP-061 entry (T-0402, ADR-0142); one per payout, append-only.';
CREATE TRIGGER stripe_payout_failure_immutable BEFORE UPDATE OR DELETE ON app.stripe_payout_failure
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.stripe_payout_failure ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.stripe_payout_failure FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.stripe_payout_failure
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.stripe_payout_failure TO lf_app;

CREATE FUNCTION app.stripe_payout_failure_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  payout_amount numeric(19,4);
  entry_total   numeric(19,4);
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides (as migrations 0056, 0107)
  END IF;
  SELECT p.amount INTO payout_amount FROM app.stripe_payout p
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id
     AND p.stripe_payout_id = NEW.stripe_payout_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Stripe payout % has no GP-027 record in company %', NEW.stripe_payout_id, NEW.company_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stripe_payout_failure_payout';
  END IF;
  SELECT sum(l.debit) INTO entry_total
    FROM app.journal_entry e
    JOIN app.journal_line l ON l.tenant_id = e.tenant_id AND l.entry_id = e.id
   WHERE e.tenant_id = NEW.tenant_id AND e.company_id = NEW.company_id AND e.id = NEW.entry_id
     AND e.status = 'posted' AND e.source_type = 'payments_stripe_payout_failure'
     AND e.entry_date = NEW.failed_on;
  IF entry_total IS NULL THEN
    RAISE EXCEPTION 'a payout failure must point at its own posted payments_stripe_payout_failure entry dated %', NEW.failed_on
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stripe_payout_failure_entry';
  END IF;
  IF NEW.amount <> payout_amount OR NEW.amount <> entry_total THEN
    RAISE EXCEPTION 'payout failure amount % must equal the payout amount % and the entry total %',
      NEW.amount, payout_amount, entry_total
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stripe_payout_failure_amount';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER stripe_payout_failure_guard BEFORE INSERT ON app.stripe_payout_failure
  FOR EACH ROW EXECUTE FUNCTION app.stripe_payout_failure_guard();
