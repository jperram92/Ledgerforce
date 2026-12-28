-- 0122 — Lodgement statements: what a lodged BAS actually reported, a revision with the ATO, or a
-- correction of a mistyped record (T-0464, RQ-0257, DL-1739, DL-1740, ADR-0140 amendment A10).
-- Owner: packages/modules/ar (single-supply BAS preparation). Forward-only and additive: the
-- tables of migrations 0109, 0116 and 0117 are not changed or dropped.
--
-- * app.bas_lodgement_statement: append-only versions of a lodgement's record. Version 1, 2, ...
--   supersedes the previous version; the 0116 snapshot (if any) counts as version 0. The latest
--   version is the lodgement's effective record. Kinds:
--   - entered: what the BAS as lodged reported (labels and decreases), when it differs from the
--     stored snapshot, or to state the stored claims are what was lodged;
--   - revision: the BAS was revised with the ATO on revised_on;
--   - correction: the record was mistyped (lodgement day, or the decreases ticked);
--   - at_lodgement / preparer_confirmed: a recording or confirmation stored here instead of in the
--     0116 tables because a decrease it claims is still listed as claimed by a superseded 0116
--     snapshot (the 0116 one-claim index counts superseded rows and is kept). Version 1 only, and
--     only for a lodgement without a 0116 snapshot.
--   lodged_on is the effective lodgement day (a correction may change it); reason is required for
--   entered, revision and correction.
-- * app.bas_lodgement_statement_label / _decrease: as the 0116 label and decrease tables, with the
--   same "complete once stored" counts (0117) and the same real-decrease check.
-- * A decrease is claimed by at most one lodgement's effective record when that record is one of
--   LedgerForce's own (at lodgement, preparer confirmed; RQ-0257 F1: an error is corrected once):
--   a deferred check at commit, under a per-tenant advisory lock. Statements (entered, revision,
--   correction) say what a BAS really lodged and may record a double claim, which then warns on
--   both BASs (review 1 M4, ADR-0140 A11).
-- * Review 1 (ADR-0140 A11): statements hold the labels as presented on the BAS (label_form),
--   only the labels given; each statement decrease row says whether the preparer answered for it
--   (checked); a revision carries the confirmation that it was lodged with the ATO and an optional
--   ATO reference; a correction keeps the revision day.
-- * Views (security_invoker, the caller's RLS applies): app.bas_lodgement_effective (lodgements
--   with the effective lodgement day), app.bas_lodgement_record (every version),
--   app.bas_lodgement_record_decrease (every version's decreases),
--   app.bas_lodgement_record_effective, app.bas_lodgement_record_label_effective and
--   app.bas_lodgement_record_decrease_effective (the latest version's rows).
-- * Not ledger tables: nothing posts. Immutable (UPDATE/DELETE raise, also for the owner),
--   tenant-owned with RLS ENABLE + FORCE and tenant_isolation; lf_app SELECT and INSERT only.
-- * Every function pins search_path (pg_catalog first, pg_temp last).

CREATE TABLE app.bas_lodgement_statement (
  id              uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id       uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                              REFERENCES app.tenant (id),
  company_id      uuid        NOT NULL,
  lodgement_id    uuid        NOT NULL,
  version         integer     NOT NULL CHECK (version >= 1),
  kind            text        NOT NULL CHECK (kind IN (
                                'entered', 'revision', 'correction', 'at_lodgement', 'preparer_confirmed')),
  lodged_on       date        NOT NULL,
  revised_on      date,
  reason          text        CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 500),
  label_count     integer     NOT NULL DEFAULT 0 CHECK (label_count >= 0),
  -- Review 1 B1 (ADR-0140 A11): statements hold the labels as presented on the BAS (G7 and G18
  -- included, never negative); the recording kinds hold the raw signed figures of the preparation.
  label_form      text        NOT NULL DEFAULT 'raw' CHECK (label_form IN ('raw', 'presented')),
  -- Review 1 M6: a revision is recorded only once the preparer confirms it was lodged with the ATO.
  lodged_with_ato boolean     NOT NULL DEFAULT false,
  ato_reference   text        CHECK (ato_reference IS NULL OR length(btrim(ato_reference)) BETWEEN 1 AND 50),
  -- Re-review 2 R4 (ADR-0140 A13): the preparer checked that this revision is the latest the ATO
  -- holds, although an earlier recorded revision has a later revision day.
  latest_confirmed boolean    NOT NULL DEFAULT false,
  decrease_count  integer     NOT NULL DEFAULT 0 CHECK (decrease_count >= 0),
  -- Re-review 2 R1/R2: the included corrections the statement declares (as label_count).
  correction_count integer    NOT NULL DEFAULT 0 CHECK (correction_count >= 0),
  recorded_by     uuid,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, lodgement_id, version),
  -- Review 1 minor 1: a correction after a revision keeps the revision day.
  CHECK (kind <> 'revision' OR revised_on IS NOT NULL),
  CHECK (kind IN ('revision', 'correction') OR revised_on IS NULL),
  CHECK (kind <> 'revision' OR lodged_with_ato),
  CHECK (kind = 'revision' OR NOT latest_confirmed),
  CHECK ((kind IN ('entered', 'revision', 'correction')) = (label_form = 'presented')),
  CHECK (revised_on IS NULL OR revised_on >= lodged_on),
  CHECK (kind IN ('at_lodgement', 'preparer_confirmed') OR reason IS NOT NULL),
  CHECK (kind NOT IN ('at_lodgement', 'preparer_confirmed') OR version = 1),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, lodgement_id)
    REFERENCES app.bas_lodgement (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, recorded_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.bas_lodgement_statement IS
  'Append-only versions of what a lodged BAS reported: entered, revision, correction (T-0464, ADR-0140 A10). The latest version is effective. Immutable.';

CREATE TABLE app.bas_lodgement_statement_label (
  tenant_id     uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                              REFERENCES app.tenant (id),
  statement_id  uuid          NOT NULL,
  label         text          NOT NULL CHECK (label ~ '^[A-Z0-9]{1,4}$'),
  amount        numeric(19,4) NOT NULL,
  PRIMARY KEY (tenant_id, statement_id, label),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES app.bas_lodgement_statement (tenant_id, id)
);
COMMENT ON TABLE app.bas_lodgement_statement_label IS
  'BAS labels of a lodgement statement (T-0464). Immutable.';

CREATE TABLE app.bas_lodgement_statement_decrease (
  id            uuid          PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id     uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                              REFERENCES app.tenant (id),
  company_id    uuid          NOT NULL,
  statement_id  uuid          NOT NULL,
  treatment     text          NOT NULL
                              CHECK (treatment IN ('excluded', 'claimed_in_period', 'carried_in')),
  source_type   text          NOT NULL CHECK (source_type IN (
                                'single_supply_cancellation', 'single_supply_refund',
                                'single_supply_final_invoice', 'single_supply_variation')),
  source_id     uuid          NOT NULL,
  entry_id      uuid          NOT NULL,
  decrease_net  numeric(19,4) NOT NULL CHECK (decrease_net > 0),
  decrease_tax  numeric(19,4) NOT NULL CHECK (decrease_tax > 0),
  -- Review 1 M3: the preparer answered for this decrease (checked it against the BAS as lodged).
  -- Only an answered row settles a warning about it; a prefilled tick left unchanged does not.
  checked       boolean       NOT NULL DEFAULT false,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, statement_id, source_type, source_id),
  FOREIGN KEY (tenant_id, company_id, statement_id)
    REFERENCES app.bas_lodgement_statement (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, entry_id)
    REFERENCES app.journal_entry (tenant_id, company_id, id)
);
COMMENT ON TABLE app.bas_lodgement_statement_decrease IS
  'Decreases with GST over $75 a lodgement statement says the BAS left out, claimed in its period or carried in (T-0464). Immutable.';
