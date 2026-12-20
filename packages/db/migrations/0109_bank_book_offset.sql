-- 0110 — Bank reconciliation of a Stripe payout that failed after it was paid (T-0436, RQ-0251,
-- ADR-0142 amendment 1, DL-1590..DL-1593). Owner: packages/modules/bank.
-- Reserved number 0110; the file is 0109 on this branch because the runner refuses gaps and the
-- base ends at 0108 (0109 is reserved for T-0419) — the lead renumbers it at merge.
--
-- * app.bank_book_offset: two posted book entries that offset each other on one bank account and
--   are reconciled against each other without a statement line — here a failed payout's GP-027
--   (money in) and GP-061 (money out) when the bank statement shows neither (RQ-0251 Q3). A person
--   records it; the system never does. source_kind is validated by the guard function below, NOT by
--   a CHECK, so another offsetting pair kind can be added with CREATE OR REPLACE FUNCTION
--   (forward-only, DL-0304). status / unmatched_* exist so an undo (T-0446) needs no schema change.
--   lf_app may insert, change only the undo columns, and never delete.
-- * Guard (BEFORE INSERT, skips rows of another tenant so RLS refuses them with 42501): the bank
--   account is the company's; source_kind stripe_payout_failure names a failure of this company
--   whose payout posted debit_entry_id and which posted credit_entry_id; both entries are posted,
--   move the bank account's GL account by +x and −x (x > 0); neither has an active statement-line
--   match. Both entries are locked by a transaction advisory lock, as is a bank_match's entry.
-- * app.bank_match gains a second BEFORE INSERT trigger: an entry in an active offset cannot be
--   matched to a statement line (constraint bank_match_offset). bank_match_guard is unchanged.
-- * app.bank_match_entry_suggestion_guard (0107) is widened forward-only: source_kind
--   stripe_payout_failure (source_id = app.stripe_payout_failure.id, journal_entry_id = its GP-061
--   entry), so a failed payout's return line can be suggested (RQ-0251 Q2).
-- * Tenant-owned: tenant_id, RLS ENABLE + FORCE, tenant_isolation, explicit lf_app grants, no
--   DELETE. No ledger table is written: the entries are already posted by the posting engine.

