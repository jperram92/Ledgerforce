-- 0107 — Bank match suggestions for book sources posted as a journal entry: Stripe payouts
-- (T-0403, RQ-0244, ADR-0141, DL-1540). Owner: packages/modules/bank.
--
-- * app.bank_match_suggestion (0056) cannot hold a Stripe payout candidate: its source_kind CHECK
--   allows only customer_receipt and supplier_payment, and a CHECK cannot be widened forward-only
--   (DL-0304; the runner refuses DROP CONSTRAINT). It is NOT deprecated: it keeps receipt,
--   supplier-payment and rule suggestions.
-- * app.bank_match_entry_suggestion: an open / accepted / dismissed candidate whose source document
--   posted a journal entry that bank matching records as source_kind 'journal_entry' (T-0130):
--   source_kind 'stripe_payout' (source_id = app.stripe_payout.id, journal_entry_id = its GP-027
--   entry). basis says why it was proposed: 'reference' (an exact match that was not unique) or
--   'amount' (same amount within the window, no reference; never automatic, RQ-0244 Q2).
--   source_kind and basis are validated by the guard function below, NOT by CHECK constraints, so
--   a later source kind or basis is added with CREATE OR REPLACE FUNCTION (forward-only, nothing
--   dropped). Suggestions are never applied by the system; lf_app may change only the decision
--   columns and cannot delete.
-- * Guard (BEFORE INSERT, skips rows of another tenant so RLS refuses them with 42501): the line
--   belongs to the bank account and company; the kind and basis are known; the payout of that
--   company posted exactly that entry.
-- * app.bank_line_suggestion: a security_invoker view (ADR-0061 pattern, PostgreSQL 15+) over both
--   suggestion tables, so readers see one list; the caller's RLS applies to both.
-- * Tenant-owned: tenant_id, RLS ENABLE + FORCE, tenant_isolation, explicit lf_app grants, no
--   DELETE. No ledger table is written: accepting a suggestion matches an already posted entry.

CREATE TABLE app.bank_match_entry_suggestion (
  id                 uuid          PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id          uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                   REFERENCES app.tenant (id),
  company_id         uuid          NOT NULL,
  bank_account_id    uuid          NOT NULL,
  statement_line_id  uuid          NOT NULL,
  source_kind        text          NOT NULL,
  source_id          uuid          NOT NULL,
  journal_entry_id   uuid          NOT NULL,
  basis              text          NOT NULL,
  status             text          NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'dismissed')),
  created_at         timestamptz   NOT NULL DEFAULT clock_timestamp(),
  decided_by         uuid,
  decided_at         timestamptz,
  CHECK ((status = 'open') = (decided_at IS NULL)),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, statement_line_id) REFERENCES app.bank_statement_line (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES app.bank_account (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, journal_entry_id) REFERENCES app.journal_entry (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.bank_match_entry_suggestion IS
  'Bank match candidate whose source posted a journal entry (Stripe payout, T-0403, ADR-0141); a person decides.';
COMMENT ON COLUMN app.bank_match_entry_suggestion.source_kind IS
  'Book source kind, validated by app.bank_match_entry_suggestion_guard (no CHECK, so it can be widened): stripe_payout.';
COMMENT ON COLUMN app.bank_match_entry_suggestion.basis IS
  'Why it was proposed, validated by the guard: reference (ambiguous exact match) or amount (same amount, no reference).';
CREATE UNIQUE INDEX bank_match_entry_suggestion_open_uq
  ON app.bank_match_entry_suggestion (tenant_id, statement_line_id, journal_entry_id) WHERE status = 'open';
CREATE INDEX bank_match_entry_suggestion_account_idx
  ON app.bank_match_entry_suggestion (tenant_id, bank_account_id) WHERE status = 'open';

ALTER TABLE app.bank_match_entry_suggestion ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bank_match_entry_suggestion FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bank_match_entry_suggestion
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.bank_match_entry_suggestion TO lf_app;
GRANT UPDATE (status, decided_by, decided_at) ON app.bank_match_entry_suggestion TO lf_app;

CREATE FUNCTION app.bank_match_entry_suggestion_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ok boolean;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides (as migration 0056)
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.bank_statement_line l
                  WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.statement_line_id
                    AND l.company_id = NEW.company_id AND l.bank_account_id = NEW.bank_account_id) THEN
    RAISE EXCEPTION 'statement line % is not a line of bank account %', NEW.statement_line_id, NEW.bank_account_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_match_entry_suggestion_line';
  END IF;
  IF NEW.basis IS DISTINCT FROM 'reference' AND NEW.basis IS DISTINCT FROM 'amount' THEN
    RAISE EXCEPTION 'unknown suggestion basis %', NEW.basis
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_match_entry_suggestion_basis';
  END IF;
  ok := CASE NEW.source_kind
       WHEN 'stripe_payout' THEN EXISTS (SELECT 1 FROM app.stripe_payout p
         WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.source_id
           AND p.company_id = NEW.company_id AND p.entry_id = NEW.journal_entry_id)
       ELSE false
     END;
  IF NOT ok THEN
    RAISE EXCEPTION 'the % % did not post journal entry % (or is not a suggestion source)',
      NEW.source_kind, NEW.source_id, NEW.journal_entry_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_match_entry_suggestion_source';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER bank_match_entry_suggestion_guard BEFORE INSERT ON app.bank_match_entry_suggestion
  FOR EACH ROW EXECUTE FUNCTION app.bank_match_entry_suggestion_guard();

CREATE VIEW app.bank_line_suggestion WITH (security_invoker = true) AS
  SELECT s.id, s.tenant_id, s.company_id, s.bank_account_id, s.statement_line_id, s.kind,
         s.source_kind, s.source_id, s.journal_entry_id, s.rule_id, s.account_id,
         CASE WHEN s.kind = 'candidate' THEN 'reference' END AS basis,
         s.status, s.created_at, s.decided_by, s.decided_at
    FROM app.bank_match_suggestion s
  UNION ALL
  SELECT e.id, e.tenant_id, e.company_id, e.bank_account_id, e.statement_line_id, 'candidate',
         e.source_kind, e.source_id, e.journal_entry_id, NULL::uuid, NULL::uuid,
         e.basis, e.status, e.created_at, e.decided_by, e.decided_at
    FROM app.bank_match_entry_suggestion e;
COMMENT ON VIEW app.bank_line_suggestion IS
  'Every bank match suggestion (0056 receipts/payments/rules + 0107 journal-entry sources, ADR-0141). security_invoker: the caller''s RLS applies.';
GRANT SELECT ON app.bank_line_suggestion TO lf_app;