CREATE INDEX bas_lodgement_statement_decrease_source
  ON app.bas_lodgement_statement_decrease (tenant_id, company_id, source_type, source_id);

-- A statement head: versions follow on without gaps, the day is after the period, and the two
-- recording kinds stand in only for a lodgement without a 0116 snapshot. Rows of another tenant
-- are left to RLS WITH CHECK (42501).
CREATE FUNCTION app.bas_lodgement_statement_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  l       record;
  latest  integer;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW;
  END IF;
  SELECT period_to INTO l FROM app.bas_lodgement
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.lodgement_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BAS lodgement % not found', NEW.lodgement_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.lodged_on <= l.period_to THEN
    RAISE EXCEPTION 'lodgement day % is not after the period end %', NEW.lodged_on, l.period_to
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(max(version), 0) INTO latest FROM app.bas_lodgement_statement
   WHERE tenant_id = NEW.tenant_id AND lodgement_id = NEW.lodgement_id;
  IF NEW.version <> latest + 1 THEN
    RAISE EXCEPTION 'statement version % of lodgement % does not follow version %',
      NEW.version, NEW.lodgement_id, latest USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind IN ('at_lodgement', 'preparer_confirmed') AND EXISTS (
       SELECT 1 FROM app.bas_lodgement_snapshot s
        WHERE s.tenant_id = NEW.tenant_id AND s.lodgement_id = NEW.lodgement_id) THEN
    RAISE EXCEPTION 'lodgement % already has a snapshot', NEW.lodgement_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION app.bas_lodgement_statement_guard() IS
  'Statement head: gap-free versions, lodgement day after the period, recording kinds only without a 0116 snapshot (T-0464, migration ar_bas_lodgement_statement).';

