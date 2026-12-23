-- 0116 — What a lodged BAS reported (T-0457, RQ-0254, DL-1633, DL-1634, ADR-0140 amendment A4).
-- Owner: packages/modules/ar (single-supply BAS preparation), beside the tax module's
-- app.bas_lodgement (migration 0109). T-0427 accounting review M1 (DL-1625).
--
-- * app.bas_lodgement_snapshot: at most one per lodgement. origin 'at_lodgement' is written with
--   the lodgement by recordLodgedBas (the prepared figures as lodged); 'preparer_confirmed' is
--   written by confirmLodgedBasDecreases for a lodgement recorded without a snapshot (before
--   T-0457, or through the tax module alone), when the preparer says which decreases that BAS
--   claimed. Labels are not known for a confirmed snapshot.
-- * app.bas_lodgement_snapshot_label: the reported labels (`reportedRaw`) of an at_lodgement
--   snapshot, NUMERIC(19,4), one row per label.
-- * app.bas_lodgement_snapshot_decrease: the decreases with GST over $75 the BAS dealt with:
--   'excluded' (left out of its own period), 'claimed_in_period' (claimed in its own period) and
--   'carried_in' (claimed from an earlier period). A decrease is claimed at most once per company
--   (partial unique index): a double claim cannot be stored.
-- * Not ledger tables: nothing posts. Immutable (UPDATE/DELETE raise, also for the owner),
--   tenant-owned with RLS ENABLE + FORCE and tenant_isolation; lf_app SELECT and INSERT only.

CREATE TABLE app.bas_lodgement_snapshot (
  id            uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id     uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                            REFERENCES app.tenant (id),
  company_id    uuid        NOT NULL,
  lodgement_id  uuid        NOT NULL,
  origin        text        NOT NULL CHECK (origin IN ('at_lodgement', 'preparer_confirmed')),
  recorded_by   uuid,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, lodgement_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, lodgement_id) REFERENCES app.bas_lodgement (tenant_id, id),
  FOREIGN KEY (tenant_id, recorded_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.bas_lodgement_snapshot IS
  'What a lodged BAS reported (T-0457, ADR-0140 A4): at_lodgement (figures as prepared and lodged) or preparer_confirmed (decreases confirmed later). Immutable.';

CREATE TABLE app.bas_lodgement_snapshot_label (
  tenant_id    uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                             REFERENCES app.tenant (id),
  snapshot_id  uuid          NOT NULL,
  label        text          NOT NULL CHECK (label ~ '^[A-Z0-9]{1,4}$'),
  amount       numeric(19,4) NOT NULL,
  PRIMARY KEY (tenant_id, snapshot_id, label),
  FOREIGN KEY (tenant_id, snapshot_id) REFERENCES app.bas_lodgement_snapshot (tenant_id, id)
);
COMMENT ON TABLE app.bas_lodgement_snapshot_label IS
  'Reported BAS labels (reportedRaw, before presentation) of an at_lodgement snapshot (T-0457). Immutable.';

CREATE TABLE app.bas_lodgement_snapshot_decrease (
  id            uuid          PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id     uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                              REFERENCES app.tenant (id),
  company_id    uuid          NOT NULL,
  snapshot_id   uuid          NOT NULL,
  treatment     text          NOT NULL
                              CHECK (treatment IN ('excluded', 'claimed_in_period', 'carried_in')),
  source_type   text          NOT NULL CHECK (source_type IN (
                                'single_supply_cancellation', 'single_supply_refund',
                                'single_supply_final_invoice', 'single_supply_variation')),
  source_id     uuid          NOT NULL,
  entry_id      uuid          NOT NULL,
  decrease_net  numeric(19,4) NOT NULL CHECK (decrease_net > 0),
  decrease_tax  numeric(19,4) NOT NULL CHECK (decrease_tax > 0),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, snapshot_id, source_type, source_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, snapshot_id) REFERENCES app.bas_lodgement_snapshot (tenant_id, id)
);
COMMENT ON TABLE app.bas_lodgement_snapshot_decrease IS
  'Decreases with GST over $75 a lodged BAS left out, claimed in its period or carried in (T-0457). One claim per decrease per company. Immutable.';

-- A decrease is claimed by at most one lodged BAS (RQ-0254 Finding 2; ATO: an error is corrected once).
CREATE UNIQUE INDEX bas_lodgement_snapshot_decrease_one_claim
  ON app.bas_lodgement_snapshot_decrease (tenant_id, company_id, source_type, source_id)
  WHERE treatment <> 'excluded';
CREATE INDEX bas_lodgement_snapshot_decrease_source
  ON app.bas_lodgement_snapshot_decrease (tenant_id, company_id, source_type, source_id);

CREATE TRIGGER bas_lodgement_snapshot_immutable BEFORE UPDATE OR DELETE ON app.bas_lodgement_snapshot
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();
CREATE TRIGGER bas_lodgement_snapshot_label_immutable BEFORE UPDATE OR DELETE ON app.bas_lodgement_snapshot_label
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();
CREATE TRIGGER bas_lodgement_snapshot_decrease_immutable BEFORE UPDATE OR DELETE ON app.bas_lodgement_snapshot_decrease
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.bas_lodgement_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodgement_snapshot FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodgement_snapshot
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE app.bas_lodgement_snapshot_label ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodgement_snapshot_label FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodgement_snapshot_label
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE app.bas_lodgement_snapshot_decrease ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodgement_snapshot_decrease FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodgement_snapshot_decrease
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT ON app.bas_lodgement_snapshot TO lf_app;
GRANT SELECT, INSERT ON app.bas_lodgement_snapshot_label TO lf_app;
GRANT SELECT, INSERT ON app.bas_lodgement_snapshot_decrease TO lf_app;
