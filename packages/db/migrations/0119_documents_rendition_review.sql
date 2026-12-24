-- 0119 — T-0487 (RQ-0258, DL-1711..DL-1713, DL-1736..DL-1738, ADR-0136 amendment 7,
-- ADR-0143 amendment 4).
-- Owner: packages/modules/documents.
-- Numbering: the round reserved 0120 for T-0487; the runner refuses a gap and no 0119 exists yet,
-- so this file is 0119 (the decision log's DL-1713 says 0120; corrected by DL-1738). The
-- coordinator renumbers migrations at merge. Unmerged, so the security review's fixes are made here.
--
-- A PDF stored before 0118 whose printed account the records cannot prove ("unknown", no snapshot)
-- is never reissued automatically (DL-1694). A person compares it with today's seller, buyer and
-- lines and records a decision; only a `reissue` decision lets a new version supersede it.
--
-- 1. app.document_rendition_review: one append-only row per decision — the reviewed version
--    (rendition_id: the document's version 1, which must be current and legacy), outcome `reissue`
--    or `mismatch`, the three confirmations (all true for `reissue`), the reason (10–500
--    characters), the SHA-256 of today's bank-detail-free snapshot the person saw, the reviewer,
--    the time, the Sync issues it closed and the request's Idempotency-Key (replay per reviewer).
--    The latest review of a version decides. Never updated or deleted (sod_never_changed).
--    The database sets reviewed_at (clock_timestamp()), whatever the caller sends (review I-3).
--    After a person records `mismatch` for a version, a `reissue` of that version by the same person
--    is refused, whatever today's details are: the stored PDF does not change, so neither does the
--    finding; another person with the permission may record it (review M-2, DL-1737).
-- 2. A BEFORE INSERT trigger on app.document_rendition_reissue: a version that supersedes a legacy
--    version, or any `remittance_unknown` version, is accepted only when the latest review of the
--    version it supersedes is `reissue`. No code path, the PDF job included, can issue a legacy
--    invoice again without a person's decision.
-- 3. Permission mirrors (catalogue.ts): + ar.invoice.pdf_history.read, ar.invoice.pdf_review; both
--    are refused as API token scopes.
-- Forward-only and additive. Every function pins search_path.

CREATE TABLE app.document_rendition_review (
  id                uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id         uuid        NOT NULL
                    DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                    REFERENCES app.tenant (id),
  company_id        uuid        NOT NULL,
  document_type     text        NOT NULL,
  document_id       uuid        NOT NULL,
  rendition_id      uuid        NOT NULL,
  outcome           text        NOT NULL CHECK (outcome IN ('reissue', 'mismatch')),
  seller_matches    boolean     NOT NULL,
  buyer_matches     boolean     NOT NULL,
  lines_match       boolean     NOT NULL,
  reason            text        NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 500),
  snapshot_sha256   text        NOT NULL CHECK (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  sync_issue_ids    uuid[]      NOT NULL DEFAULT '{}',
  idempotency_key   text        NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  reviewed_by       uuid        NOT NULL,
  reviewed_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT document_rendition_review_reissue_confirmed
    CHECK (outcome <> 'reissue' OR (seller_matches AND buyer_matches AND lines_match)),
  UNIQUE (tenant_id, company_id, reviewed_by, idempotency_key),
  FOREIGN KEY (tenant_id, company_id, document_type, document_id)
    REFERENCES app.document_rendition (tenant_id, company_id, document_type, document_id),
  FOREIGN KEY (tenant_id, reviewed_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.document_rendition_review IS
  'A person''s review of a legacy stored PDF (printed account unknown) before it is issued again; append-only, the latest decides (T-0487, RQ-0258).';
CREATE INDEX document_rendition_review_document_idx
  ON app.document_rendition_review (tenant_id, company_id, document_type, document_id, reviewed_at DESC, id DESC);

CREATE FUNCTION app.document_rendition_review_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.reviewed_at := clock_timestamp(); -- never the caller's (security review I-3)
  IF NOT EXISTS (
       SELECT 1 FROM app.document_rendition r
        WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id
          AND r.document_type = NEW.document_type AND r.document_id = NEW.document_id) THEN
    RETURN NEW; -- no stored document visible: the foreign key or row security refuses the row
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM app.document_rendition r
        WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id
          AND r.document_type = NEW.document_type AND r.document_id = NEW.document_id
          AND r.id = NEW.rendition_id AND r.remittance_printed IS NULL)
     OR EXISTS (
       SELECT 1 FROM app.document_rendition_reissue x
        WHERE x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id
          AND x.document_type = NEW.document_type AND x.document_id = NEW.document_id) THEN
    RAISE EXCEPTION 'a review names the current version of a PDF stored without its printed account'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.outcome = 'reissue' AND EXISTS (
       SELECT 1 FROM app.document_rendition_review v
        WHERE v.tenant_id = NEW.tenant_id AND v.company_id = NEW.company_id
          AND v.rendition_id = NEW.rendition_id AND v.outcome = 'mismatch'
          AND v.reviewed_by = NEW.reviewed_by) THEN
    RAISE EXCEPTION 'this person recorded that the PDF does not match; another person must decide to issue it again (T-0487, DL-1737)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION app.document_rendition_review_guard() IS
  'T-0487: only the current, legacy (printed account unknown) version of a document is reviewed; reviewed_at is the database''s; after a mismatch only another person records a reissue.';
CREATE TRIGGER document_rendition_review_guard
  BEFORE INSERT ON app.document_rendition_review
  FOR EACH ROW EXECUTE FUNCTION app.document_rendition_review_guard();
CREATE TRIGGER document_rendition_review_immutable
  BEFORE UPDATE OR DELETE ON app.document_rendition_review
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.document_rendition_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.document_rendition_review FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.document_rendition_review
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.document_rendition_review TO lf_app;

CREATE FUNCTION app.document_rendition_reissue_review_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  legacy boolean;
  latest text;
BEGIN
  SELECT EXISTS (SELECT 1 FROM app.document_rendition r
                  WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.supersedes_id
                    AND r.remittance_printed IS NULL)
    INTO legacy;
  IF NOT legacy AND NEW.reason IS DISTINCT FROM 'remittance_unknown' THEN
    RETURN NEW;
  END IF;
  SELECT v.outcome INTO latest
    FROM app.document_rendition_review v
   WHERE v.tenant_id = NEW.tenant_id AND v.company_id = NEW.company_id
     AND v.document_type = NEW.document_type AND v.document_id = NEW.document_id
     AND v.rendition_id = NEW.supersedes_id
   ORDER BY v.reviewed_at DESC, v.id DESC
   LIMIT 1;
  IF latest IS DISTINCT FROM 'reissue' THEN
    RAISE EXCEPTION 'a PDF stored without its printed account is issued again only after a person''s review (T-0487)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION app.document_rendition_reissue_review_check() IS
  'T-0487 (RQ-0258 F5): a reissue of a legacy version needs the latest review of it to be reissue.';
CREATE TRIGGER document_rendition_reissue_review_check
  BEFORE INSERT ON app.document_rendition_reissue
  FOR EACH ROW EXECUTE FUNCTION app.document_rendition_reissue_review_check();

-- Permission mirror (catalogue.ts ALL_PERMISSIONS): + ar.invoice.pdf_history.read, ar.invoice.pdf_review.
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
               -- this migration (T-0487, DL-1711, DL-1712)
               'ar.invoice.pdf_history.read', 'ar.invoice.pdf_review')
$$;

-- Token deny-list mirror (TOKEN_FORBIDDEN_SCOPES): + both T-0487 permissions.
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
                   'ar.invoice.pdf_review', 'ar.invoice.pdf_history.read')
$$;