CREATE TRIGGER bas_lodgement_statement_guard BEFORE INSERT ON app.bas_lodgement_statement
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_statement_guard();

-- A label or decrease row: only while its statement is being stored, and a decrease only for a
-- real decrease of the company (as 0117 for snapshots).
CREATE FUNCTION app.bas_lodgement_statement_row_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  s       record;
  stored  integer;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW;
  END IF;
  SELECT company_id, label_count, decrease_count INTO s
    FROM app.bas_lodgement_statement
   WHERE tenant_id = NEW.tenant_id AND id = NEW.statement_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BAS lodgement statement % not found', NEW.statement_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF TG_TABLE_NAME = 'bas_lodgement_statement_label' THEN
    SELECT count(*) INTO stored FROM app.bas_lodgement_statement_label
     WHERE tenant_id = NEW.tenant_id AND statement_id = NEW.statement_id;
    IF stored >= s.label_count THEN
      RAISE EXCEPTION 'BAS lodgement statement % is already stored complete with % labels',
        NEW.statement_id, s.label_count USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT count(*) INTO stored FROM app.bas_lodgement_statement_decrease
   WHERE tenant_id = NEW.tenant_id AND statement_id = NEW.statement_id;
  IF stored >= s.decrease_count THEN
    RAISE EXCEPTION 'BAS lodgement statement % is already stored complete with % decreases',
      NEW.statement_id, s.decrease_count USING ERRCODE = 'check_violation';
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
COMMENT ON FUNCTION app.bas_lodgement_statement_row_guard() IS
  'Statement label/decrease rows: only while the statement is being stored, and a decrease only for a real decrease of the company (T-0464, migration ar_bas_lodgement_statement).';

CREATE TRIGGER bas_lodgement_statement_label_guard BEFORE INSERT ON app.bas_lodgement_statement_label
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_statement_row_guard();
CREATE TRIGGER bas_lodgement_statement_decrease_guard BEFORE INSERT ON app.bas_lodgement_statement_decrease
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_statement_row_guard();

-- At commit, a new statement has exactly the rows it declares.
CREATE FUNCTION app.bas_lodgement_statement_complete() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  labels      integer;
  decreases   integer;
  corrections integer;
