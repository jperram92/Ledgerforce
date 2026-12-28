-- 0125 — Connecting Salesforce from the product (T-0518, ADR-0151 Accepted, DL-1828 to DL-1830,
-- RQ-0271). Owner: packages/connectors/salesforce. Additive only; renumbered from 0123 at the merge of
-- T-0464 (0123 taken). 0124 here, because the loader refuses gaps (migrate.ts); the coordinator
-- planned 0125 (T-0516 takes 0124) and settles the number at the merge.
--
-- * app.salesforce_key_pair: a key pair LedgerForce made for a company (decision 1, 2). The
--   private key is sealed (envelope encryption, ADR-0018, AAD-bound to tenant, company, this row
--   and the field) and never returned; the certificate is public. Status pending → used (it became
--   a connection) or discarded (a newer prepare, or replaced). At most one pending row per company.
--   A pending key is never a connection: wizard step 5 and the worker read only
--   app.salesforce_connection. lf_app: SELECT, INSERT, UPDATE of status, used_at, connection_id
--   only; a status never goes back to pending (trigger).
--   A used key pair names a real connection of its company (foreign key; L6, DL-1855).
-- * app.salesforce_connection, new columns:
--   - org_id: the org the token response names (decision 5); set once, never changed (trigger);
--   - is_sandbox: from the chosen login host;
--   - key_pair_id: the key pair it was made from;
--   - last_checked_at, last_check_result: the last check (decision 3);
--   - disabled_at, disabled_by: the disconnect (decision 8);
--   - refresh_claim_id, refresh_claimed_at: the token helper's claim (decision 8);
--   - expiry_notified_at: the certificate-expiring Sync issue was raised (decision 6).
--   A superseded or disabled connection never becomes active again (trigger; security review 1
--   L6, DL-1855).
-- * app.salesforce_billing_settings.invoice_from: deals won before it are not invoiced (decision
--   8a; the rule is T-0519's, ADR-0152 decision 5).
-- Every new function pins search_path.

CREATE TABLE app.salesforce_key_pair (
  id                        uuid        PRIMARY KEY,
  tenant_id                 uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                        REFERENCES app.tenant (id),
  company_id                uuid        NOT NULL,
  private_key_ct            bytea       NOT NULL CHECK (octet_length(private_key_ct) BETWEEN 1 AND 16384),
  private_key_iv            bytea       NOT NULL CHECK (octet_length(private_key_iv) = 12),
  private_key_tag           bytea       NOT NULL CHECK (octet_length(private_key_tag) = 16),
  private_key_dek_wrapped   bytea       NOT NULL CHECK (octet_length(private_key_dek_wrapped) = 60),
  private_key_kek_id        text        NOT NULL CHECK (private_key_kek_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  private_key_enc_version   smallint    NOT NULL CHECK (private_key_enc_version = 1),
  certificate_pem           text        NOT NULL
                                        CHECK (certificate_pem ~ '^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n$'
                                               AND length(certificate_pem) <= 8192),
  cert_sha256               text        NOT NULL CHECK (cert_sha256 ~ '^[0-9a-f]{64}$'),
  cert_not_before           timestamptz NOT NULL,
  cert_not_after            timestamptz NOT NULL CHECK (cert_not_after > cert_not_before),
  status                    text        NOT NULL DEFAULT 'pending'
                                        CHECK (status IN ('pending', 'used', 'discarded')),
  connection_id             uuid,
  idempotency_key           text        CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  created_by                uuid,
  created_at                timestamptz NOT NULL DEFAULT clock_timestamp(),
  used_at                   timestamptz,
  CONSTRAINT salesforce_key_pair_used_shape CHECK (
    (status = 'used') = (connection_id IS NOT NULL AND used_at IS NOT NULL)),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.salesforce_key_pair IS
  'Key pairs LedgerForce made for the Salesforce connection (T-0518, ADR-0151): private key sealed, never returned; certificate public. pending | used | discarded.';
CREATE UNIQUE INDEX salesforce_key_pair_one_pending_uq
  ON app.salesforce_key_pair (tenant_id, company_id) WHERE status = 'pending';
-- The prepare route's Idempotency-Key: a replay answers the same key pair.
CREATE UNIQUE INDEX salesforce_key_pair_idempotency_uq
  ON app.salesforce_key_pair (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE FUNCTION app.salesforce_key_pair_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = 'salesforce_key_pair: a used or discarded key pair never changes (T-0518)';
  END IF;
  IF NEW.status = 'pending' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = 'salesforce_key_pair: a pending key pair changes only to used or discarded (T-0518)';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER salesforce_key_pair_guard BEFORE UPDATE ON app.salesforce_key_pair
  FOR EACH ROW EXECUTE FUNCTION app.salesforce_key_pair_guard();
CREATE TRIGGER salesforce_key_pair_never_deleted BEFORE DELETE ON app.salesforce_key_pair
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.salesforce_key_pair ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.salesforce_key_pair FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.salesforce_key_pair
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.salesforce_key_pair TO lf_app;
GRANT UPDATE (status, connection_id, used_at) ON app.salesforce_key_pair TO lf_app;

ALTER TABLE app.salesforce_connection
  ADD COLUMN org_id             text        CHECK (org_id ~ '^00D[0-9A-Za-z]{12}([0-9A-Za-z]{3})?$'),
  ADD COLUMN is_sandbox         boolean,
  ADD COLUMN key_pair_id        uuid,
  ADD COLUMN last_checked_at    timestamptz,
  ADD COLUMN last_check_result  text        CHECK (last_check_result ~ '^[a-z][a-z0-9_]{0,63}$'),
  ADD COLUMN disabled_at        timestamptz,
  ADD COLUMN disabled_by        uuid,
  ADD COLUMN refresh_claim_id   uuid,
  ADD COLUMN refresh_claimed_at timestamptz,
  ADD COLUMN expiry_notified_at timestamptz,
  ADD CONSTRAINT salesforce_connection_claim_complete CHECK (
    (refresh_claim_id IS NULL) = (refresh_claimed_at IS NULL)),
  ADD CONSTRAINT salesforce_connection_key_pair_fk
    FOREIGN KEY (tenant_id, key_pair_id) REFERENCES app.salesforce_key_pair (tenant_id, id),
  ADD CONSTRAINT salesforce_connection_disabled_by_fk
    FOREIGN KEY (tenant_id, disabled_by) REFERENCES app.app_user (tenant_id, id);
COMMENT ON COLUMN app.salesforce_connection.org_id IS
  'T-0518 (ADR-0151 decision 5): the Salesforce org id from the token response; set once, never changed.';
COMMENT ON COLUMN app.salesforce_connection.expiry_notified_at IS
  'T-0518 (ADR-0151 decision 6): when the certificate-expiring Sync issue was raised for this connection (once per connection).';
COMMENT ON COLUMN app.salesforce_connection.refresh_claim_id IS
  'T-0518 (ADR-0151 decision 8): the token helper''s claim; a token is stored only while the row is active and still holds the claim.';

CREATE FUNCTION app.salesforce_connection_org_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Security review 1 L6 (DL-1855): a superseded or disabled connection is closed for good.
  IF OLD.status <> 'active' AND NEW.status = 'active' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = 'salesforce_connection: a superseded or disabled connection never becomes active again (T-0518)';
  END IF;
  IF OLD.org_id IS NOT NULL AND NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation',
      MESSAGE = 'salesforce_connection: org_id is set once and never changes (T-0518)';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER salesforce_connection_org_guard BEFORE UPDATE ON app.salesforce_connection
  FOR EACH ROW EXECUTE FUNCTION app.salesforce_connection_org_guard();

GRANT UPDATE (org_id, last_checked_at, last_check_result, disabled_at, disabled_by,
              refresh_claim_id, refresh_claimed_at, expiry_notified_at)
  ON app.salesforce_connection TO lf_app;

ALTER TABLE app.salesforce_billing_settings ADD COLUMN invoice_from date;
COMMENT ON COLUMN app.salesforce_billing_settings.invoice_from IS
  'T-0518 / T-0519 (ADR-0151 decision 8a, ADR-0152 decision 5): deals won before this day are not invoiced. Required by PUT /setup/salesforce/billing.';
GRANT UPDATE (invoice_from) ON app.salesforce_billing_settings TO lf_app;

-- Security review 1 L6 (DL-1855): a used key pair names a real connection of the same company.
ALTER TABLE app.salesforce_connection
  ADD CONSTRAINT salesforce_connection_tenant_company_id_uq UNIQUE (tenant_id, company_id, id);
ALTER TABLE app.salesforce_key_pair
  ADD CONSTRAINT salesforce_key_pair_connection_fk
    FOREIGN KEY (tenant_id, company_id, connection_id)
    REFERENCES app.salesforce_connection (tenant_id, company_id, id);
