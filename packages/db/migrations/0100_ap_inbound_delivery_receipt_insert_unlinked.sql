-- 0100 — A delivery receipt is inserted unlinked, at the database time (T-0315, security review
-- of T-0300/T-0304 INFO-C, RQ-0216 Q2, DL-1286).
-- Owner: packages/modules/ap (sendgrid-inbound.ts). Reserved number 0101 for round 19, row B;
-- local number 0100 because the runner refuses gaps. The lead renumbers at merge (nothing else
-- refers to the number).
--
-- 0093 grants lf_app INSERT on every column of app.inbound_delivery_receipt and 0097 guards only
-- UPDATE, so an lf_app path could insert a receipt already linked to any item of the company, or
-- with a back- or forward-dated received_at. The ingest inserts (company_id, provider,
-- replay_sha256) and then links once with an UPDATE (0097), so this trigger changes nothing for
-- it:
-- * an INSERT with inbox_item_id set is refused for every role (23514, constraint
--   inbound_delivery_receipt_unlinked_insert, as the other named refusals);
-- * outside a superuser session (fixtures, repair), received_at is the database clock
--   (clock_timestamp()), whatever the insert carries — as 0094 does for acknowledged_at.
-- Additive only: one new function and one new trigger.

CREATE FUNCTION app.inbound_delivery_receipt_insert_unlinked() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.inbox_item_id IS NOT NULL THEN
    RAISE EXCEPTION 'a delivery receipt is inserted unlinked and links its inbox item once afterwards'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inbound_delivery_receipt_unlinked_insert';
  END IF;
  IF NOT app.sod_is_superuser() THEN
    NEW.received_at := clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION app.inbound_delivery_receipt_insert_unlinked() IS
  'Receipts are inserted unlinked and stamped by the database clock (T-0315, DL-1286); 0097 links them once.';

CREATE TRIGGER inbound_delivery_receipt_insert_unlinked
  BEFORE INSERT ON app.inbound_delivery_receipt
  FOR EACH ROW EXECUTE FUNCTION app.inbound_delivery_receipt_insert_unlinked();
