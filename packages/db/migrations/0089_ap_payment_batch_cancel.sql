-- 0089 — Cancel an unreleased payment batch; bank files recorded (T-0241, ADR-0116, RQ-0198,
-- DL-1050..DL-1054). Owner: packages/modules/ap.
-- Numbering: reserved 0092 for round 14; numbered 0089 locally (next free after the base's 0088;
-- the lead renumbers at merge).
--
-- * app.payment_batch_bank_file: one row per bank file (ABA) produced for a batch (format, file
--   name, payment count, total, who, when). Written by exportPaymentBatchAba. BEFORE INSERT reads
--   the batch FOR SHARE and requires it `released`. Append-only.
-- * app.payment_batch_cancellation: the reason, the status before (draft | partially_released),
--   the number of releases discarded, who and when; one per batch. BEFORE INSERT reads the batch
--   FOR UPDATE and refuses unless it is draft or partially released with no bank file, no
--   confirmation, no posted ap_payment entry and no paid refund line. Append-only.
-- * app.payment_batch_guard v3 (CREATE OR REPLACE, same transitions as 0047/0054, the confirmed
--   refusal first): moving to `cancelled` also needs the cancellation row, and is refused while a
--   bank file, a posted ap_payment entry for the batch or a paid refund line exists (review r13 I4).
-- * app.permission_known + ap.payment_batch.cancel; app.token_scope_allowed refuses it (it is a
--   step-up permission, catalogue.ts STEP_UP_PERMISSIONS / TOKEN_FORBIDDEN_SCOPES, ADR-0027).
-- * Tenant-owned: RLS ENABLE + FORCE, tenant_isolation, lf_app SELECT, INSERT only; another
--   tenant's row is left to RLS (as 0077/0080).
-- Additive only; nothing is dropped or renamed.