BEGIN
  SELECT count(*) INTO labels FROM app.bas_lodgement_statement_label
   WHERE tenant_id = NEW.tenant_id AND statement_id = NEW.id;
  SELECT count(*) INTO decreases FROM app.bas_lodgement_statement_decrease
   WHERE tenant_id = NEW.tenant_id AND statement_id = NEW.id;
  SELECT count(*) INTO corrections FROM app.bas_lodgement_included_correction
   WHERE tenant_id = NEW.tenant_id AND record_id = NEW.id;
  IF corrections <> NEW.correction_count THEN
    RAISE EXCEPTION 'BAS lodgement statement % declares % corrections but has %',
      NEW.id, NEW.correction_count, corrections USING ERRCODE = 'check_violation';
  END IF;
  IF labels <> NEW.label_count OR decreases <> NEW.decrease_count THEN
    RAISE EXCEPTION 'BAS lodgement statement % declares % labels and % decreases but has % and %',
      NEW.id, NEW.label_count, NEW.decrease_count, labels, decreases
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
COMMENT ON FUNCTION app.bas_lodgement_statement_complete() IS
  'Deferred: a statement commits only with exactly the label, decrease and included-correction rows it declares (T-0464, migration ar_bas_lodgement_statement).';

CREATE CONSTRAINT TRIGGER bas_lodgement_statement_complete
  AFTER INSERT ON app.bas_lodgement_statement
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_statement_complete();

CREATE TRIGGER bas_lodgement_statement_immutable BEFORE UPDATE OR DELETE ON app.bas_lodgement_statement
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();
CREATE TRIGGER bas_lodgement_statement_label_immutable BEFORE UPDATE OR DELETE ON app.bas_lodgement_statement_label
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();
CREATE TRIGGER bas_lodgement_statement_decrease_immutable BEFORE UPDATE OR DELETE ON app.bas_lodgement_statement_decrease
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.bas_lodgement_statement ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodgement_statement FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodgement_statement
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE app.bas_lodgement_statement_label ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodgement_statement_label FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodgement_statement_label
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE app.bas_lodgement_statement_decrease ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodgement_statement_decrease FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodgement_statement_decrease
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT ON app.bas_lodgement_statement TO lf_app;
GRANT SELECT, INSERT ON app.bas_lodgement_statement_label TO lf_app;
GRANT SELECT, INSERT ON app.bas_lodgement_statement_decrease TO lf_app;

-- Every version of a lodgement's record: the 0116 snapshot as version 0, then the statements.
CREATE VIEW app.bas_lodgement_record WITH (security_invoker = true) AS
  SELECT s.tenant_id, s.company_id, s.lodgement_id, s.id, 0 AS version, s.origin,
         l.lodged_on, NULL::date AS revised_on, NULL::text AS reason, s.recorded_by, s.created_at,
         'raw'::text AS label_form, false AS lodged_with_ato, NULL::text AS ato_reference,
         false AS latest_confirmed
    FROM app.bas_lodgement_snapshot s
    JOIN app.bas_lodgement l ON l.tenant_id = s.tenant_id AND l.id = s.lodgement_id
  UNION ALL
  SELECT t.tenant_id, t.company_id, t.lodgement_id, t.id, t.version, t.kind, t.lodged_on,
         t.revised_on, t.reason, t.recorded_by, t.created_at, t.label_form, t.lodged_with_ato,
         t.ato_reference, t.latest_confirmed
    FROM app.bas_lodgement_statement t;
COMMENT ON VIEW app.bas_lodgement_record IS
  'Every version of a lodged BAS record: the 0116 snapshot (version 0) and the 0120 statements (T-0464). security_invoker: the caller''s RLS applies.';

