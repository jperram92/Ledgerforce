-- tax_basis_change_guard — A change of GST basis is refused once it could make a BAS wrong (T-0499,
-- DL-1786, RQ-0264). LedgerForce cannot yet move documents between the cash and accruals methods
-- (T-0509), so a company that has anything a BAS reports keeps one basis. Forward-only: adds
-- functions and triggers to app.tax_settings (tax_settings migration) and app.bas_lodgement
-- (tax_bas_lodgement migration); edits neither table. Owner: packages/modules/tax.
--
-- * "History" of a company: a posted line with a tax code (whatever its date), a posted customer or
--   supplier payment, refund or card charge (the cash types of the BAS query, CASH_SETTLEMENT_SOURCE_
--   TYPES in packages/modules/tax bas.ts; a test compares them), so that a deposit received before a
--   change is history even without a tax code, a single-supply contract (it stores the basis in
--   force on its contract date, ADR-0089 R8), or a recorded BAS.
-- * app.tax_settings, deferred constraint trigger (checked at commit, so a correction of every row
--   in one transaction is judged on the result): for an inserted row, or an updated row whose basis
--   changed, the number of basis changes next to it (against the rows just before and after) may
--   not grow while the company has history. An update of a row's basis is refused outright while
--   the company has a recorded BAS, a contract or a line coded with an adjustment code (GST-ADJ is
--   coded on the accruals basis only, GP-058). That leaves one way to fix a basis chosen wrongly at
--   set-up: every row changed together while none of those exists (the module saves it from the
--   first settings date). Frequency and credit-note changes are not affected.
-- * Parallel postings: the module (setTaxSettings) takes the BAS recording fence in EXCLUSIVE mode
--   (closeBasRecordingFence, @ledgerforce/db) before it checks, so it waits for postings in flight
--   and no posting commits in between. This trigger cannot take the fence: its key is built only
--   in packages/db/src/bas-recording-fence.ts (DL-1769). For a write that bypasses the module it
--   checks what is committed and what its own transaction wrote, at commit.
-- * app.bas_lodgement, BEFORE INSERT: refused for a period that ends on or after a change of basis
--   already in the settings (an earlier version, or test data written before any document).
-- * Rows of another tenant are left to RLS. Every function pins search_path (pg_catalog first,
--   pg_temp last) and runs as the invoker (lf_app reads its own tenant's rows under RLS).

CREATE FUNCTION app.tax_company_has_bas_history(p_company uuid, p_strict boolean)
  RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  -- p_strict: an adjustment-coded line counts, an ordinary coded line or a payment does not (the
  -- set-up correction: every row changes together, so nothing crosses a change); otherwise any
  -- coded line or payment. A recorded BAS or a contract counts in both.
  SELECT EXISTS (SELECT 1 FROM app.bas_lodgement b WHERE b.company_id = p_company)
      OR EXISTS (SELECT 1 FROM app.single_supply_contract c WHERE c.company_id = p_company)
      OR EXISTS (SELECT 1 FROM app.journal_line l
                   JOIN app.journal_entry e ON e.id = l.entry_id
                   JOIN app.tax_code t ON t.id = l.tax_code_id
                  WHERE e.company_id = p_company AND e.status <> 'draft'
                    AND (NOT p_strict OR t.kind = 'adjustment'))
      OR (NOT p_strict
          AND EXISTS (SELECT 1 FROM app.journal_entry e
                       WHERE e.company_id = p_company AND e.status <> 'draft'
                         AND e.source_type IN ('ar_receipt', 'ar_refund', 'payments_stripe_charge', 'ap_payment')))
$$;
COMMENT ON FUNCTION app.tax_company_has_bas_history(uuid, boolean) IS
  'T-0499: a recorded BAS, a single-supply contract, or a posted coded line or payment (p_strict: an adjustment-coded line).';

CREATE FUNCTION app.tax_settings_basis_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  cur            record;
  prev_b         text;
  next_b         text;
  before_changes integer;
  after_changes  integer;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.gst_basis = NEW.gst_basis THEN
    RETURN NULL;
  END IF;

  SELECT s.id, s.effective_from, s.gst_basis INTO cur
    FROM app.tax_settings s WHERE s.id = NEW.id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.gst_basis <> cur.gst_basis
     AND app.tax_company_has_bas_history(NEW.company_id, true) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'tax_settings: the GST basis cannot be corrected once a BAS is recorded, a contract exists or a line is coded GST-ADJ (T-0499)';
  END IF;

  IF NOT app.tax_company_has_bas_history(NEW.company_id, false) THEN
    RETURN NULL;
  END IF;
  SELECT s.gst_basis INTO prev_b FROM app.tax_settings s
   WHERE s.company_id = NEW.company_id AND s.effective_from < cur.effective_from
   ORDER BY s.effective_from DESC LIMIT 1;
  SELECT s.gst_basis INTO next_b FROM app.tax_settings s
   WHERE s.company_id = NEW.company_id AND s.effective_from > cur.effective_from
   ORDER BY s.effective_from LIMIT 1;
  after_changes := (CASE WHEN prev_b IS NOT NULL AND prev_b <> cur.gst_basis THEN 1 ELSE 0 END)
                 + (CASE WHEN next_b IS NOT NULL AND next_b <> cur.gst_basis THEN 1 ELSE 0 END);
  IF TG_OP = 'INSERT' THEN
    before_changes := CASE WHEN prev_b IS NOT NULL AND next_b IS NOT NULL AND prev_b <> next_b
                           THEN 1 ELSE 0 END;
  ELSE
    before_changes := (CASE WHEN prev_b IS NOT NULL AND prev_b <> OLD.gst_basis THEN 1 ELSE 0 END)
                    + (CASE WHEN next_b IS NOT NULL AND next_b <> OLD.gst_basis THEN 1 ELSE 0 END);
  END IF;
  IF after_changes > before_changes THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'tax_settings: a change of GST basis is refused once the company has documents with GST, a contract or a recorded BAS (T-0499)';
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
  -- the basis of its previous settings row; NULL when there is none.
  SELECT min(s.effective_from)
    FROM app.tax_settings s
    JOIN LATERAL (SELECT p.gst_basis FROM app.tax_settings p
                   WHERE p.company_id = s.company_id AND p.effective_from < s.effective_from
                   ORDER BY p.effective_from DESC LIMIT 1) prev ON prev.gst_basis <> s.gst_basis
   WHERE s.company_id = p_company AND s.effective_from <= p_on_or_before
$$;
COMMENT ON FUNCTION app.tax_basis_changed_on(uuid, date) IS
  'T-0499: the first change of GST basis on or before the date, or NULL.';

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
