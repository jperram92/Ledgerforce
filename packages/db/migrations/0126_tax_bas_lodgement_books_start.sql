-- 0126 — What a recorded BAS said about the days not in LedgerForce (T-0528 AC-3, SS-PLAT-584,
-- DL-1844, DL-1849). Owner: packages/modules/tax (books-start.ts), written by the ar module's
-- recordLodgedBas in the recording transaction. Numbered after T-0518's 0125; the coordinator
-- renumbers at merge if another migration lands first.
--
-- * app.bas_lodgement_books_start: at most one row per lodgement, written only when the period
--   starts on or before the books start (the live opening balance's date, or without one the first
--   posted entry). kind, the first day in LedgerForce and the missing days, as the BAS screen
--   showed them when the BAS was recorded; a later opening balance does not change it.
-- * Not a ledger table: nothing posts. Immutable (UPDATE/DELETE raise, also for the owner),
--   tenant-owned with RLS ENABLE + FORCE and tenant_isolation; lf_app SELECT and INSERT only.

CREATE TABLE app.bas_lodgement_books_start (
  id            uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id     uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                            REFERENCES app.tenant (id),
  company_id    uuid        NOT NULL,
  lodgement_id  uuid        NOT NULL,
  kind          text        NOT NULL CHECK (kind IN ('opening_balance', 'first_entry')),
  starts_on     date        NOT NULL,
  missing_from  date        NOT NULL,
  missing_to    date        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, lodgement_id),
  CHECK (missing_from <= missing_to),
  CHECK (missing_to < starts_on),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, lodgement_id) REFERENCES app.bas_lodgement (tenant_id, id)
);
COMMENT ON TABLE app.bas_lodgement_books_start IS
  'T-0528: the days of a recorded BAS period not in LedgerForce when it was recorded (books start on or after the period start). Immutable.';

CREATE TRIGGER bas_lodgement_books_start_immutable BEFORE UPDATE OR DELETE ON app.bas_lodgement_books_start
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.bas_lodgement_books_start ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.bas_lodgement_books_start FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.bas_lodgement_books_start
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT ON app.bas_lodgement_books_start TO lf_app;
