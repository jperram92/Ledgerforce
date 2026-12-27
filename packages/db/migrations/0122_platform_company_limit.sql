-- 0122 — One active company per tenant, held by the database; the record of how a company was
-- created (T-0516, ADR-0150 decisions 4 and 5, DL-1820, DL-1821, RQ-0270). Owner: packages/modules/setup.
-- Written as 0122 on its branch; the coordinator gives it the next free number at merge.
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
--    lf_app, RLS shows only the tenant's own rows, which is the set it must count.
-- 3. app.company_creation: the replay record of POST /companies (Idempotency-Key, a SHA-256 of the
--    answers, who). One row per company and per key; lf_app SELECT and INSERT only (never changed).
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
