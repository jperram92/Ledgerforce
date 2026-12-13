-- 0104 — Adjustment notes issued as numbered, dated documents (T-0293, ADR-0140, RQ-0243,
-- DL-1495..DL-1499). Owner: packages/modules/ar. Locally numbered 0104; the lead renumbers at merge.
--
-- * app.adjustment_note: one row per decreasing-adjustment source, issued by the ar module's
--   issueAdjustmentNote — source_type single_supply_cancellation / single_supply_refund /
--   single_supply_final_invoice (source_id = the contract, one each per contract) or
--   single_supply_variation (source_id = the variation). source_id is polymorphic, so the module
--   checks it exists; the contract, customer, decrease entry and issuer have foreign keys.
-- * The number comes from the credit-note series (ar_credit_note_document, gapless row lock, the
--   same counter as app.credit_note), so it is unique per company. The particulars are copied at
--   issue: reason, decrease net / GST / gross, the earlier document adjusted, the source document
--   date; the issue date is on or after it.
-- * Not a ledger table: nothing posts. Immutable (UPDATE/DELETE raise, also for the owner),
--   tenant-owned with RLS ENABLE + FORCE and tenant_isolation; lf_app SELECT and INSERT only.
--   Money NUMERIC(19,4), whole cents.

CREATE TABLE app.adjustment_note (
  id                 uuid          PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id          uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                   REFERENCES app.tenant (id),
  company_id         uuid          NOT NULL,
  adjustment_note_no text          NOT NULL CHECK (length(btrim(adjustment_note_no)) BETWEEN 1 AND 60),
  issue_date         date          NOT NULL,
  source_type        text          NOT NULL CHECK (source_type IN ('single_supply_cancellation',
                                   'single_supply_refund', 'single_supply_final_invoice',
                                   'single_supply_variation')),
  source_id          uuid          NOT NULL,
  source_date        date          NOT NULL,
  contract_id        uuid          NOT NULL,
  party_id           uuid          NOT NULL,
  entry_id           uuid          NOT NULL,
  reason             text          NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  decrease_net       numeric(19,4) NOT NULL CHECK (decrease_net > 0 AND decrease_net = round(decrease_net, 2)),
  decrease_tax       numeric(19,4) NOT NULL CHECK (decrease_tax >= 0 AND decrease_tax = round(decrease_tax, 2)),
  decrease_gross     numeric(19,4) NOT NULL,
  adjusts            text          NOT NULL CHECK (length(btrim(adjusts)) BETWEEN 1 AND 300),
  issued_by          uuid,
  created_at         timestamptz   NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, adjustment_note_no),
  UNIQUE (tenant_id, company_id, source_type, source_id),
  CHECK (decrease_gross = decrease_net + decrease_tax),
  CHECK (issue_date >= source_date),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES app.single_supply_contract (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES app.party (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, entry_id) REFERENCES app.journal_entry (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, issued_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.adjustment_note IS
  'Adjustment notes issued for decreasing adjustments (T-0293, ADR-0140): number from ar_credit_note_document, issue date, source, particulars of the posted decrease. One per source; immutable.';

CREATE TRIGGER adjustment_note_immutable BEFORE UPDATE OR DELETE ON app.adjustment_note
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.adjustment_note ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.adjustment_note FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.adjustment_note
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.adjustment_note TO lf_app;