CREATE TABLE app.payment_batch_bank_file (
  id                uuid          PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id         uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                  REFERENCES app.tenant (id),
  company_id        uuid          NOT NULL,
  batch_id          uuid          NOT NULL,
  format            text          NOT NULL CHECK (format IN ('aba')),
  file_name         text          NOT NULL CHECK (length(file_name) BETWEEN 1 AND 120),
  payment_count     integer       NOT NULL CHECK (payment_count > 0),
  total             numeric(19,4) NOT NULL CHECK (total > 0),
  exported_by       uuid,
  exported_at       timestamptz   NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, company_id, batch_id) REFERENCES app.payment_batch (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, exported_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.payment_batch_bank_file IS
  'ADR-0116: a bank file (ABA) produced for a released payment batch; once one exists the batch is never cancelled. Append-only.';
CREATE INDEX payment_batch_bank_file_batch_idx ON app.payment_batch_bank_file (tenant_id, batch_id);

CREATE FUNCTION app.payment_batch_bank_file_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  st  text;
  bno text;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides
  END IF;
  SELECT status, batch_no INTO st, bno FROM app.payment_batch
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.batch_id
     FOR SHARE;
  IF st IS DISTINCT FROM 'released' THEN
    RAISE EXCEPTION 'payment batch % is %; only a released payment batch has a bank file', bno, coalesce(st, 'missing')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_batch_bank_file_guard BEFORE INSERT ON app.payment_batch_bank_file
  FOR EACH ROW EXECUTE FUNCTION app.payment_batch_bank_file_guard();
CREATE TRIGGER payment_batch_bank_file_immutable BEFORE UPDATE OR DELETE ON app.payment_batch_bank_file
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

CREATE TABLE app.payment_batch_cancellation (
  id                uuid          PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id         uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                  REFERENCES app.tenant (id),
  company_id        uuid          NOT NULL,
  batch_id          uuid          NOT NULL,
  reason            text          NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  status_before     text          NOT NULL CHECK (status_before IN ('draft', 'partially_released')),
  release_count     integer       NOT NULL CHECK (release_count >= 0),
  cancelled_by      uuid,
  cancelled_at      timestamptz   NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, batch_id),
  FOREIGN KEY (tenant_id, company_id, batch_id) REFERENCES app.payment_batch (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, cancelled_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.payment_batch_cancellation IS
  'ADR-0116: why and by whom an unreleased payment batch was cancelled (one per batch). Append-only.';

-- Money recorded as gone from the batch: a bank file, a confirmation, a posted ap_payment entry
-- or a paid refund line. Returns the first reason found, or null.
CREATE FUNCTION app.payment_batch_money_out(p_tenant uuid, p_company uuid, p_batch uuid) RETURNS text
  LANGUAGE sql STABLE
AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM app.payment_batch_bank_file f
                  WHERE f.tenant_id = p_tenant AND f.batch_id = p_batch)
      THEN 'has a bank file'
    WHEN EXISTS (SELECT 1 FROM app.payment_batch_confirmation c
                  WHERE c.tenant_id = p_tenant AND c.batch_id = p_batch)
      THEN 'is confirmed by the bank'
    WHEN EXISTS (SELECT 1 FROM app.journal_entry e
                  WHERE e.tenant_id = p_tenant AND e.company_id = p_company
                    AND e.status = 'posted' AND e.source_type = 'ap_payment'
                    AND e.source_id = p_batch::text)
      THEN 'has a posted payment'
    WHEN EXISTS (SELECT 1 FROM app.payment_batch_refund i
                   JOIN app.customer_refund r ON r.tenant_id = i.tenant_id AND r.id = i.refund_id
                  WHERE i.tenant_id = p_tenant AND i.batch_id = p_batch
                    AND i.excluded_reason IS NULL AND r.status = 'paid')
      THEN 'has a paid refund'
  END
$$;
COMMENT ON FUNCTION app.payment_batch_money_out(uuid, uuid, uuid) IS
  'ADR-0116: why a payment batch can no longer be cancelled (money recorded as leaving), or null.';
GRANT EXECUTE ON FUNCTION app.payment_batch_money_out(uuid, uuid, uuid) TO lf_app;

CREATE FUNCTION app.payment_batch_cancellation_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  st  text;
  bno text;
  why text;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides
  END IF;
  SELECT status, batch_no INTO st, bno FROM app.payment_batch
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.batch_id
     FOR UPDATE;
  IF st IS DISTINCT FROM 'draft' AND st IS DISTINCT FROM 'partially_released' THEN
    RAISE EXCEPTION 'payment batch % is %; only a draft or partially released batch can be cancelled', bno, coalesce(st, 'missing')
      USING ERRCODE = 'check_violation';
  END IF;
  why := app.payment_batch_money_out(NEW.tenant_id, NEW.company_id, NEW.batch_id);
  IF why IS NOT NULL THEN
    RAISE EXCEPTION 'payment batch % % and cannot be cancelled', bno, why
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status_before IS DISTINCT FROM st THEN
    RAISE EXCEPTION 'payment batch % is %, not %', bno, st, NEW.status_before
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_batch_cancellation_guard BEFORE INSERT ON app.payment_batch_cancellation
  FOR EACH ROW EXECUTE FUNCTION app.payment_batch_cancellation_guard();
CREATE TRIGGER payment_batch_cancellation_immutable BEFORE UPDATE OR DELETE ON app.payment_batch_cancellation
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

-- Same transitions as 0047/0054; → cancelled needs its cancellation row and no money out.
CREATE OR REPLACE FUNCTION app.payment_batch_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  why text;
BEGIN
  IF (to_jsonb(NEW) - ARRAY['status', 'updated_at']) <> (to_jsonb(OLD) - ARRAY['status', 'updated_at']) THEN
    RAISE EXCEPTION 'payment batch % cannot be changed, only moved on', OLD.batch_no USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'cancelled' AND NEW.status <> OLD.status AND EXISTS (
       SELECT 1 FROM app.payment_batch_confirmation c
        WHERE c.tenant_id = OLD.tenant_id AND c.batch_id = OLD.id) THEN
    RAISE EXCEPTION 'payment batch % is confirmed by the bank and cannot be cancelled', OLD.batch_no
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'cancelled' AND NEW.status <> OLD.status
     AND OLD.status IN ('draft', 'partially_released') THEN
    why := app.payment_batch_money_out(OLD.tenant_id, OLD.company_id, OLD.id);
    IF why IS NOT NULL THEN
      RAISE EXCEPTION 'payment batch % % and cannot be cancelled', OLD.batch_no, why
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM app.payment_batch_cancellation x
          WHERE x.tenant_id = OLD.tenant_id AND x.batch_id = OLD.id) THEN
      RAISE EXCEPTION 'payment batch % needs a recorded cancellation (reason) before it is cancelled', OLD.batch_no
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.status = OLD.status
     OR (OLD.status = 'draft' AND NEW.status IN ('partially_released', 'released', 'cancelled'))
     OR (OLD.status = 'partially_released' AND NEW.status IN ('released', 'cancelled')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'payment batch % cannot move from % to %', OLD.batch_no, OLD.status, NEW.status
    USING ERRCODE = 'check_violation';
END;
$$;

ALTER TABLE app.payment_batch_bank_file ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.payment_batch_bank_file FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.payment_batch_bank_file
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.payment_batch_bank_file TO lf_app;

ALTER TABLE app.payment_batch_cancellation ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.payment_batch_cancellation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.payment_batch_cancellation
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.payment_batch_cancellation TO lf_app;

-- Permission mirror (catalogue.ts ALL_PERMISSIONS): + ap.payment_batch.cancel.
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
               -- this migration (T-0241, ADR-0116)
               'ap.payment_batch.cancel')
$$;

-- Token deny-list mirror (TOKEN_FORBIDDEN_SCOPES = STEP_UP_PERMISSIONS + admin): + ap.payment_batch.cancel.
CREATE OR REPLACE FUNCTION app.token_scope_allowed(p text) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT app.permission_known(p)
     AND p NOT IN ('ap.payment_batch.release', 'payroll.net_pay_batch.release',
                   'parties.bank_account.change_request', 'parties.bank_account.verify',
                   'period.reopen', 'period.lock.override',
                   'ap.payment_batch.cancel',
                   'users.manage', 'users.roles.assign', 'users.roles.assign_owner',
                   'settings.sod.manage', 'subscription.manage')
$$;
