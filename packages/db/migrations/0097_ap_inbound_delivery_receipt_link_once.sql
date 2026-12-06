-- 0097 — A delivery receipt links its inbox item once (T-0300, security review r16 m-1, DL-1212).
-- Owner: packages/modules/ap (sendgrid-inbound.ts). Reserved number 0097 for round 18, row C; the
-- lead may renumber at merge (nothing else refers to the number).
--
-- 0093 grants lf_app UPDATE (inbox_item_id) on app.inbound_delivery_receipt so the ingest can link
-- the item it created, once. Nothing enforced "once": any lf_app path could re-point or clear the
-- link of a receipt meant to prove which item a signed delivery produced. This trigger refuses an
-- UPDATE that changes a linked receipt, that leaves the link empty, or that touches any other
-- column (for every role, not only lf_app). Refusals are 23514 with constraint
-- inbound_delivery_receipt_link_once, as the other named refusals.
-- Additive only: one new function and one new trigger.

CREATE FUNCTION app.inbound_delivery_receipt_link_once() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.inbox_item_id IS NOT NULL
     OR NEW.inbox_item_id IS NULL
     OR (NEW.id, NEW.tenant_id, NEW.company_id, NEW.provider, NEW.replay_sha256, NEW.received_at)
        IS DISTINCT FROM
        (OLD.id, OLD.tenant_id, OLD.company_id, OLD.provider, OLD.replay_sha256, OLD.received_at)
  THEN
    RAISE EXCEPTION 'a delivery receipt links its inbox item once and is otherwise unchangeable'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inbound_delivery_receipt_link_once';
  END IF;
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION app.inbound_delivery_receipt_link_once() IS
  'Receipts link their inbox item once (T-0300, DL-1212): only NULL -> item, nothing else changes.';

CREATE TRIGGER inbound_delivery_receipt_link_once
  BEFORE UPDATE ON app.inbound_delivery_receipt
  FOR EACH ROW EXECUTE FUNCTION app.inbound_delivery_receipt_link_once();
