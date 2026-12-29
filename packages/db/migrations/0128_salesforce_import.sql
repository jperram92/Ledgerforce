-- 0128 — The first import of a company's Salesforce data (T-0519 part 4, ADR-0152 decision 3,
-- DL-1833). Owner: packages/connectors/salesforce (polling). Additive only. First numbered 0124,
-- then 0127; renumbered 0128 after this branch's catch-up migration (0127). The coordinator
-- settles the final number at the merge.
--
-- * app.salesforce_import: one row per company. `status` running → done (never back). The step
--   lease (`step_holder`, `step_lease_until`, database clock) lets one worker run one bounded step
--   at a time; a dead holder's lease expires. While an import runs, ordinary polls and the
--   nightly replay of the company wait.
-- * app.salesforce_import_object: one row per (company, Salesforce object), with its place in the
--   reference order, the records read and when it finished. Applied/issue counts are not stored:
--   they are counted from the processed changes (app.salesforce_inbound_change, source
--   'import:<Object>'), so they cannot drift from what happened.
-- * Tenant-owned: RLS ENABLE + FORCE, tenant_isolation, explicit lf_app grants. Nothing is deleted.

CREATE TABLE app.salesforce_import (
  tenant_id         uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                REFERENCES app.tenant (id),
  company_id        uuid        NOT NULL,
  status            text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done')),
  started_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at       timestamptz,
  step_holder       uuid,
  step_lease_until  timestamptz,
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  CONSTRAINT salesforce_import_done_has_finish CHECK ((status = 'done') = (finished_at IS NOT NULL))
);
COMMENT ON TABLE app.salesforce_import IS
  'First import of a company''s Salesforce data (T-0519, ADR-0152): status and the one-step-at-a-time lease.';

CREATE FUNCTION app.salesforce_import_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.started_at, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.started_at, OLD.created_at) THEN
    RAISE EXCEPTION 'salesforce import: identity columns never change'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'done' AND (NEW.status, NEW.finished_at) IS DISTINCT FROM (OLD.status, OLD.finished_at) THEN
    RAISE EXCEPTION 'salesforce import: a finished import stays finished'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER salesforce_import_guard BEFORE UPDATE ON app.salesforce_import
  FOR EACH ROW EXECUTE FUNCTION app.salesforce_import_guard();
CREATE TRIGGER salesforce_import_never_deleted BEFORE DELETE ON app.salesforce_import
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.salesforce_import ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.salesforce_import FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.salesforce_import
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.salesforce_import TO lf_app;
GRANT UPDATE (status, finished_at, step_holder, step_lease_until, updated_at)
  ON app.salesforce_import TO lf_app;

CREATE TABLE app.salesforce_import_object (
  tenant_id    uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                           REFERENCES app.tenant (id),
  company_id   uuid        NOT NULL,
  entity_name  text        NOT NULL CHECK (entity_name ~ '^[A-Za-z][A-Za-z0-9_]{0,79}$'),
  position     smallint    NOT NULL CHECK (position BETWEEN 1 AND 100),
  read_count   bigint      NOT NULL DEFAULT 0 CHECK (read_count >= 0),
  started_at   timestamptz,
  done_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, company_id, entity_name),
  UNIQUE (tenant_id, company_id, position),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.salesforce_import (tenant_id, company_id),
  CONSTRAINT salesforce_import_object_done_after_start CHECK (done_at IS NULL OR started_at IS NOT NULL)
);
COMMENT ON TABLE app.salesforce_import_object IS
  'Per-object progress of a first Salesforce import (T-0519): reference order, records read, when done.';

CREATE FUNCTION app.salesforce_import_object_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.entity_name, NEW.position, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.entity_name, OLD.position, OLD.created_at) THEN
    RAISE EXCEPTION 'salesforce import object %: identity columns never change', OLD.entity_name
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.read_count < OLD.read_count
     OR (OLD.started_at IS NOT NULL AND NEW.started_at IS DISTINCT FROM OLD.started_at)
     OR (OLD.done_at IS NOT NULL AND NEW.done_at IS DISTINCT FROM OLD.done_at) THEN
    RAISE EXCEPTION 'salesforce import object %: progress never moves backward', OLD.entity_name
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER salesforce_import_object_guard BEFORE UPDATE ON app.salesforce_import_object
  FOR EACH ROW EXECUTE FUNCTION app.salesforce_import_object_guard();
CREATE TRIGGER salesforce_import_object_never_deleted BEFORE DELETE ON app.salesforce_import_object
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.salesforce_import_object ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.salesforce_import_object FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.salesforce_import_object
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.salesforce_import_object TO lf_app;
GRANT UPDATE (read_count, started_at, done_at, updated_at)
  ON app.salesforce_import_object TO lf_app;
