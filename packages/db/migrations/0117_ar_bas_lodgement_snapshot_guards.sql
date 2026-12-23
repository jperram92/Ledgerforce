-- 0117 — The database ties a lodged-BAS snapshot to its company and keeps it complete once stored
-- (T-0457 security review 1, finding L1; DL-1668, ADR-0140 amendment A5). Forward-only: adds keys,
-- columns and triggers to the tables of migration 0116, which is not edited.
-- Owner: packages/modules/ar (single-supply BAS preparation).
--
-- * Company-inclusive foreign keys: a snapshot names a lodgement of its own company; a snapshot
--   decrease names a snapshot and a journal entry of its own company (as 0104 does for notes).
-- * A snapshot decrease must be a decrease of that company: its (source_type, source_id) names a
--   row of the matching single-supply table whose entry is the row's entry_id. source_id is
--   polymorphic (four tables), so a trigger checks it instead of a foreign key.
-- * One claim per decrease per tenant, whatever the company (with the check above, a decrease
--   belongs to one company only).
-- * Complete once stored: a snapshot declares how many labels and decreases it has
--   (label_count, decrease_count). A row can be added only while fewer are stored, and a
--   deferred check at commit requires exactly the declared number. So rows cannot be added
--   after the snapshot is committed, and a snapshot cannot commit with rows missing. Snapshots
--   stored before this migration read 0 for both counts: nothing can be added to them either.
-- * Every function pins search_path (pg_catalog first, pg_temp last).

ALTER TABLE app.bas_lodgement
  ADD CONSTRAINT bas_lodgement_tenant_company_id_key UNIQUE (tenant_id, company_id, id);

ALTER TABLE app.bas_lodgement_snapshot
  ADD COLUMN label_count    integer NOT NULL DEFAULT 0 CHECK (label_count >= 0),
  ADD COLUMN decrease_count integer NOT NULL DEFAULT 0 CHECK (decrease_count >= 0),
  ADD CONSTRAINT bas_lodgement_snapshot_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
  ADD CONSTRAINT bas_lodgement_snapshot_company_lodgement_fkey
    FOREIGN KEY (tenant_id, company_id, lodgement_id)
    REFERENCES app.bas_lodgement (tenant_id, company_id, id);
COMMENT ON COLUMN app.bas_lodgement_snapshot.label_count IS
  'Number of label rows the snapshot has; checked at commit, no row can be added beyond it (migration 0117).';
COMMENT ON COLUMN app.bas_lodgement_snapshot.decrease_count IS
  'Number of decrease rows the snapshot has; checked at commit, no row can be added beyond it (migration 0117).';

ALTER TABLE app.bas_lodgement_snapshot_decrease
  ADD CONSTRAINT bas_lodgement_snapshot_decrease_company_snapshot_fkey
    FOREIGN KEY (tenant_id, company_id, snapshot_id)
    REFERENCES app.bas_lodgement_snapshot (tenant_id, company_id, id),
  ADD CONSTRAINT bas_lodgement_snapshot_decrease_company_entry_fkey
    FOREIGN KEY (tenant_id, company_id, entry_id)
    REFERENCES app.journal_entry (tenant_id, company_id, id);

CREATE UNIQUE INDEX bas_lodgement_snapshot_decrease_one_claim_tenant
  ON app.bas_lodgement_snapshot_decrease (tenant_id, source_type, source_id)
  WHERE treatment <> 'excluded';

