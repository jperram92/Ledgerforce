-- 0092 (reserved 0093; run locally as 0092 for a gapless sequence, the lead renumbers at merge) — Single-supply contract variation dated at agreement (T-0232, ADR-0125, RQ-0207, golden
-- GP-057, DL-1150..DL-1154). Owner: packages/modules/ar.
--
-- * app.single_supply_variation: one row per variation of a contract, in the order recorded. It
--   holds the date of agreement, the varied GST-exclusive total, the signed change, the signed
--   GST posted for it (GP-057a/b on an accruals contract with GST attributed) and that entry
--   (a change whose GST rounds to 0.00 still posts its coded line, so change_tax may be 0 with an
--   entry), or change_tax 0 and entry NULL when nothing is posted (nothing attributed, cash basis). The
--   contract's known total and attributed GST are derived from these rows (the contract row is
--   immutable). The rules on dates, the open contract and the cash received are enforced by the
--   module under the contract lock.
-- * Immutable (UPDATE/DELETE raise; lf_app SELECT/INSERT only), tenant-owned with RLS ENABLE +
--   FORCE and the tenant_isolation policy. Money NUMERIC(19,4), whole cents.

CREATE TABLE app.single_supply_variation (
  id               uuid          NOT NULL DEFAULT gen_random_uuid(),
  tenant_id        uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                 REFERENCES app.tenant (id),
  company_id       uuid          NOT NULL,
  contract_id      uuid          NOT NULL,
  variation_date   date          NOT NULL,
  varied_net       numeric(19,4) NOT NULL CHECK (varied_net > 0 AND varied_net = round(varied_net, 2)),
  change_net       numeric(19,4) NOT NULL CHECK (change_net <> 0 AND change_net = round(change_net, 2)),
  change_tax       numeric(19,4) NOT NULL CHECK (change_tax = round(change_tax, 2)),
  entry_id         uuid,
  reason           text          NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  idempotency_key  text          NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  created_by       uuid,
  created_at       timestamptz   NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, idempotency_key),
  CHECK (sign(change_tax) * sign(change_net) >= 0),
  CHECK (change_tax = 0 OR entry_id IS NOT NULL),
  FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES app.single_supply_contract (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, entry_id) REFERENCES app.journal_entry (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES app.app_user (tenant_id, id)
);
CREATE INDEX single_supply_variation_contract ON app.single_supply_variation (tenant_id, contract_id, variation_date);
COMMENT ON TABLE app.single_supply_variation IS
  'Contract variations of a single supply dated at agreement (GP-057, ADR-0125): varied total, signed change and the GST posted for it (0 and no entry when nothing is attributed). Immutable.';

CREATE TRIGGER single_supply_variation_immutable BEFORE UPDATE OR DELETE ON app.single_supply_variation
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.single_supply_variation ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.single_supply_variation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.single_supply_variation
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.single_supply_variation TO lf_app;
