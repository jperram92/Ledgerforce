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
--     row on the same basis is allowed; the census below makes sure no company starts with two);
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
-- * app.bas_lodgement, BEFORE INSERT: stores the basis in force on the period's first day
--   (gst_basis, review 4 S2) and refuses a period that ends on or after a change of basis in the
--   settings (only a direct write can make one after the census; a defence).
-- * Rows of another tenant are left to RLS. Every function pins search_path (pg_catalog first,
--   pg_temp last) and runs as the invoker (lf_app reads its own tenant's rows under RLS).

-- * First, a census (T-0499 accounting reviews 4 and 5, security review 1; DL-1837, DL-1839): data
--   the one-basis rule does not support is refused by the upgrade. app.tax_settings and
--   app.single_supply_contract are locked first (SHARE ROW EXCLUSIVE, at most 5 s, then a plain
--   refusal), so a change made by a still-running old version can neither slip past the check nor
--   land after it (L2). Every company of every tenant is then checked: two GST bases in its
--   settings, or a single-supply contract stored on a basis its settings do not hold (n2). A BAS
--   recorded before this migration stores no basis, so it cannot be checked (DL-1839). When any
--   company is found the migration stops: no company data was changed by it, but earlier steps
--   of the same update stay applied, so the message says to restore the backup taken before the
--   update before running the old version again (n4). It names how many companies and at most 20
--   ids, then "and N more" (I3), never names.
--   To see every tenant under FORCE RLS it follows 0014 (slug_lookup) and 0064 (daily_job_fanout):
--   a permissive SELECT policy tenant_census on app.tenant for lf_migrator only, and each tenant is
--   read with app.tenant_id set for this transaction only (set_config local). After the check the
--   policy is switched off (USING (false), L1): not a DROP, which the runner refuses; lf_migrator
--   then sees exactly what it saw before. lf_app's view never changes.

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  LOCK TABLE app.tax_settings, app.single_supply_contract IN SHARE ROW EXCLUSIVE MODE;
  PERFORM set_config('lock_timeout', '0', true);
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION USING
    ERRCODE = 'lock_not_available',
    MESSAGE = 'LedgerForce cannot be upgraded now: tax settings are being changed by a running '
              'version. Stop the old version (api and worker), then run the update again. No '
              'company data was changed by this step.';
END
$$;

CREATE POLICY tenant_census ON app.tenant
  FOR SELECT TO lf_migrator
  USING (true);

DO $$
DECLARE
  t     uuid;
  ids   text[] := '{}';
  prev  text := current_setting('app.tenant_id', true);
  n     integer;
BEGIN
  FOR t IN SELECT id FROM app.tenant ORDER BY id LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    ids := ids || ARRAY(
      SELECT c.id::text FROM app.company c
       WHERE (SELECT count(DISTINCT s.gst_basis) FROM app.tax_settings s
               WHERE s.company_id = c.id) > 1
          OR EXISTS (SELECT 1 FROM app.single_supply_contract k
                      WHERE k.company_id = c.id
                        AND NOT EXISTS (SELECT 1 FROM app.tax_settings s
                                         WHERE s.company_id = c.id AND s.gst_basis = k.gst_basis))
       ORDER BY 1);
  END LOOP;
  PERFORM set_config('app.tenant_id', coalesce(prev, ''), true);
  n := cardinality(ids);
  IF n > 0 THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = format(
        'LedgerForce cannot be upgraded: %s %s data this version does not support: two GST bases '
        '(cash and accruals) in the tax settings, or a single-supply contract made on another basis '
        'than the settings (T-0499). Company ids: %s%s. No company data was changed by this step, '
        'but earlier steps of this update may be applied: restore the database backup taken before '
        'the update before you start the old version again, do not record further BASs for these '
        'companies, and contact support.',
        n, CASE WHEN n = 1 THEN 'company holds' ELSE 'companies hold' END,
        array_to_string(ids[1:20], ', '),
        CASE WHEN n > 20 THEN format(' and %s more', n - 20) ELSE '' END);
  END IF;
END
$$;

-- L1: the census is done; the policy stays (no DROP) but shows lf_migrator nothing.
ALTER POLICY tenant_census ON app.tenant USING (false);
COMMENT ON POLICY tenant_census ON app.tenant IS
  'T-0499 one-off upgrade census (DL-1837, DL-1839). Switched off by the same migration (USING false).';

ALTER TABLE app.bas_lodgement
  ADD COLUMN gst_basis text CHECK (gst_basis IN ('cash', 'accrual'));
COMMENT ON COLUMN app.bas_lodgement.gst_basis IS
  'T-0499 (DL-1837, DL-1839): the basis in LedgerForce''s tax settings in force on period_from when the BAS was recorded, set by the recording trigger, never by the caller; not the basis an agent lodged on (T-0464 does not ask it). NULL when no setting was in force then, or for rows recorded before this migration; the basis-change checks treat NULL as made on the other basis, so it blocks every change of basis over its period. Immutable with the row (bas_lodgement_immutable).';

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
    -- Security review 1 L3: RLS checked the row's tenant at the write; a different tenant set at
    -- commit means the transaction switched tenants, and the row would go unchecked. Refused. With
    -- no tenant set (the owner or a superuser), other tenants' rows are left to RLS as before.
    IF nullif(current_setting('app.tenant_id', true), '') IS NOT NULL THEN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'tax_settings: app.tenant_id changed before commit; the row of another tenant cannot be checked (T-0499)';
    END IF;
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
                  AND coalesce(b.gst_basis, OLD.gst_basis) <> NEW.gst_basis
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
  -- the basis of its previous settings row; NULL when there is none (only a direct write makes one).
  SELECT min(s.effective_from)
    FROM app.tax_settings s
    JOIN LATERAL (SELECT p.gst_basis FROM app.tax_settings p
                   WHERE p.company_id = s.company_id AND p.effective_from < s.effective_from
                   ORDER BY p.effective_from DESC LIMIT 1) prev ON prev.gst_basis <> s.gst_basis
   WHERE s.company_id = p_company AND s.effective_from <= p_on_or_before
$$;
REVOKE ALL ON FUNCTION app.tax_basis_changed_on(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.tax_basis_changed_on(uuid, date) TO lf_app;
COMMENT ON FUNCTION app.tax_basis_changed_on(uuid, date) IS
  'T-0499: the first change of GST basis on or before the date (a direct write; the census refuses older data), or NULL.';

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
  -- The basis the BAS is made on, from the settings in force on its first day (review 4 S2).
  NEW.gst_basis := (SELECT s.gst_basis FROM app.tax_settings s
                     WHERE s.company_id = NEW.company_id AND s.effective_from <= NEW.period_from
                     ORDER BY s.effective_from DESC LIMIT 1);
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
