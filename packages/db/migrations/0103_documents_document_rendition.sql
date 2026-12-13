-- T-0119 (ADR-0136, RQ-0234): stored renditions of issued documents — the PDF of a posted invoice,
-- rendered once by the worker on ar.invoice.posted and kept for email and the Salesforce PDF link.
--
-- * app.document_rendition mirrors app.document_attachment (migration 0045: bytea, PDF only, ≤ 10 MB,
--   sha256, append-only). document_attachment is not reused: its owner_type CHECK lists inbox items
--   and bills only, and widening it would need DROP CONSTRAINT (forward-only rule).
-- * One rendition per document: UNIQUE (tenant_id, company_id, document_type, document_id) makes the
--   job idempotent across redeliveries, Sync-issue retries and a second event for the same invoice.
-- * document_type is checked by format, not by a list, so statements and adjustment notes can be
--   added without dropping a constraint; the application accepts only 'customer_invoice' today.
-- * The row's metadata never carries the remittance account the PDF may print (ADR-0079 control 4).
-- * Tenant-owned: RLS ENABLE + FORCE, tenant_isolation, SELECT and INSERT for lf_app; nothing is
--   updated or deleted (immutable trigger, also for the owner).

CREATE TABLE app.document_rendition (
  id              uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id       uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                              REFERENCES app.tenant (id),
  company_id      uuid        NOT NULL,
  document_type   text        NOT NULL CHECK (document_type ~ '^[a-z][a-z_]{2,39}$'),
  document_id     uuid        NOT NULL,
  file_name       text        NOT NULL CHECK (length(btrim(file_name)) BETWEEN 1 AND 255),
  content_type    text        NOT NULL CHECK (content_type = 'application/pdf'),
  size_bytes      integer     NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
  sha256          text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  content         bytea       NOT NULL CHECK (octet_length(content) = size_bytes),
  source_event_id uuid,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, company_id, document_type, document_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id)
);
COMMENT ON TABLE app.document_rendition IS
  'Stored renditions (PDF, ≤ 10 MB) of issued documents, one per document; append-only (T-0119, ADR-0136).';
COMMENT ON COLUMN app.document_rendition.source_event_id IS
  'The outbox event whose delivery rendered it (null when rendered outside a delivery).';
CREATE TRIGGER document_rendition_immutable BEFORE UPDATE OR DELETE ON app.document_rendition
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.document_rendition ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.document_rendition FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.document_rendition
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.document_rendition TO lf_app;