-- The latest version of each lodgement's record.
CREATE VIEW app.bas_lodgement_record_effective WITH (security_invoker = true) AS
  SELECT r.* FROM app.bas_lodgement_record r
   WHERE r.version = (SELECT max(r2.version) FROM app.bas_lodgement_record r2
                       WHERE r2.tenant_id = r.tenant_id AND r2.lodgement_id = r.lodgement_id);
COMMENT ON VIEW app.bas_lodgement_record_effective IS
  'The effective (latest) record of each lodged BAS (T-0464, ADR-0140 A10). security_invoker.';

CREATE VIEW app.bas_lodgement_record_label_effective WITH (security_invoker = true) AS
  SELECT e.tenant_id, e.lodgement_id, e.id AS snapshot_id, x.label, x.amount, e.label_form
    FROM app.bas_lodgement_record_effective e
    JOIN app.bas_lodgement_snapshot_label x ON x.tenant_id = e.tenant_id AND x.snapshot_id = e.id
   WHERE e.version = 0
  UNION ALL
  SELECT e.tenant_id, e.lodgement_id, e.id, y.label, y.amount, e.label_form
    FROM app.bas_lodgement_record_effective e
    JOIN app.bas_lodgement_statement_label y ON y.tenant_id = e.tenant_id AND y.statement_id = e.id
   WHERE e.version > 0;
COMMENT ON VIEW app.bas_lodgement_record_label_effective IS
  'Labels of the effective record of each lodged BAS (T-0464). security_invoker.';

