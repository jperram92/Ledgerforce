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
-- 1b. document_snapshot (T-0470 security review M-1, DL-1694): everything the PDF prints except the
--    bank details (the invoice document of packages/modules/documents without `bankTransfer`), so a
--    reissue changes only the remittance block: seller, ABN, customer, branding, lines and totals
--    are as first issued. NULL only on rows stored before 0118 (then remittance_printed is NULL too);
--    a row with a marker must have a snapshot, and no snapshot may carry bank details.
-- 2. app.document_rendition_reissue: later versions (2, 3, ...) of a stored rendition, append-only,
--    with the same PDF checks as 0103 + 0106. A reissue references its original by the original's
--    unique key, so it exists only for a stored document of the same tenant and company. The current
--    PDF of a document is its highest version (the original is version 1).
--    A BEFORE INSERT trigger (security review I-1, DL-1694) accepts a version only if it is exactly
--    one more than the document's current version and supersedes_id names that current version, so
--    no gap, no forged predecessor and no jump to the version limit.
-- Forward-only and additive: nothing is dropped, renamed or updated. One function is created, with
-- search_path pinned.

ALTER TABLE app.document_rendition
  ADD COLUMN remittance_printed text,
  ADD COLUMN remittance_bank_account_id uuid,
  ADD COLUMN document_snapshot jsonb;
ALTER TABLE app.document_rendition
  ADD CONSTRAINT document_rendition_remittance_printed_check CHECK (
    (remittance_printed IS NULL AND remittance_bank_account_id IS NULL)
    OR (remittance_printed = 'none' AND remittance_bank_account_id IS NULL)
    OR (remittance_printed = 'account' AND remittance_bank_account_id IS NOT NULL)
  ),
  ADD CONSTRAINT document_rendition_snapshot_check CHECK (
    (remittance_printed IS NULL) = (document_snapshot IS NULL)
    AND (document_snapshot IS NULL
         OR (jsonb_typeof(document_snapshot) = 'object' AND NOT document_snapshot ? 'bankTransfer'))
  ),
  ADD CONSTRAINT document_rendition_remittance_account_fk
    FOREIGN KEY (tenant_id, company_id, remittance_bank_account_id)
    REFERENCES app.bank_account (tenant_id, company_id, id);
COMMENT ON COLUMN app.document_rendition.remittance_printed IS
  'What remittance account the PDF prints: account, none, or NULL = unknown (stored before 0118; T-0470).';
COMMENT ON COLUMN app.document_rendition.document_snapshot IS
  'What the PDF prints except bank details (T-0470); a reissue renders from it. NULL only before 0118.';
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
  document_snapshot          jsonb       NOT NULL
                             CHECK (jsonb_typeof(document_snapshot) = 'object'
                                    AND NOT document_snapshot ? 'bankTransfer'),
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
-- I-1: a reissue is exactly the next version and names the version it replaces.
CREATE FUNCTION app.document_rendition_reissue_chain() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  prev_id uuid;
  prev_version integer;
BEGIN
  SELECT v.id, v.version INTO prev_id, prev_version
    FROM (SELECT r.id, 1 AS version FROM app.document_rendition r
           WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id
             AND r.document_type = NEW.document_type AND r.document_id = NEW.document_id
          UNION ALL
          SELECT x.id, x.version FROM app.document_rendition_reissue x
           WHERE x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id
             AND x.document_type = NEW.document_type AND x.document_id = NEW.document_id) v
   ORDER BY v.version DESC
   LIMIT 1;
  IF prev_id IS NULL THEN
    RETURN NEW; -- no stored original: the foreign key refuses the row
  END IF;
  IF NEW.version IS DISTINCT FROM prev_version + 1 OR NEW.supersedes_id IS DISTINCT FROM prev_id THEN
    RAISE EXCEPTION 'a reissue must be version % superseding %', prev_version + 1, prev_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION app.document_rendition_reissue_chain() IS
  'T-0470 (security review I-1): a reissue is the next version and supersedes the current one.';
CREATE TRIGGER document_rendition_reissue_chain
  BEFORE INSERT ON app.document_rendition_reissue
  FOR EACH ROW EXECUTE FUNCTION app.document_rendition_reissue_chain();
CREATE TRIGGER document_rendition_reissue_immutable
  BEFORE UPDATE OR DELETE ON app.document_rendition_reissue
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.document_rendition_reissue ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.document_rendition_reissue FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.document_rendition_reissue
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.document_rendition_reissue TO lf_app;
