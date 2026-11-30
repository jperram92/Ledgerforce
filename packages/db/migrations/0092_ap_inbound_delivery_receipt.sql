-- 0092 (reserved number 0094 for round 16, row D; built as 0092 because the runner requires gapless numbering — the lead renumbers at merge) —
-- Bills inbox SaaS transport: delivery receipts for signed-body providers (SendGrid Inbound
-- Parse) (T-0223, ADR-0126, RQ-0208, DL-1161, DL-1162). Owner: packages/modules/ap
-- (sendgrid-inbound.ts).
--
-- * app.inbound_delivery_receipt: one row per accepted delivery and company, written in the ingest
--   transaction BEFORE the message is parsed. replay_sha256 = SHA-256 of the signed message
--   (timestamp ‖ raw body; SendGrid signs the whole body, so only an identical request repeats it,
--   and ECDSA signatures are malleable, so the signature is not the id). The unique index on
--   (provider, replay_sha256, company_id) holds across RLS: a repeat for a company is answered
--   duplicate and nothing is parsed or stored; one message to two companies' addresses gives one
--   row in each.
-- * Why not app.inbound_webhook_receipt with provider 'sendgrid': its CHECK provider IN ('mailgun')
--   (0079) cannot be widened — the runner refuses DROP CONSTRAINT (precedents 0054, 0062, 0091).
--   Here the provider is checked by format, so a later transport (T-0224) reuses this table.
-- * Tenant-owned: RLS ENABLE + FORCE, tenant_isolation, explicit lf_app grants (SELECT, INSERT,
--   UPDATE of inbox_item_id only — linking the item once). Never deleted.
-- Forward-only and additive: one new table, its indexes, policy and grants.

CREATE TABLE app.inbound_delivery_receipt (
  id              uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id       uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                              REFERENCES app.tenant (id),
  company_id      uuid        NOT NULL,
  provider        text        NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{1,31}$'),
  replay_sha256   bytea       NOT NULL CHECK (octet_length(replay_sha256) = 32),
  inbox_item_id   uuid,
  received_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, inbox_item_id) REFERENCES app.bill_inbox_item (tenant_id, company_id, id)
);
COMMENT ON TABLE app.inbound_delivery_receipt IS
  'Accepted signed-body inbound deliveries (ADR-0126): SHA-256 of the signed message per company (replay guard, written before parsing), linked to the inbox item. Never deleted.';
CREATE UNIQUE INDEX inbound_delivery_receipt_key_uq
  ON app.inbound_delivery_receipt (provider, replay_sha256, company_id);

ALTER TABLE app.inbound_delivery_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.inbound_delivery_receipt FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.inbound_delivery_receipt
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.inbound_delivery_receipt TO lf_app;
GRANT UPDATE (inbox_item_id) ON app.inbound_delivery_receipt TO lf_app;