-- The decreases of every version (snapshot_id names the version's id).
CREATE VIEW app.bas_lodgement_record_label WITH (security_invoker = true) AS
  SELECT x.tenant_id, s.lodgement_id, x.snapshot_id, x.label, x.amount, 'raw'::text AS label_form
    FROM app.bas_lodgement_snapshot_label x
    JOIN app.bas_lodgement_snapshot s ON s.tenant_id = x.tenant_id AND s.id = x.snapshot_id
  UNION ALL
  SELECT y.tenant_id, t.lodgement_id, y.statement_id, y.label, y.amount, t.label_form
    FROM app.bas_lodgement_statement_label y
    JOIN app.bas_lodgement_statement t ON t.tenant_id = y.tenant_id AND t.id = y.statement_id;
COMMENT ON VIEW app.bas_lodgement_record_label IS
  'Labels of every version of a lodged BAS record, for the version history an auditor reads (T-0464 review 1 M5). security_invoker.';

CREATE VIEW app.bas_lodgement_record_decrease WITH (security_invoker = true) AS
  SELECT x.tenant_id, x.company_id, s.lodgement_id, x.snapshot_id, x.treatment, x.source_type,
         x.source_id, x.entry_id, x.decrease_net, x.decrease_tax,
         s.origin = 'preparer_confirmed' AS checked
    FROM app.bas_lodgement_snapshot_decrease x
    JOIN app.bas_lodgement_snapshot s ON s.tenant_id = x.tenant_id AND s.id = x.snapshot_id
  UNION ALL
  SELECT y.tenant_id, y.company_id, t.lodgement_id, y.statement_id, y.treatment, y.source_type,
         y.source_id, y.entry_id, y.decrease_net, y.decrease_tax,
         y.checked OR t.kind = 'preparer_confirmed' AS checked
    FROM app.bas_lodgement_statement_decrease y
    JOIN app.bas_lodgement_statement t ON t.tenant_id = y.tenant_id AND t.id = y.statement_id;
COMMENT ON VIEW app.bas_lodgement_record_decrease IS
  'Decreases of every version of a lodged BAS record (T-0464). security_invoker.';

CREATE VIEW app.bas_lodgement_record_decrease_effective WITH (security_invoker = true) AS
  SELECT d.* FROM app.bas_lodgement_record_decrease d
    JOIN app.bas_lodgement_record_effective e ON e.tenant_id = d.tenant_id AND e.id = d.snapshot_id;
COMMENT ON VIEW app.bas_lodgement_record_decrease_effective IS
  'Decreases of the effective record of each lodged BAS (T-0464). security_invoker.';

-- Lodgements with the effective lodgement day (a correction may change it).
CREATE VIEW app.bas_lodgement_effective WITH (security_invoker = true) AS
  SELECT l.id, l.tenant_id, l.company_id, l.period_from, l.period_to,
         coalesce((SELECT t.lodged_on FROM app.bas_lodgement_statement t
                    WHERE t.tenant_id = l.tenant_id AND t.lodgement_id = l.id
                    ORDER BY t.version DESC LIMIT 1), l.lodged_on) AS lodged_on,
         l.lodged_on AS recorded_lodged_on, l.reference, l.recorded_by, l.created_at
    FROM app.bas_lodgement l;
COMMENT ON VIEW app.bas_lodgement_effective IS
  'BAS lodgements with the effective lodgement day (T-0464, ADR-0140 A10); recorded_lodged_on is the day first recorded. security_invoker.';

GRANT SELECT ON app.bas_lodgement_record, app.bas_lodgement_record_effective,
  app.bas_lodgement_record_decrease, app.bas_lodgement_record_label,
  app.bas_lodgement_record_label_effective, app.bas_lodgement_record_decrease_effective,
  app.bas_lodgement_effective TO lf_app;

-- One claim per decrease among effective records (RQ-0257 F1), checked at commit for a new
-- statement or a new 0116 snapshot, under a per-tenant lock so two commits cannot both pass.
CREATE FUNCTION app.bas_lodgement_effective_one_claim() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  dup record;
BEGIN
  -- Review 1 M4 (ADR-0140 A11): a statement says what a BAS really lodged, so a decrease it
  -- claims may also be claimed by another BAS (a real double claim, which then warns on both until
  -- one is revised). Only the recording kinds, built from LedgerForce's own preparation, are held
  -- to one claim.
  IF TG_TABLE_NAME = 'bas_lodgement_statement' THEN
    IF to_jsonb(NEW) ->> 'kind' IN ('entered', 'revision', 'correction') THEN
      RETURN NULL;
    END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('lf.bas-claims:' || NEW.tenant_id::text, 0));
  SELECT d.source_type, d.source_id INTO dup
    FROM app.bas_lodgement_record_decrease_effective d
   WHERE d.tenant_id = NEW.tenant_id AND d.treatment <> 'excluded'
     AND (d.source_type, d.source_id) IN (
           SELECT x.source_type, x.source_id FROM app.bas_lodgement_record_decrease_effective x
            WHERE x.tenant_id = NEW.tenant_id AND x.snapshot_id = NEW.id
              AND x.treatment <> 'excluded')
   GROUP BY d.source_type, d.source_id
  HAVING count(DISTINCT d.lodgement_id) > 1
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '% % is claimed by more than one lodged BAS', dup.source_type, dup.source_id
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NULL;
END
$$;
COMMENT ON FUNCTION app.bas_lodgement_effective_one_claim() IS
  'Deferred: a decrease claimed by a recording (at lodgement, preparer confirmed) is claimed by no other lodged BAS''s effective record; statements may record a real double claim (T-0464, RQ-0257 F1, ADR-0140 A11, migration ar_bas_lodgement_statement).';

CREATE CONSTRAINT TRIGGER bas_lodgement_statement_one_claim
  AFTER INSERT ON app.bas_lodgement_statement
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_effective_one_claim();
CREATE CONSTRAINT TRIGGER bas_lodgement_snapshot_one_claim
  AFTER INSERT ON app.bas_lodgement_snapshot
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_effective_one_claim();