-- A label or decrease row: only into a snapshot of the caller's tenant that is still being
-- stored (fewer rows than declared), and a decrease only for a real decrease of the company.
-- Rows of another tenant are left to RLS WITH CHECK (applied after BEFORE triggers), so the
-- refusal stays an RLS one (42501).
CREATE FUNCTION app.bas_lodgement_snapshot_row_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  s      record;
  stored integer;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW;
  END IF;
  SELECT company_id, label_count, decrease_count INTO s
    FROM app.bas_lodgement_snapshot
   WHERE tenant_id = NEW.tenant_id AND id = NEW.snapshot_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BAS lodgement snapshot % not found', NEW.snapshot_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF TG_TABLE_NAME = 'bas_lodgement_snapshot_label' THEN
    SELECT count(*) INTO stored FROM app.bas_lodgement_snapshot_label
     WHERE tenant_id = NEW.tenant_id AND snapshot_id = NEW.snapshot_id;
    IF stored >= s.label_count THEN
      RAISE EXCEPTION 'BAS lodgement snapshot % is already stored complete with % labels',
        NEW.snapshot_id, s.label_count USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT count(*) INTO stored FROM app.bas_lodgement_snapshot_decrease
   WHERE tenant_id = NEW.tenant_id AND snapshot_id = NEW.snapshot_id;
  IF stored >= s.decrease_count THEN
    RAISE EXCEPTION 'BAS lodgement snapshot % is already stored complete with % decreases',
      NEW.snapshot_id, s.decrease_count USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM app.single_supply_cancellation x
     WHERE NEW.source_type = 'single_supply_cancellation' AND x.tenant_id = NEW.tenant_id
       AND x.company_id = NEW.company_id AND x.contract_id = NEW.source_id
       AND x.entry_id = NEW.entry_id
    UNION ALL
    SELECT 1 FROM app.single_supply_refund r
     WHERE NEW.source_type = 'single_supply_refund' AND r.tenant_id = NEW.tenant_id
       AND r.company_id = NEW.company_id AND r.contract_id = NEW.source_id
       AND r.entry_id = NEW.entry_id
    UNION ALL
    SELECT 1 FROM app.single_supply_finalisation z
     WHERE NEW.source_type = 'single_supply_final_invoice' AND z.tenant_id = NEW.tenant_id
       AND z.company_id = NEW.company_id AND z.contract_id = NEW.source_id
       AND z.entry_id = NEW.entry_id
    UNION ALL
    SELECT 1 FROM app.single_supply_variation w
     WHERE NEW.source_type = 'single_supply_variation' AND w.tenant_id = NEW.tenant_id
       AND w.company_id = NEW.company_id AND w.id = NEW.source_id
       AND w.entry_id = NEW.entry_id) THEN
    RAISE EXCEPTION '% % with entry % is not a decrease of company %',
      NEW.source_type, NEW.source_id, NEW.entry_id, NEW.company_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION app.bas_lodgement_snapshot_row_guard() IS
  'Snapshot label/decrease rows: only while the snapshot is being stored, and a decrease only for a real decrease of the company (T-0457 L1, migration 0117).';

CREATE TRIGGER bas_lodgement_snapshot_label_guard BEFORE INSERT ON app.bas_lodgement_snapshot_label
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_snapshot_row_guard();
CREATE TRIGGER bas_lodgement_snapshot_decrease_guard BEFORE INSERT ON app.bas_lodgement_snapshot_decrease
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_snapshot_row_guard();

-- At commit, a new snapshot has exactly the rows it declares.
CREATE FUNCTION app.bas_lodgement_snapshot_complete() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  labels    integer;
  decreases integer;
BEGIN
  SELECT count(*) INTO labels FROM app.bas_lodgement_snapshot_label
   WHERE tenant_id = NEW.tenant_id AND snapshot_id = NEW.id;
  SELECT count(*) INTO decreases FROM app.bas_lodgement_snapshot_decrease
   WHERE tenant_id = NEW.tenant_id AND snapshot_id = NEW.id;
  IF labels <> NEW.label_count OR decreases <> NEW.decrease_count THEN
    RAISE EXCEPTION 'BAS lodgement snapshot % declares % labels and % decreases but has % and %',
      NEW.id, NEW.label_count, NEW.decrease_count, labels, decreases
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
COMMENT ON FUNCTION app.bas_lodgement_snapshot_complete() IS
  'Deferred: a snapshot commits only with exactly the label and decrease rows it declares (T-0457 L1, migration 0117).';

CREATE CONSTRAINT TRIGGER bas_lodgement_snapshot_complete
  AFTER INSERT ON app.bas_lodgement_snapshot
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_snapshot_complete();
