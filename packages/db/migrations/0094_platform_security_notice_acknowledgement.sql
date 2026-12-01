-- 0094 — Acknowledging no-recipient security notices (T-0289, ADR-0129, RQ-0211, DL-1195..DL-1198).
-- Owner: packages/modules/email (acknowledgement, counts), apps/api (routes).
-- Numbering: round 17 reserved 0094 for T-0289 (next free after the base's 0093).
--
-- * app.security_notice_acknowledgement: an Owner or Finance Admin records how a security notice
--   that had nobody to receive it (`no_recipient`, 0025/0072) was confirmed another way. It names
--   exactly one notice (as 0073/0080), with composite tenant foreign keys; UNIQUE per notice: one
--   acknowledgement, never withdrawn. The note (10..1000 characters after trimming) says how.
-- * Guard (BEFORE INSERT): acknowledged_at is the database clock (not settable by lf_app, as
--   0021's sod_exception_ack); the notice is `no_recipient`; the acknowledger is an active user with
--   an unrevoked Owner or Finance Admin role; the acknowledger did not request the change the
--   notice reports, unless the tenant's latest app.sod_settings has small_team_mode (as 0071's
--   SOD_REMITTANCE_SELF_APPROVAL). Refusals are 23514 with a named constraint. Another tenant's
--   row is left to RLS (WITH CHECK refuses it with 42501), as 0077/0080.
-- * Tenant-owned: RLS ENABLE + FORCE, tenant_isolation; lf_app SELECT, INSERT only; append-only
--   (app.sod_never_changed on UPDATE or DELETE).
-- * Partial indexes on the notice tables for `status = 'no_recipient'`, so the /auth/me count
--   stays an index lookup (additive).
-- * app.permission_known + security_notices.acknowledge (catalogue.ts mirror);
--   app.token_scope_allowed refuses it (TOKEN_FORBIDDEN_SCOPES, ADR-0027 / ADR-0129).
-- Additive only; nothing is dropped or renamed.

CREATE INDEX remittance_account_notice_no_recipient_idx
  ON app.remittance_account_notice (tenant_id) WHERE status = 'no_recipient';
CREATE INDEX bank_detail_change_notice_no_recipient_idx
  ON app.bank_detail_change_notice (tenant_id) WHERE status = 'no_recipient';

CREATE TABLE app.security_notice_acknowledgement (
  id                    uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id             uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                    REFERENCES app.tenant (id),
  notice_kind           text        NOT NULL
                                    CHECK (notice_kind IN ('remittance_account_changed', 'bank_details_changed')),
  remittance_notice_id  uuid,
  bank_detail_notice_id uuid,
  note                  text        NOT NULL CHECK (length(btrim(note)) BETWEEN 10 AND 1000),
  acknowledged_by       uuid        NOT NULL,
  acknowledged_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (num_nonnulls(remittance_notice_id, bank_detail_notice_id) = 1),
  CHECK ((notice_kind = 'remittance_account_changed') = (remittance_notice_id IS NOT NULL)),
  CHECK ((notice_kind = 'bank_details_changed') = (bank_detail_notice_id IS NOT NULL)),
  UNIQUE (tenant_id, remittance_notice_id),
  UNIQUE (tenant_id, bank_detail_notice_id),
  FOREIGN KEY (tenant_id, remittance_notice_id) REFERENCES app.remittance_account_notice (tenant_id, id),
  FOREIGN KEY (tenant_id, bank_detail_notice_id) REFERENCES app.bank_detail_change_notice (tenant_id, id),
  FOREIGN KEY (tenant_id, acknowledged_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.security_notice_acknowledgement IS
  'ADR-0129: an Owner or Finance Admin recorded how a no-recipient security notice was confirmed another way. One per notice. Append-only.';

CREATE FUNCTION app.security_notice_acknowledgement_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  notice_status text;
  requester     uuid;
  small_team    boolean;
BEGIN
  IF NOT app.sod_is_superuser() THEN
    NEW.acknowledged_at := clock_timestamp();
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides, as 0077/0080
  END IF;
  IF NEW.notice_kind = 'remittance_account_changed' THEN
    SELECT n.status, c.requested_by INTO notice_status, requester
      FROM app.remittance_account_notice n
      JOIN app.remittance_account_change c ON c.tenant_id = n.tenant_id AND c.id = n.change_id
     WHERE n.tenant_id = NEW.tenant_id AND n.id = NEW.remittance_notice_id
       FOR SHARE OF n;
  ELSE
    SELECT n.status, c.requested_by INTO notice_status, requester
      FROM app.bank_detail_change_notice n
      JOIN app.bank_detail_change c ON c.tenant_id = n.tenant_id AND c.id = n.change_id
     WHERE n.tenant_id = NEW.tenant_id AND n.id = NEW.bank_detail_notice_id
       FOR SHARE OF n;
  END IF;
  IF notice_status IS DISTINCT FROM 'no_recipient' THEN
    RAISE EXCEPTION 'only a security notice that had nobody to receive it can be acknowledged'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'security_notice_ack_no_recipient';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM app.user_role r
         JOIN app.app_user u ON u.tenant_id = r.tenant_id AND u.id = r.user_id
        WHERE r.tenant_id = NEW.tenant_id AND r.user_id = NEW.acknowledged_by
          AND r.revoked_at IS NULL AND u.status = 'active'
          AND r.role IN ('owner', 'finance_admin')) THEN
    RAISE EXCEPTION 'user % is not an active Owner or Finance Admin', NEW.acknowledged_by
      USING ERRCODE = 'check_violation', CONSTRAINT = 'security_notice_ack_role';
  END IF;
  IF NEW.acknowledged_by = requester THEN
    SELECT s.small_team_mode INTO small_team
      FROM app.sod_settings s
     WHERE s.tenant_id = NEW.tenant_id
     ORDER BY s.set_at DESC, s.id DESC
     LIMIT 1;
    IF NOT coalesce(small_team, false) THEN
      RAISE EXCEPTION 'the requester of a change cannot acknowledge its security notice'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'security_notice_ack_requester';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER security_notice_acknowledgement_guard BEFORE INSERT ON app.security_notice_acknowledgement
  FOR EACH ROW EXECUTE FUNCTION app.security_notice_acknowledgement_guard();
CREATE TRIGGER security_notice_acknowledgement_immutable BEFORE UPDATE OR DELETE ON app.security_notice_acknowledgement
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.security_notice_acknowledgement ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.security_notice_acknowledgement FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.security_notice_acknowledgement
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.security_notice_acknowledgement TO lf_app;

-- Permission mirror (catalogue.ts ALL_PERMISSIONS): + security_notices.acknowledge.
CREATE OR REPLACE FUNCTION app.permission_known(p text) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT p IN ('company.read', 'users.read', 'users.manage', 'users.roles.assign',
               'users.roles.assign_owner', 'subscription.manage', 'audit_log.read', 'settings.read',
               'settings.sod.manage', 'settings.chart.manage', 'settings.tax.manage',
               'settings.posting_rules.author', 'settings.posting_rules.activate', 'period.close',
               'period.lock', 'period.lock.override', 'period.reopen', 'gl.account.read',
               'gl.journal.read', 'gl.journal.post', 'gl.journal.approve', 'reports.run', 'parties.read',
               'parties.manage', 'parties.bank_account.read', 'parties.bank_account.change_request',
               'parties.bank_account.verify', 'bank.read', 'bank.statement.import', 'bank.reconcile',
               'tax.read', 'tax.bas.prepare', 'ar.read', 'ar.invoice.create', 'ar.invoice.send',
               'ar.credit_note.create', 'ar.credit_note.approve', 'ar.receipt.record', 'ar.dunning.run',
               'ar.batch.run', 'ar.batch.approve', 'ap.read', 'ap.bill.enter', 'ap.bill.approve',
               'ap.payment_batch.create', 'ap.payment_batch.approve', 'ap.payment_batch.release',
               'payroll.read', 'payroll.employee_bank.read', 'payroll.pay_run.import',
               'payroll.net_pay_batch.create', 'payroll.net_pay_batch.release',
               'sync.issues.read', 'sync.issues.manage',
               -- 0068 (T-0169, DL-0477, ADR-0072)
               'settings.setup.manage', 'ar.invoice.approve', 'ar.refund.create', 'ar.refund.approve',
               -- 0080 (T-0209, ADR-0097)
               'security_notices.read', 'security_notices.retry',
               -- 0089 (T-0241, ADR-0116)
               'ap.payment_batch.cancel',
               -- this migration (T-0289, ADR-0129)
               'security_notices.acknowledge')
$$;

-- Token deny-list mirror (TOKEN_FORBIDDEN_SCOPES): + security_notices.acknowledge.
CREATE OR REPLACE FUNCTION app.token_scope_allowed(p text) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT app.permission_known(p)
     AND p NOT IN ('ap.payment_batch.release', 'payroll.net_pay_batch.release',
                   'parties.bank_account.change_request', 'parties.bank_account.verify',
                   'period.reopen', 'period.lock.override',
                   'ap.payment_batch.cancel',
                   'users.manage', 'users.roles.assign', 'users.roles.assign_owner',
                   'settings.sod.manage', 'subscription.manage',
                   'security_notices.acknowledge')
$$;
