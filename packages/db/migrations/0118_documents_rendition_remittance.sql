-- 0118 — T-0470 (T-0461 security review L-3; RQ-0256, DL-1684..DL-1686, ADR-0136 amendment 6).
-- Owner: packages/modules/documents.
--
-- A stored invoice PDF prints the remittance account designated when it was rendered. When that
-- account is replaced, every exit (email, API download, Salesforce link) must stop handing the PDF
-- out and a corrected PDF must be stored — without losing the original (renditions are immutable).
--
-- 1. app.document_rendition gets what the PDF prints, recorded at insert:
--    * remittance_printed: 'account' (prints remittance_bank_account_id), 'none' (prints no bank
--      details) or NULL = unknown. NULL never means "none printed" (RQ-0256 F6): rows stored before
--      0118 have NULL and are treated as not in force (a corrected version is rendered).
--    * remittance_bank_account_id: the bank-account row id, never its number, BSB or name. 0103's
--      "metadata never carries the remittance account" means the clear details (ADR-0079 control 4,
--      "Where decryption happens"); an opaque id is what app.ar_settings already stores (RQ-0256 F4).
--    Added nullable with no default: no table rewrite, the immutable trigger does not fire, legacy
--    rows stay byte for byte. The CHECK is satisfied by every legacy row (both NULL).
-- 2. app.document_rendition_reissue: later versions (2, 3, ...) of a stored rendition, append-only,
--    with the same PDF checks as 0103 + 0106. A reissue references its original by the original's
--    unique key, so it exists only for a stored document of the same tenant and company. The current
--    PDF of a document is its highest version (the original is version 1).
-- Forward-only and additive: nothing is dropped, renamed or updated. No function is created.

ALTER TABLE app.document_rendition
  ADD COLUMN remittance_printed text,
  ADD COLUMN remittance_bank_account_id uuid;
ALTER TABLE app.document_rendition
  ADD CONSTRAINT document_rendition_remittance_printed_check CHECK (
    (remittance_printed IS NULL AND remittance_bank_account_id IS NULL)
    OR (remittance_printed = 'none' AND remittance_bank_account_id IS NULL)
    OR (remittance_printed = 'account' AND remittance_bank_account_id IS NOT NULL)
  ),
  ADD CONSTRAINT document_rendition_remittance_account_fk
    FOREIGN KEY (tenant_id, company_id, remittance_bank_account_id)
    REFERENCES app.bank_account (tenant_id, company_id, id);
COMMENT ON COLUMN app.document_rendition.remittance_printed IS
  'What remittance account the PDF prints: account, none, or NULL = unknown (stored before 0118; T-0470).';
COMMENT ON COLUMN app.document_rendition.remittance_bank_account_id IS
  'The bank-account id the PDF prints (never its number or BSB); null unless remittance_printed = account.';

CREATE TABLE app.document_rendition_reissue (
  id                         uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id                  uuid        NOT NULL
                             DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                             REFERENCES app.tenant (id),
  company_id                 uuid        NOT NULL,
  document_type              text        NOT NULL,
  document_id                uuid        NOT NULL,
  version                    integer     NOT NULL CHECK (version BETWEEN 2 AND 10000),
  supersedes_id              uuid        NOT NULL,
  reason                     text        NOT NULL
                             CHECK (reason IN ('remittance_changed', 'remittance_unknown')),
  file_name                  text        NOT NULL CHECK (length(btrim(file_name)) BETWEEN 1 AND 255),
  content_type               text        NOT NULL CHECK (content_type = 'application/pdf'),
  size_bytes                 integer     NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
  sha256                     text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  content                    bytea       NOT NULL CHECK (octet_length(content) = size_bytes),
  source_event_id            uuid,
  remittance_printed         text        NOT NULL CHECK (remittance_printed IN ('account', 'none')),
  remittance_bank_account_id uuid,
  created_at                 timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT document_rendition_reissue_sha256_matches_content
    CHECK (sha256 = encode(sha256(content), 'hex')),
  CONSTRAINT document_rendition_reissue_remittance_check CHECK (
    (remittance_printed = 'none') = (remittance_bank_account_id IS NULL)
  ),
  UNIQUE (tenant_id, company_id, document_type, document_id, version),
  FOREIGN KEY (tenant_id, company_id, document_type, document_id)
    REFERENCES app.document_rendition (tenant_id, company_id, document_type, document_id),
  FOREIGN KEY (tenant_id, company_id, remittance_bank_account_id)
    REFERENCES app.bank_account (tenant_id, company_id, id)
);
COMMENT ON TABLE app.document_rendition_reissue IS
  'Later versions of a stored rendition when the printed remittance account is no longer in force; append-only (T-0470, RQ-0256).';
COMMENT ON COLUMN app.document_rendition_reissue.supersedes_id IS
  'The id of the version this one replaces: the original document_rendition row or the previous reissue.';
CREATE TRIGGER document_rendition_reissue_immutable
  BEFORE UPDATE OR DELETE ON app.document_rendition_reissue
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.document_rendition_reissue ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.document_rendition_reissue FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.document_rendition_reissue
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.document_rendition_reissue TO lf_app;
