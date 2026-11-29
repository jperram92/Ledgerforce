-- 0087 — A Stripe refund that fails after it was recorded paid (T-0229, ADR-0112, RQ-0194,
-- GP-053; security review r10 I1). Reserved as 0089 for this round; the runner refuses gaps and the
-- base now ends at 0086, so it is 0087 here until the lead renumbers it at merge.
-- Owner: packages/connectors/stripe (failure record); packages/modules/ar (refund document guard).
--
-- * app.stripe_refund_failure: one row per recorded Stripe refund (app.stripe_refund) that Stripe
--   later reported `failed` or `canceled` by a signed webhook event, written in the same
--   transaction as the GP-053 reversal: the event id (UNIQUE: replay protection) and type, the
--   refund document, Stripe's status and failure_reason, the reversed GP-006 entry, the reversal
--   entry and the failure date. One per Stripe refund and one per document (UNIQUE). It is the
--   newer status of the Stripe refund: app.stripe_refund stays insert-only with the status it was
--   recorded at (its CHECK allows live statuses only, 0051). Append-only for lf_app.
-- * app.customer_refund_guard (CREATE OR REPLACE, same contract as 0055): additionally allows
--   paid → cancelled, entry and paid date cleared, only for a Stripe document whose failure row
--   names its own entry and whose entry is `reversed` (GP-053). Every other rule is unchanged.
-- * Tenant-owned: RLS ENABLE + FORCE, tenant_isolation, lf_app SELECT and INSERT only; nothing is
--   dropped.

CREATE TABLE app.stripe_refund_failure (
  id                 uuid        PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id          uuid        NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                 REFERENCES app.tenant (id),
  company_id         uuid        NOT NULL,
  stripe_refund_id   text        NOT NULL CHECK (stripe_refund_id ~ '^re_[A-Za-z0-9]{1,250}$'),
  refund_id          uuid        NOT NULL,
  event_id           text        NOT NULL CHECK (event_id ~ '^evt_[A-Za-z0-9]{1,250}$'),
  event_type         text        NOT NULL
                                 CHECK (event_type IN ('refund.updated', 'refund.failed', 'charge.refund.updated')),
  livemode           boolean     NOT NULL,
  event_created_at   timestamptz NOT NULL,
  stripe_status      text        NOT NULL CHECK (stripe_status IN ('failed', 'canceled')),
  failure_reason     text        CHECK (failure_reason ~ '^[a-z][a-z0-9_]{0,63}$'),
  entry_id           uuid        NOT NULL,
  reversal_entry_id  uuid        NOT NULL,
  failed_on          date        NOT NULL,
  received_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (reversal_entry_id <> entry_id),
  UNIQUE (tenant_id, event_id),
  UNIQUE (tenant_id, stripe_refund_id),
  UNIQUE (tenant_id, refund_id),
  UNIQUE (tenant_id, entry_id),
  UNIQUE (tenant_id, reversal_entry_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.company (tenant_id, id),
  FOREIGN KEY (tenant_id, stripe_refund_id) REFERENCES app.stripe_refund (tenant_id, stripe_refund_id),
  FOREIGN KEY (tenant_id, company_id, refund_id) REFERENCES app.customer_refund (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, entry_id) REFERENCES app.journal_entry (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, reversal_entry_id) REFERENCES app.journal_entry (tenant_id, company_id, id)
);
COMMENT ON TABLE app.stripe_refund_failure IS
  'A recorded Stripe refund that Stripe later failed or canceled, and its GP-053 reversal (T-0229, ADR-0112); append-only.';
CREATE TRIGGER stripe_refund_failure_immutable BEFORE UPDATE OR DELETE ON app.stripe_refund_failure
  FOR EACH ROW EXECUTE FUNCTION app.sod_never_changed();

ALTER TABLE app.stripe_refund_failure ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.stripe_refund_failure FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.stripe_refund_failure
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.stripe_refund_failure TO lf_app;

-- As 0055, plus: paid → cancelled only for a Stripe refund that failed at Stripe and was reversed.
CREATE OR REPLACE FUNCTION app.customer_refund_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['status', 'entry_id', 'paid_on', 'updated_at'])
     <> (to_jsonb(OLD) - ARRAY['status', 'entry_id', 'paid_on', 'updated_at']) THEN
    RAISE EXCEPTION 'customer refund % cannot be changed, only moved on', OLD.refund_no
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = OLD.status AND NEW.entry_id IS NOT DISTINCT FROM OLD.entry_id
     AND NEW.paid_on IS NOT DISTINCT FROM OLD.paid_on THEN
    RETURN NEW;
  END IF;
  -- 0087 (T-0229, ADR-0112): a Stripe refund Stripe failed or canceled after it was recorded.
  IF OLD.status = 'paid' AND NEW.status = 'cancelled' THEN
    IF OLD.method <> 'stripe' OR NEW.entry_id IS NOT NULL OR NEW.paid_on IS NOT NULL
       OR NOT EXISTS (
         SELECT 1 FROM app.stripe_refund_failure x
           JOIN app.journal_entry e
             ON e.tenant_id = x.tenant_id AND e.company_id = x.company_id AND e.id = x.entry_id
          WHERE x.tenant_id = OLD.tenant_id AND x.company_id = OLD.company_id
            AND x.refund_id = OLD.id AND x.entry_id = OLD.entry_id AND e.status = 'reversed') THEN
      RAISE EXCEPTION 'customer refund % cannot move from paid to cancelled unless Stripe failed it and its entry is reversed', OLD.refund_no
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'requested' OR NEW.status NOT IN ('paid', 'cancelled') THEN
    RAISE EXCEPTION 'customer refund % cannot move from % to %', OLD.refund_no, OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'paid' AND NOT EXISTS (
    SELECT 1 FROM app.journal_entry e
     WHERE e.tenant_id = NEW.tenant_id AND e.company_id = NEW.company_id AND e.id = NEW.entry_id
       AND e.status = 'posted' AND e.source_type = 'ar_refund' AND e.source_id = NEW.id::text) THEN
    RAISE EXCEPTION 'customer refund % can only be paid by its own posted ar_refund entry', OLD.refund_no
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'cancelled' AND EXISTS (
    SELECT 1 FROM app.payment_batch_refund r
      JOIN app.payment_batch b ON b.tenant_id = r.tenant_id AND b.id = r.batch_id
     WHERE r.tenant_id = OLD.tenant_id AND r.refund_id = OLD.id
       AND r.excluded_reason IS NULL AND b.status <> 'cancelled') THEN
    RAISE EXCEPTION 'customer refund % is in a live payment batch and cannot be cancelled', OLD.refund_no
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