CREATE TABLE app.bank_book_offset (
  id               uuid          PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id        uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                 REFERENCES app.tenant (id),
  company_id       uuid          NOT NULL,
  bank_account_id  uuid          NOT NULL,
  source_kind      text          NOT NULL,
  source_id        uuid          NOT NULL,
  debit_entry_id   uuid          NOT NULL,
  credit_entry_id  uuid          NOT NULL,
  status           text          NOT NULL DEFAULT 'matched' CHECK (status IN ('matched', 'unmatched')),
  matched_by       uuid          NOT NULL,
  matched_at       timestamptz   NOT NULL DEFAULT clock_timestamp(),
  unmatched_by     uuid,
  unmatched_at     timestamptz,
  CHECK (debit_entry_id <> credit_entry_id),
  CHECK ((status = 'unmatched') = (unmatched_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES app.bank_account (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, debit_entry_id) REFERENCES app.journal_entry (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, credit_entry_id) REFERENCES app.journal_entry (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, matched_by) REFERENCES app.app_user (tenant_id, id),
  FOREIGN KEY (tenant_id, unmatched_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.bank_book_offset IS
  'Two posted entries reconciled against each other on a bank account without a statement line (failed Stripe payout GP-027 + GP-061, T-0436, ADR-0142 am. 1); a person records it.';
COMMENT ON COLUMN app.bank_book_offset.source_kind IS
  'Why the entries offset, validated by app.bank_book_offset_guard (no CHECK, so it can be widened): stripe_payout_failure.';
CREATE UNIQUE INDEX bank_book_offset_debit_active_uq ON app.bank_book_offset (tenant_id, debit_entry_id)
  WHERE status = 'matched';
CREATE UNIQUE INDEX bank_book_offset_credit_active_uq ON app.bank_book_offset (tenant_id, credit_entry_id)
  WHERE status = 'matched';
CREATE UNIQUE INDEX bank_book_offset_source_active_uq ON app.bank_book_offset (tenant_id, source_kind, source_id)
  WHERE status = 'matched';
CREATE INDEX bank_book_offset_account_idx ON app.bank_book_offset (tenant_id, bank_account_id);

ALTER TABLE app.bank_book_offset ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bank_book_offset FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bank_book_offset
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.bank_book_offset TO lf_app;
GRANT UPDATE (status, unmatched_by, unmatched_at) ON app.bank_book_offset TO lf_app;

-- The transaction advisory lock key of a book entry being reconciled (offset or statement match).
CREATE FUNCTION app.bank_entry_lock_key(entry_id uuid) RETURNS bigint
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $$ SELECT hashtextextended('lf.bank_entry:' || entry_id::text, 0) $$;

CREATE FUNCTION app.bank_book_offset_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  gl         uuid;
  debit_net  numeric(19,4);
  credit_net numeric(19,4);
  ok         boolean;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides (as migrations 0056, 0107)
  END IF;
  -- Lock both entries in a fixed order (no deadlock with another offset or a statement match).
  PERFORM pg_advisory_xact_lock(app.bank_entry_lock_key(least(NEW.debit_entry_id, NEW.credit_entry_id)));
  PERFORM pg_advisory_xact_lock(app.bank_entry_lock_key(greatest(NEW.debit_entry_id, NEW.credit_entry_id)));
  SELECT b.gl_account_id INTO gl FROM app.bank_account b
   WHERE b.tenant_id = NEW.tenant_id AND b.id = NEW.bank_account_id AND b.company_id = NEW.company_id;
  ok := CASE NEW.source_kind
       WHEN 'stripe_payout_failure' THEN EXISTS (
         SELECT 1 FROM app.stripe_payout_failure x
           JOIN app.stripe_payout p ON p.tenant_id = x.tenant_id AND p.stripe_payout_id = x.stripe_payout_id
          WHERE x.tenant_id = NEW.tenant_id AND x.id = NEW.source_id AND x.company_id = NEW.company_id
            AND p.company_id = NEW.company_id
            AND p.entry_id = NEW.debit_entry_id AND x.entry_id = NEW.credit_entry_id)
       ELSE false
     END;
  IF NOT ok OR gl IS NULL THEN
    RAISE EXCEPTION 'the % % did not post entries % and % (or is not an offset source)',
      NEW.source_kind, NEW.source_id, NEW.debit_entry_id, NEW.credit_entry_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_book_offset_source';
  END IF;
  SELECT coalesce(sum(l.debit - l.credit), 0) INTO debit_net
    FROM app.journal_entry e JOIN app.journal_line l ON l.tenant_id = e.tenant_id AND l.entry_id = e.id
   WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.debit_entry_id AND e.status = 'posted' AND l.account_id = gl;
  SELECT coalesce(sum(l.debit - l.credit), 0) INTO credit_net
    FROM app.journal_entry e JOIN app.journal_line l ON l.tenant_id = e.tenant_id AND l.entry_id = e.id
   WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.credit_entry_id AND e.status = 'posted' AND l.account_id = gl;
  IF debit_net <= 0 OR debit_net + credit_net <> 0 THEN
    RAISE EXCEPTION 'entries % and % do not move the bank GL account by +x and -x (% and %)',
      NEW.debit_entry_id, NEW.credit_entry_id, debit_net, credit_net
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_book_offset_amount';
  END IF;
  IF EXISTS (SELECT 1 FROM app.bank_match m
              WHERE m.tenant_id = NEW.tenant_id AND m.status = 'matched'
                AND m.journal_entry_id IN (NEW.debit_entry_id, NEW.credit_entry_id)) THEN
    RAISE EXCEPTION 'entry % or % is matched to a statement line', NEW.debit_entry_id, NEW.credit_entry_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_book_offset_matched';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER bank_book_offset_guard BEFORE INSERT ON app.bank_book_offset
  FOR EACH ROW EXECUTE FUNCTION app.bank_book_offset_guard();

CREATE FUNCTION app.bank_match_offset_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides
  END IF;
  PERFORM pg_advisory_xact_lock(app.bank_entry_lock_key(NEW.journal_entry_id));
  IF EXISTS (SELECT 1 FROM app.bank_book_offset o
              WHERE o.tenant_id = NEW.tenant_id AND o.status = 'matched'
                AND NEW.journal_entry_id IN (o.debit_entry_id, o.credit_entry_id)) THEN
    RAISE EXCEPTION 'journal entry % is reconciled against its offsetting entry; it cannot be matched to a statement line',
      NEW.journal_entry_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_match_offset';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER bank_match_offset_guard BEFORE INSERT ON app.bank_match
  FOR EACH ROW EXECUTE FUNCTION app.bank_match_offset_guard();

CREATE OR REPLACE FUNCTION app.bank_match_entry_suggestion_guard() RETURNS trigger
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
       -- 0110 (T-0436): a failed payout's GP-061 entry, for its return line.
       WHEN 'stripe_payout_failure' THEN EXISTS (SELECT 1 FROM app.stripe_payout_failure x
         WHERE x.tenant_id = NEW.tenant_id AND x.id = NEW.source_id
           AND x.company_id = NEW.company_id AND x.entry_id = NEW.journal_entry_id)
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
COMMENT ON COLUMN app.bank_match_entry_suggestion.source_kind IS
  'Book source kind, validated by app.bank_match_entry_suggestion_guard (no CHECK, so it can be widened): stripe_payout, stripe_payout_failure (0110).';
