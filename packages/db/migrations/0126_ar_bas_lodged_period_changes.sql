-- 0126 — Changes to a lodged BAS period after lodgement (T-0465, RQ-0268, ADR-0140 amendment A12,
-- DL-1798..DL-1800). Owners: packages/modules/tax (the stored inputs, written by
-- recordBasLodgement) and packages/modules/ar (answers and included changes). Forward-only and
-- additive: no existing table is changed.
--
-- * app.bas_lodgement_input_set / app.bas_lodgement_input: what the BAS recorded as lodged
--   included, stored in the recording transaction under the BAS recording fence: on the accruals
--   basis every posted entry with a tax-coded line dated in the period; on the cash basis every
--   such entry without open items dated in the period and every allocation dated in the period that
--   settles a document with cash. A change to the lodged period is an input of its labels today
--   that the record did not include: right by construction, whatever the commit order (a posting
--   that started before the recording and committed after it is not included). A lodgement recorded
--   before this migration has no input set; the reader then falls back to the time, listing too
--   much rather than too little, and says so.
-- * app.bas_lodged_change_answer: append-only answers, one row per change and answer; the latest
--   per change counts. `included_later` names a later BAS period (not yet lodged when answered);
--   `revised` names a revision statement of the lodged BAS.
-- * The changes of earlier lodged periods that a BAS record includes are NOT a table here: they
--   are rows of app.bas_lodgement_included_correction (migration `ar_bas_lodgement_statement`,
--   T-0464) with item_key 'entry:<uuid>' or 'allocation:<uuid>' and amount NULL, stored with a
--   lodgement statement that counts them (coordinator, T-0464 merge: one design for both).
-- * Not ledger tables: nothing posts. Immutable (UPDATE/DELETE raise, also for the owner),
--   tenant-owned with RLS ENABLE + FORCE and tenant_isolation; lf_app SELECT and INSERT only.
-- * Every function pins search_path (pg_catalog first, pg_temp last).

CREATE TABLE app.bas_lodgement_input_set (
  tenant_id        uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                               REFERENCES app.tenant (id),
  company_id       uuid        NOT NULL,
  lodgement_id     uuid        NOT NULL,
  basis            text        NOT NULL CHECK (basis IN ('accrual', 'cash')),
  entry_count      integer     NOT NULL CHECK (entry_count >= 0),
  allocation_count integer     NOT NULL CHECK (allocation_count >= 0),
  included_count   integer     NOT NULL DEFAULT 0 CHECK (included_count >= 0),
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, lodgement_id),
  CHECK (basis = 'cash' OR allocation_count = 0),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, lodgement_id)
    REFERENCES app.bas_lodgement (tenant_id, company_id, id)
);
COMMENT ON TABLE app.bas_lodgement_input_set IS
  'What a lodged BAS included, declared with its counts (T-0465, ADR-0140 A12). Immutable; stored only in the lodgement''s recording transaction.';

CREATE TABLE app.bas_lodgement_input (
  tenant_id    uuid NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
               REFERENCES app.tenant (id),
  company_id   uuid NOT NULL,
  lodgement_id uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('entry', 'allocation')),
  input_id     uuid NOT NULL,
  -- Set for a change of an earlier lodged period that this BAS included (answered included_later,
  -- stored with the record made at lodgement; a statement stores its own in
  -- app.bas_lodgement_included_correction). NULL for an input dated in the period.
  source_lodgement_id uuid,
  PRIMARY KEY (tenant_id, lodgement_id, kind, input_id),
  CHECK (source_lodgement_id IS NULL OR source_lodgement_id <> lodgement_id),
  FOREIGN KEY (tenant_id, lodgement_id) REFERENCES app.bas_lodgement_input_set (tenant_id, lodgement_id),
  FOREIGN KEY (tenant_id, company_id, source_lodgement_id)
    REFERENCES app.bas_lodgement (tenant_id, company_id, id)
);
COMMENT ON TABLE app.bas_lodgement_input IS
  'One entry or allocation a lodged BAS included: its own inputs, and the changes of earlier lodged periods it included (source_lodgement_id) (T-0465, ADR-0140 A12). Immutable.';

-- The set only in the transaction that inserted the lodgement; input rows only up to the counts.
CREATE FUNCTION app.bas_lodgement_input_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  s      record;
  stored integer;