-- Re-review 2 R2/R1 (ADR-0140 A13, DL-1807): GST of an earlier lodged BAS that a later BAS's
-- record says it paid back or corrected, stored with that record version in its transaction:
--   decrease:<source type>:<source id>  a decrease claimed twice, paid back (amount = GST);
--   labels                              a GST difference of the earlier BAS's labels;
--   entry:<id> / allocation:<id>        a change to the earlier lodged period (T-0465, amount
--                                       computed from the ledger, so NULL).
-- `amount` is the GST payable this BAS reports for it: positive = more GST (paid back), negative =
-- less. Stored with a statement (version 1 or later), which declares how many; immutable;
-- tenant-owned (RLS); lf_app SELECT and INSERT only.
CREATE TABLE app.bas_lodgement_included_correction (
  tenant_id           uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                    REFERENCES app.tenant (id),
  company_id          uuid          NOT NULL,
  lodgement_id        uuid          NOT NULL,
  record_id           uuid          NOT NULL,
  source_lodgement_id uuid          NOT NULL,
  item_key            text          NOT NULL CHECK (
                        item_key = 'labels'
                        OR item_key ~ '^decrease:single_supply_(cancellation|refund|final_invoice|variation):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                        OR item_key ~ '^(entry|allocation):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  amount              numeric(19,4) CHECK (amount IS NULL OR amount <> 0),
  PRIMARY KEY (tenant_id, record_id, source_lodgement_id, item_key),
  FOREIGN KEY (tenant_id, record_id) REFERENCES app.bas_lodgement_statement (tenant_id, id),
  CHECK ((item_key ~ '^(entry|allocation):') = (amount IS NULL)),
  CHECK (source_lodgement_id <> lodgement_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, lodgement_id)
    REFERENCES app.bas_lodgement (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, source_lodgement_id)
    REFERENCES app.bas_lodgement (tenant_id, company_id, id)
);
COMMENT ON TABLE app.bas_lodgement_included_correction IS
  'GST of an earlier lodged BAS that a later BAS record version paid back or corrected (T-0464 re-review 2, ADR-0140 A13; changes to a lodged period, T-0465). Immutable; stored only with that version.';

CREATE FUNCTION app.bas_lodgement_included_correction_guard() RETURNS trigger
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
  SELECT lodgement_id, correction_count INTO s FROM app.bas_lodgement_statement
   WHERE tenant_id = NEW.tenant_id AND id = NEW.record_id;
  IF NOT FOUND OR s.lodgement_id <> NEW.lodgement_id THEN
    RAISE EXCEPTION 'BAS lodgement statement % of lodgement % not found', NEW.record_id, NEW.lodgement_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT count(*) INTO stored FROM app.bas_lodgement_included_correction
   WHERE tenant_id = NEW.tenant_id AND record_id = NEW.record_id;
  IF stored >= s.correction_count THEN
    RAISE EXCEPTION 'BAS lodgement statement % is already stored complete with % corrections',
      NEW.record_id, s.correction_count USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION app.bas_lodgement_included_correction_guard() IS
  'Included corrections: only while their statement is being stored (it declares correction_count; completeness is checked at commit) (T-0464 re-review 2, migration ar_bas_lodgement_statement).';
CREATE TRIGGER bas_lodgement_included_correction_guard BEFORE INSERT ON app.bas_lodgement_included_correction
  FOR EACH ROW EXECUTE FUNCTION app.bas_lodgement_included_correction_guard();
CREATE TRIGGER bas_lodgement_included_correction_immutable BEFORE UPDATE OR DELETE ON app.bas_lodgement_included_correction
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.bas_lodgement_included_correction ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodgement_included_correction FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodgement_included_correction
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.bas_lodgement_included_correction TO lf_app;

-- The corrections of each lodgement's effective record.
CREATE VIEW app.bas_lodgement_included_correction_effective WITH (security_invoker = true) AS
  SELECT i.* FROM app.bas_lodgement_included_correction i
    JOIN app.bas_lodgement_record_effective e ON e.tenant_id = i.tenant_id AND e.id = i.record_id;
COMMENT ON VIEW app.bas_lodgement_included_correction_effective IS
  'Corrections included by the effective record of each lodged BAS (T-0464 re-review 2). security_invoker.';
GRANT SELECT ON app.bas_lodgement_included_correction_effective TO lf_app;

