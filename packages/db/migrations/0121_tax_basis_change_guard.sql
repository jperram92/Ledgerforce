-- tax_basis_change_guard — One GST basis per company over its whole settings history (T-0499,
-- DL-1809 superseding DL-1786, RQ-0264). LedgerForce cannot yet move documents between the cash
-- and accruals methods (T-0509), so a company's tax settings may not hold two bases, whether or not
-- it has documents. Forward-only: adds functions and triggers to app.tax_settings (tax_settings
-- migration) and app.bas_lodgement (tax_bas_lodgement migration); edits neither table. Owner:
-- packages/modules/tax.
--
-- * app.tax_settings, deferred constraint trigger (checked at commit, so changing every row in one
--   transaction is judged on the result):
--   - after any INSERT or UPDATE, the company's rows hold one basis (a frequency or credit-note
--     row on the same basis is allowed; in older data with two bases every save is refused until
--     the change is undone);
--   - a row whose basis changed (the set-up correction of every row, or undoing a change in older
--     data) covered days on its old basis, from its date (from the beginning for the first row) to
--     the next row; no recorded BAS may overlap them, no posted line coded with an adjustment code
--     (GST-ADJ: bad-debt write-offs, `ato_adjustment` credits) may be dated in them, and every
--     single-supply contract (it stores its basis, ADR-0089 R8) must be on the new basis. A save
--     that changes no basis is not judged against contracts (T-0499 review 3 R3).
-- * Parallel writers: the module (setTaxSettings) takes the BAS recording fence in EXCLUSIVE mode
--   (closeBasRecordingFence, @ledgerforce/db) before its own checks, so it waits for postings and
--   recordings in flight; contract creation holds the fence too (review 3 R3). Known limit,
--   accepted (DL-1823): two direct writes committing at the same moment each see only their own
--   row and can leave two bases; no product path writes that way, and preparation then refuses.
--   This trigger cannot take the fence (its key is built only in
--   packages/db/src/bas-recording-fence.ts, DL-1769); it checks at commit what is committed then.
-- * app.bas_lodgement, BEFORE INSERT: refused for a period that ends on or after a change of basis
--   still in the settings (older data, written before this rule).
-- * Rows of another tenant are left to RLS. Every function pins search_path (pg_catalog first,
--   pg_temp last) and runs as the invoker (lf_app reads its own tenant's rows under RLS).

CREATE FUNCTION app.tax_settings_basis_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  bases     integer;
  span_from date;
  span_to   date;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NULL;
  END IF;
  SELECT count(DISTINCT s.gst_basis) INTO bases
    FROM app.tax_settings s WHERE s.company_id = NEW.company_id;
  IF bases > 1 THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'tax_settings: a company has one GST basis for its whole settings history (T-0499)';
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.gst_basis <> NEW.gst_basis THEN
    -- The first row's days run from the beginning (no BAS can be prepared before it, but a line
    -- dated earlier is still a line on the old basis).
    span_from := CASE WHEN EXISTS (SELECT 1 FROM app.tax_settings s
                                    WHERE s.company_id = NEW.company_id
                                      AND s.effective_from < OLD.effective_from)
                      THEN OLD.effective_from END;
    SELECT min(s.effective_from) INTO span_to
      FROM app.tax_settings s
     WHERE s.company_id = NEW.company_id AND s.effective_from > OLD.effective_from;
    IF EXISTS (SELECT 1 FROM app.bas_lodgement b
                WHERE b.company_id = NEW.company_id
                  AND (span_from IS NULL OR b.period_to >= span_from)
                  AND (span_to IS NULL OR b.period_from < span_to)) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'tax_settings: the GST basis cannot change over a period whose BAS is recorded (T-0499)';
    END IF;
    IF EXISTS (SELECT 1 FROM app.journal_line l
                 JOIN app.journal_entry e ON e.id = l.entry_id
                 JOIN app.tax_code t ON t.id = l.tax_code_id
                WHERE e.company_id = NEW.company_id AND e.status <> 'draft'
                  AND t.kind = 'adjustment'
                  AND (span_from IS NULL OR e.entry_date >= span_from)
                  AND (span_to IS NULL OR e.entry_date < span_to)) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'tax_settings: the GST basis cannot change over days with a line coded GST-ADJ (T-0499)';
    END IF;
    -- Only a change of basis is judged against contracts: a save that changes no basis is
    -- allowed even where an older contract is on another basis (review 3 R3).
    IF EXISTS (SELECT 1 FROM app.single_supply_contract c
                WHERE c.company_id = NEW.company_id AND c.gst_basis <> NEW.gst_basis) THEN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'tax_settings: a single-supply contract is on another GST basis (T-0499)';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER tax_settings_basis_guard
  AFTER INSERT OR UPDATE ON app.tax_settings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.tax_settings_basis_guard();

CREATE FUNCTION app.tax_basis_changed_on(p_company uuid, p_on_or_before date) RETURNS date
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  -- The first day, on or before p_on_or_before, from which the company's GST basis differs from
  -- the basis of its previous settings row; NULL when there is none (older data only).
  SELECT min(s.effective_from)
    FROM app.tax_settings s
    JOIN LATERAL (SELECT p.gst_basis FROM app.tax_settings p
                   WHERE p.company_id = s.company_id AND p.effective_from < s.effective_from
                   ORDER BY p.effective_from DESC LIMIT 1) prev ON prev.gst_basis <> s.gst_basis
   WHERE s.company_id = p_company AND s.effective_from <= p_on_or_before
$$;
COMMENT ON FUNCTION app.tax_basis_changed_on(uuid, date) IS
  'T-0499: the first change of GST basis on or before the date (older data), or NULL.';

CREATE FUNCTION app.bas_lodgement_basis_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  changed_on date;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW;
  END IF;
  changed_on := app.tax_basis_changed_on(NEW.company_id, NEW.period_to);
  IF changed_on IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = format('bas_lodgement: the GST basis changed on %s; a BAS for a period that ends on or after it cannot be recorded (T-0499)', changed_on);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bas_lodgement_basis_guard
  BEFORE INSERT ON app.bas_lodgement
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_basis_guard();
