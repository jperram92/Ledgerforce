-- 0109 — BAS lodgement record (T-0419, RQ-0247, DL-1561, DL-1562, ADR-0140 amendment A2).
-- Owner: packages/modules/tax. Numbered 0109 (0108 is T-0402's 0108_payments_stripe_payout_failure).
--
-- * app.bas_lodgement: one row per company and BAS period (period_from..period_to) whose BAS was
--   lodged, written by the tax module's recordBasLodgement: the day it was lodged (after the period
--   end; the module also checks it is not later than today in the company's report time zone), an
--   optional lodgement reference, who recorded it and when.
-- * Single-supply BAS preparation counts an adjustment note as held for a lodged period only when
--   the note was recorded (adjustment_note.created_at, company report time zone) on or before
--   lodged_on (RQ-0247): a note made later and dated back cannot clear a lodged period.
-- * Overlapping periods are refused by the module under a per-company advisory lock; the unique key
--   stops two rows for one period.
-- * Not a ledger table: nothing posts. Immutable (UPDATE/DELETE raise, also for the owner),
--   tenant-owned with RLS ENABLE + FORCE and tenant_isolation; lf_app SELECT and INSERT only.

CREATE TABLE app.bas_lodgement (
  id           uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id    uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                           REFERENCES app.tenant (id),
  company_id   uuid        NOT NULL,
  period_from  date        NOT NULL,
  period_to    date        NOT NULL,
  lodged_on    date        NOT NULL,
  reference    text        CHECK (reference IS NULL OR length(btrim(reference)) BETWEEN 1 AND 100),
  recorded_by  uuid,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, period_from, period_to),
  CHECK (period_from <= period_to),
  CHECK (lodged_on > period_to),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, recorded_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.bas_lodgement IS
  'BAS periods recorded as lodged (T-0419, ADR-0140 A2): period, lodgement day, reference. Adjustment notes count as held for the period only if recorded by lodged_on. Immutable.';

CREATE TRIGGER bas_lodgement_immutable BEFORE UPDATE OR DELETE ON app.bas_lodgement
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.bas_lodgement ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodgement FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodgement
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.bas_lodgement TO lf_app;
