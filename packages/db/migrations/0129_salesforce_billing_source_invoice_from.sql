-- 0129 — Deals won before invoice_from at the first import are left out (T-0519 part 5, DL-1834,
-- ADR-0152 decision 5; RQ-0272 addendum 1). Owner: packages/connectors/salesforce (billing).
-- Additive only. The number is the next free one on this branch; the coordinator settles it at the
-- merge.
--
-- app.salesforce_billing_source, new columns:
-- * activated_at: the mirror of Order.ActivatedDate (a date and time; NULL until activated or when
--   the field is not readable).
-- * import_decision: taken once, when the first import reads the source header — 'left_out' (won
--   or activated, its won date before invoice_from, unknown, or no invoice_from) or 'eligible'.
--   NULL for a source the first import never read.
-- * import_decided_at, left_out_reason, won_date_seen: what the decision saw, set with it.
-- * released_by, released_at, release_reason: a person drafted the left-out source on purpose.
-- Every one of these is set once (trigger); lf_app may update them only through that rule. The
-- table keeps its RLS ENABLE + FORCE and its tenant_isolation policy (0052).

ALTER TABLE app.salesforce_billing_source
  ADD COLUMN activated_at      timestamptz,
  ADD COLUMN import_decision   text CHECK (import_decision IN ('left_out', 'eligible')),
  ADD COLUMN import_decided_at timestamptz,
  ADD COLUMN left_out_reason   text
    CHECK (left_out_reason IN ('won_before_invoice_from', 'invoice_from_not_set')),
  ADD COLUMN won_date_seen     date,
  ADD COLUMN released_by       uuid,
  ADD COLUMN released_at       timestamptz,
  ADD COLUMN release_reason    text CHECK (length(btrim(release_reason)) BETWEEN 10 AND 500),
  ADD CONSTRAINT salesforce_billing_source_decision_complete
    CHECK ((import_decision IS NULL) = (import_decided_at IS NULL)
           AND ((import_decision = 'left_out') = (left_out_reason IS NOT NULL))
           AND (won_date_seen IS NULL OR import_decision IS NOT NULL)),
  ADD CONSTRAINT salesforce_billing_source_release_complete
    CHECK ((released_at IS NULL) = (released_by IS NULL)
           AND (released_at IS NULL) = (release_reason IS NULL)
           AND (released_at IS NULL OR import_decision = 'left_out')),
  ADD CONSTRAINT salesforce_billing_source_released_by_fk
    FOREIGN KEY (tenant_id, released_by) REFERENCES app.app_user (tenant_id, id);

COMMENT ON COLUMN app.salesforce_billing_source.activated_at IS
  'Order.ActivatedDate (T-0519 part 5, RQ-0272 addendum 1): the won date of an Order, as a day in the report time zone.';
COMMENT ON COLUMN app.salesforce_billing_source.import_decision IS
  'Taken once when the first import reads the source (DL-1834): left_out sources are never drafted automatically.';
COMMENT ON COLUMN app.salesforce_billing_source.released_at IS
  'A person drafted the left-out source on purpose (DL-1834 (d)); the draft is never auto-approved.';

CREATE FUNCTION app.salesforce_billing_source_decision_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (OLD.import_decision IS NOT NULL
      AND (NEW.import_decision, NEW.import_decided_at, NEW.left_out_reason, NEW.won_date_seen)
          IS DISTINCT FROM
          (OLD.import_decision, OLD.import_decided_at, OLD.left_out_reason, OLD.won_date_seen))
     OR (OLD.released_at IS NOT NULL
         AND (NEW.released_by, NEW.released_at, NEW.release_reason)
             IS DISTINCT FROM (OLD.released_by, OLD.released_at, OLD.release_reason)) THEN
    RAISE EXCEPTION 'salesforce billing source %: the first-import decision and its release are set once',
      OLD.record_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER salesforce_billing_source_decision_guard
  BEFORE UPDATE ON app.salesforce_billing_source
  FOR EACH ROW EXECUTE FUNCTION app.salesforce_billing_source_decision_guard();

GRANT UPDATE (activated_at, import_decision, import_decided_at, left_out_reason, won_date_seen,
              released_by, released_at, release_reason)
  ON app.salesforce_billing_source TO lf_app;