BEGIN
  -- Another tenant's row: row-level security refuses it (as in migration 0072).
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'bas_lodgement_input_set' THEN
    IF NOT EXISTS (
      SELECT 1 FROM app.bas_lodgement l
       WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.lodgement_id
         AND l.company_id = NEW.company_id AND l.xmin = pg_current_xact_id()::xid) THEN
      RAISE EXCEPTION 'the inputs of BAS lodgement % are stored only when it is recorded', NEW.lodgement_id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT company_id, entry_count, allocation_count, included_count,
         xmin = pg_current_xact_id()::xid AS mine INTO s
    FROM app.bas_lodgement_input_set
   WHERE tenant_id = NEW.tenant_id AND lodgement_id = NEW.lodgement_id;
  IF NOT FOUND OR NOT s.mine OR s.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'the inputs of BAS lodgement % are stored only with their set', NEW.lodgement_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.source_lodgement_id IS NOT NULL THEN
    SELECT count(*) INTO stored FROM app.bas_lodgement_input
     WHERE tenant_id = NEW.tenant_id AND lodgement_id = NEW.lodgement_id
       AND source_lodgement_id IS NOT NULL;
    IF stored >= s.included_count THEN
      RAISE EXCEPTION 'BAS lodgement % already has all its included changes', NEW.lodgement_id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT count(*) INTO stored FROM app.bas_lodgement_input
   WHERE tenant_id = NEW.tenant_id AND lodgement_id = NEW.lodgement_id AND kind = NEW.kind
     AND source_lodgement_id IS NULL;
  -- The CASE is in parentheses: PL/pgSQL ends an IF condition at its first THEN.
  IF stored >= (CASE NEW.kind WHEN 'entry' THEN s.entry_count ELSE s.allocation_count END) THEN
    RAISE EXCEPTION 'BAS lodgement % already has all its % inputs', NEW.lodgement_id, NEW.kind
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION app.bas_lodgement_input_guard() IS
  'Inputs of a lodged BAS: only in its recording transaction, at most the declared counts (T-0465, migration `ar_bas_lodged_period_changes`).';
CREATE TRIGGER bas_lodgement_input_set_guard BEFORE INSERT ON app.bas_lodgement_input_set
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_input_guard();
CREATE TRIGGER bas_lodgement_input_guard BEFORE INSERT ON app.bas_lodgement_input
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_input_guard();

-- At commit, a set has exactly the rows it declares.
CREATE FUNCTION app.bas_lodgement_input_complete() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  entries     integer;
  allocations integer;
  included    integer;
BEGIN
  SELECT count(*) FILTER (WHERE kind = 'entry' AND source_lodgement_id IS NULL),
         count(*) FILTER (WHERE kind = 'allocation' AND source_lodgement_id IS NULL),
         count(*) FILTER (WHERE source_lodgement_id IS NOT NULL)
    INTO entries, allocations, included
    FROM app.bas_lodgement_input
   WHERE tenant_id = NEW.tenant_id AND lodgement_id = NEW.lodgement_id;
  IF entries <> NEW.entry_count OR allocations <> NEW.allocation_count
     OR included <> NEW.included_count THEN
    RAISE EXCEPTION 'BAS lodgement % declares % entries, % allocations and % included changes but has %, % and %',
      NEW.lodgement_id, NEW.entry_count, NEW.allocation_count, NEW.included_count, entries,
      allocations, included
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
COMMENT ON FUNCTION app.bas_lodgement_input_complete() IS
  'Deferred: an input set commits only with exactly the rows it declares (T-0465, migration `ar_bas_lodged_period_changes`).';
CREATE CONSTRAINT TRIGGER bas_lodgement_input_complete
  AFTER INSERT ON app.bas_lodgement_input_set
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_input_complete();

CREATE TABLE app.bas_lodged_change_answer (
  id              uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id       uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                              REFERENCES app.tenant (id),
  company_id      uuid        NOT NULL,
  lodgement_id    uuid        NOT NULL,
  change_key      text        NOT NULL CHECK (change_key ~ '^(entry|allocation):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  answer          text        NOT NULL CHECK (answer IN ('included_later', 'revised')),
  later_from      date,
  later_to        date,
  statement_id    uuid,
  reason          text        NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  idempotency_key text        CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 200),
  answered_by     uuid,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, company_id, idempotency_key, change_key),
  CHECK ((answer = 'included_later') = (later_from IS NOT NULL AND later_to IS NOT NULL)),
  CHECK ((answer = 'revised') = (statement_id IS NOT NULL)),
  CHECK (later_to IS NULL OR later_to >= later_from),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, lodgement_id)
    REFERENCES app.bas_lodgement (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, statement_id)
    REFERENCES app.bas_lodgement_statement (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, answered_by) REFERENCES app.app_user (tenant_id, id)
);
CREATE INDEX bas_lodged_change_answer_lookup
  ON app.bas_lodged_change_answer (tenant_id, lodgement_id, change_key, created_at);
COMMENT ON TABLE app.bas_lodged_change_answer IS
  'A person''s answer to a change of a lodged BAS period (T-0465, ADR-0140 A12): included in a named later BAS, or the BAS revised. Append-only; the latest per change counts.';

CREATE TRIGGER bas_lodgement_input_set_immutable BEFORE UPDATE OR DELETE ON app.bas_lodgement_input_set
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();
CREATE TRIGGER bas_lodgement_input_immutable BEFORE UPDATE OR DELETE ON app.bas_lodgement_input
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();
CREATE TRIGGER bas_lodged_change_answer_immutable BEFORE UPDATE OR DELETE ON app.bas_lodged_change_answer
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.bas_lodgement_input_set ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodgement_input_set FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodgement_input_set
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE app.bas_lodgement_input ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodgement_input FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodgement_input
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE app.bas_lodged_change_answer ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodged_change_answer FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodged_change_answer
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT ON app.bas_lodgement_input_set TO lf_app;
GRANT SELECT, INSERT ON app.bas_lodgement_input TO lf_app;
GRANT SELECT, INSERT ON app.bas_lodged_change_answer TO lf_app;
