-- 0123 — One active company per tenant, held by the database; the record of how a company was
-- created (T-0516, ADR-0150 decisions 4 and 5, DL-1820, DL-1821, RQ-0270). Owner: packages/modules/setup.
-- Written as 0122 on its branch, renumbered 0123 after T-0499 took 0122 (coordinator, 2026-12-28); the coordinator gives it the next free number at merge.
--
-- 1. app.tenant_company_limit (tenant_id PK, max_companies): how many active companies a tenant
--    may hold. lf_app may only SELECT it (RLS ENABLE + FORCE, tenant_isolation), so the
--    application cannot raise its own limit; the migrator or an operator inserts a row (Phase 2,
--    test fixtures). A tenant without a row may hold ONE. Not a column on app.tenant: lf_app holds
--    table-level UPDATE on app.tenant (0002) and could change it.
-- 2. app.company_limit_check(): AFTER INSERT OR UPDATE OF status, tenant_id ON app.company, for each
--    row that is active. It takes the transaction advisory lock app.company_limit_lock_key(tenant)
--    (the same key the create route takes first), then counts the tenant's active companies with a
--    new statement, so a concurrent insert that committed while it waited is counted. Over the
--    limit: SQLSTATE 23514 with message COMPANY_LIMIT. The trigger runs as the invoker: under
--    lf_app, RLS shows only the tenant's own rows, which is the set it must count. A row that was
--    already active in the same tenant returns early (it adds none). Outside READ COMMITTED it
--    refuses with 55000 COMPANY_LIMIT_ISOLATION, because the count's snapshot would be stale
--    (fails closed; security review L-1, I-3). Tenants already holding several active companies
--    get a limit row with that number (backfill at the end).
-- 3. app.company_creation: the replay record of POST /companies (Idempotency-Key, a SHA-256 of the
--    answers, who). One row per company and per key; lf_app SELECT and INSERT only (never changed).
-- 4. Permission mirrors (catalogue.ts): settings.company.create is known (app.permission_known) and,
--    as a step-up permission, never a token scope (app.token_scope_allowed).
-- Forward-only and additive: nothing is dropped, renamed or relaxed.

CREATE TABLE app.tenant_company_limit (
  tenant_id      uuid        PRIMARY KEY
                             DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                             REFERENCES app.tenant (id),
  max_companies  smallint    NOT NULL CHECK (max_companies BETWEEN 1 AND 1000),
  set_at         timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE app.tenant_company_limit IS
  'How many active companies a tenant may hold (ADR-0150). No row = 1. lf_app reads only; set by an operator.';
ALTER TABLE app.tenant_company_limit ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenant_company_limit FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.tenant_company_limit
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT ON app.tenant_company_limit TO lf_app;

CREATE FUNCTION app.company_limit_lock_key(p_tenant uuid) RETURNS bigint
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
AS $$ SELECT pg_catalog.hashtextextended('lf.company_limit:' || p_tenant::text, 0) $$;
GRANT EXECUTE ON FUNCTION app.company_limit_lock_key(uuid) TO lf_app;

CREATE FUNCTION app.company_limit_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  lim smallint;
  n integer;
BEGIN
  IF NEW.status <> 'active' THEN
    RETURN NULL;
  END IF;
  -- A row that was already active in the same tenant adds no active company (security review
  -- I-3: an UPDATE naming status, even unchanged, must not trip a tenant already at its number).
  IF TG_OP = 'UPDATE' AND OLD.status = 'active' AND OLD.tenant_id = NEW.tenant_id THEN
    RETURN NULL;
  END IF;
  -- The count below sees companies committed by others only under READ COMMITTED (a new snapshot
  -- per statement). Under REPEATABLE READ or SERIALIZABLE the snapshot is older than the lock, so
  -- the check would pass a second company: refuse instead (fail closed, security review L-1).
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'COMPANY_LIMIT_ISOLATION: a company can be added or reactivated only in a READ COMMITTED transaction'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(app.company_limit_lock_key(NEW.tenant_id));
  SELECT l.max_companies INTO lim FROM app.tenant_company_limit l WHERE l.tenant_id = NEW.tenant_id;
  SELECT count(*) INTO n FROM app.company c WHERE c.tenant_id = NEW.tenant_id AND c.status = 'active';
  IF n > coalesce(lim, 1) THEN
    RAISE EXCEPTION 'COMPANY_LIMIT: this tenant may hold % active compan%', coalesce(lim, 1),
      CASE WHEN coalesce(lim, 1) = 1 THEN 'y' ELSE 'ies' END
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER company_limit
  AFTER INSERT OR UPDATE OF status, tenant_id ON app.company
  FOR EACH ROW EXECUTE FUNCTION app.company_limit_check();

-- Security review I-3: a tenant that already holds several active companies keeps them; it gets a
-- limit row with its present number so the trigger accepts what it has. The migrator sees the
-- tenants that are active (policy daily_job_fanout, 0064) or have a slug (slug_lookup, 0014), and
-- a tenant's companies only with that tenant set locally (FORCE RLS). A tenant visible to neither
-- (suspended or closed and without a slug) gets no row: its unchanged active rows still pass the
-- trigger, and a company it reactivates later is counted against one.
DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT id FROM app.tenant ORDER BY id LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
    INSERT INTO app.tenant_company_limit (tenant_id, max_companies)
      SELECT t, count(*)::smallint FROM app.company c
       WHERE c.tenant_id = t AND c.status = 'active'
      HAVING count(*) > 1;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', '', true);
END
$$;

CREATE TABLE app.company_creation (
  id               uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id        uuid        NOT NULL
                               DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                               REFERENCES app.tenant (id),
  company_id       uuid        NOT NULL,
  idempotency_key  text        NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  request_hash     text        NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  created_by       uuid        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.company_creation IS
  'Replay record of POST /companies (ADR-0150): key, SHA-256 of the answers, who. Never changed.';
ALTER TABLE app.company_creation ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.company_creation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.company_creation
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.company_creation TO lf_app;

-- Permission mirror (catalogue.ts ALL_PERMISSIONS): + settings.company.create (T-0516, ADR-0150).
CREATE OR REPLACE FUNCTION app.permission_known(p text) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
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
               -- 0094 (T-0289, ADR-0129)
               'security_notices.acknowledge',
               -- 0119 (T-0487, DL-1711, DL-1712)
               'ar.invoice.pdf_history.read', 'ar.invoice.pdf_review',
               -- this migration (T-0516, ADR-0150)
               'settings.company.create')
$$;

-- Token deny-list mirror (TOKEN_FORBIDDEN_SCOPES): + settings.company.create (a step-up permission).
CREATE OR REPLACE FUNCTION app.token_scope_allowed(p text) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT app.permission_known(p)
     AND p NOT IN ('ap.payment_batch.release', 'payroll.net_pay_batch.release',
                   'parties.bank_account.change_request', 'parties.bank_account.verify',
                   'period.reopen', 'period.lock.override',
                   'ap.payment_batch.cancel',
                   'users.manage', 'users.roles.assign', 'users.roles.assign_owner',
                   'settings.sod.manage', 'subscription.manage',
                   'security_notices.acknowledge',
                   'ar.invoice.pdf_review', 'ar.invoice.pdf_history.read',
                   'settings.company.create')
$$;
