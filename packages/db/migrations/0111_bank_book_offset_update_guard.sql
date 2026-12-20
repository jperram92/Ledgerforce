-- 0111 — app.bank_book_offset: guarded updates (T-0436 security review M1 and L1, DL-1594,
-- DL-1598). Owner: packages/modules/bank.
--
-- 0110 granted lf_app UPDATE (status, unmatched_by, unmatched_at) so that an undo (T-0446) needs no
-- schema change, but its guards fire only on INSERT. An undone pair could therefore be set back to
-- 'matched', skipping every insert check, and leave an entry both statement-matched and paired
-- (review R3). This BEFORE UPDATE trigger, for every caller and every column:
-- * makes 'unmatched' final (as 0057 bank_match_unmatch_guard): an undone pair never changes again;
--   pairing the entries again is a new row, through the 0110 insert guard;
-- * allows on an active pair only the undo: status 'matched' → 'unmatched' with unmatched_by and
--   unmatched_at set; any other change of any column is refused (no-op updates pass);
-- * refuses the undo when the period containing the pair's later entry date is hard-locked
--   (as 0018 bank_statement_line_period_check, shared period lock) or a completed reconciliation of
--   the bank account has as_of on or after that date (as 0057 for a statement line): from that date
--   the report leaves the pair out, so the undo would change a closed reconciliation (review R4).
-- SECURITY INVOKER, search_path pinned. Rows of another tenant are invisible to lf_app under RLS,
-- so the trigger never sees them; it does not skip on the tenant either.

CREATE FUNCTION app.bank_book_offset_update_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  later date;
  per   app.fiscal_period;
  rec   date;
BEGIN
  IF OLD.status = 'unmatched' THEN
    RAISE EXCEPTION 'book offset % was undone; pair the entries again with a new offset', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_book_offset_unmatched_final';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.bank_account_id, NEW.source_kind, NEW.source_id,
      NEW.debit_entry_id, NEW.credit_entry_id, NEW.matched_by, NEW.matched_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.bank_account_id, OLD.source_kind, OLD.source_id,
      OLD.debit_entry_id, OLD.credit_entry_id, OLD.matched_by, OLD.matched_at) THEN
    RAISE EXCEPTION 'book offset % can only be undone; its pair, source and match facts never change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_book_offset_immutable';
  END IF;
  IF (NEW.status, NEW.unmatched_by, NEW.unmatched_at) IS NOT DISTINCT FROM
     (OLD.status, OLD.unmatched_by, OLD.unmatched_at) THEN
    RETURN NEW; -- no change
  END IF;
  IF NEW.status IS DISTINCT FROM 'unmatched' OR NEW.unmatched_by IS NULL OR NEW.unmatched_at IS NULL THEN
    RAISE EXCEPTION 'book offset %: the only change allowed is matched → unmatched with unmatched_by and unmatched_at', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_book_offset_transition';
  END IF;
  SELECT greatest(d.entry_date, c.entry_date) INTO later
    FROM app.journal_entry d, app.journal_entry c
   WHERE d.tenant_id = OLD.tenant_id AND d.id = OLD.debit_entry_id
     AND c.tenant_id = OLD.tenant_id AND c.id = OLD.credit_entry_id;
  SELECT * INTO per FROM app.fiscal_period
   WHERE tenant_id = OLD.tenant_id AND company_id = OLD.company_id
     AND later BETWEEN start_date AND end_date;
  IF FOUND THEN
    PERFORM pg_advisory_xact_lock_shared(app.period_lock_key(per.id));
    SELECT status INTO per.status FROM app.fiscal_period WHERE tenant_id = OLD.tenant_id AND id = per.id;
    IF per.status = 'hard_locked' THEN
      RAISE EXCEPTION 'PERIOD_LOCKED: book offset % (entries to %) is in hard-locked period %; its reconciliation cannot change',
        OLD.id, later, per.name
        USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_book_offset_period_open';
    END IF;
  END IF;
  SELECT max(r.as_of) INTO rec FROM app.bank_reconciliation r
   WHERE r.tenant_id = OLD.tenant_id AND r.bank_account_id = OLD.bank_account_id
     AND r.status = 'completed' AND r.as_of >= later;
  IF rec IS NOT NULL THEN
    RAISE EXCEPTION 'book offset % (entries to %) is covered by the reconciliation completed to %; it cannot be undone',
      OLD.id, later, rec
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_book_offset_reconciled';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER bank_book_offset_update_guard BEFORE UPDATE ON app.bank_book_offset
  FOR EACH ROW EXECUTE FUNCTION app.bank_book_offset_update_guard();
