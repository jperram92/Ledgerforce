-- 0088 — The failed-Stripe-refund cancel is tied to the document's own Stripe refund and reversal
-- (T-0229 security review r13 L1, ADR-0112 addendum, DL-1010). Next free number after the base's
-- 0087; the lead renumbers at merge if needed. Owner: packages/modules/ar (refund document guard).
--
-- * app.customer_refund_guard (CREATE OR REPLACE, same contract as 0087): paid → cancelled now also
--   needs the failure row's Stripe refund to be the app.stripe_refund recorded with the document's
--   entry, and its reversal entry to be the posted reversal (reversal_of_id) of that entry. 0087
--   checked only that the failure row named the entry and that the entry was reversed. Every other
--   rule is byte-identical to 0087. Nothing is dropped.

-- As 0087, with the two joins of review r13 L1.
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
  -- 0087/0088 (T-0229, ADR-0112): a Stripe refund Stripe failed or canceled after it was recorded.
  IF OLD.status = 'paid' AND NEW.status = 'cancelled' THEN
    IF OLD.method <> 'stripe' OR NEW.entry_id IS NOT NULL OR NEW.paid_on IS NOT NULL
       OR NOT EXISTS (
         SELECT 1 FROM app.stripe_refund_failure x
           JOIN app.journal_entry e
             ON e.tenant_id = x.tenant_id AND e.company_id = x.company_id AND e.id = x.entry_id
           -- 0088 (review r13 L1): the Stripe refund named is the one recorded with this entry ...
           JOIN app.stripe_refund s
             ON s.tenant_id = x.tenant_id AND s.company_id = x.company_id
            AND s.stripe_refund_id = x.stripe_refund_id AND s.entry_id = x.entry_id
           -- ... and the reversal entry named is the posted reversal of this entry.
           JOIN app.journal_entry rv
             ON rv.tenant_id = x.tenant_id AND rv.company_id = x.company_id
            AND rv.id = x.reversal_entry_id AND rv.reversal_of_id = x.entry_id
            AND rv.status = 'posted'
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
