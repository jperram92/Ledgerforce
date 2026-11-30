-- 0090 — Payment batch defence in depth (T-0266, ADR-0116 addendum, DL-1100..DL-1102). Owner:
-- packages/modules/ap. Security review r14 of T-0241: L1 and I1.
-- Numbering: reserved 0091 for round 15; numbered 0090 locally (next free after the base's 0089;
-- the lead renumbers at merge).
--
-- * app.payment_batch_cancellation_committed: a deferred constraint trigger. At commit the batch of
--   a new cancellation row must be `cancelled`; a row whose batch is still live is refused (L1).
-- * app.payment_batch_not_cancelled_guard: while a batch has a cancellation row it is never moved
--   to partially_released / released, never given a release row, a bank file or a confirmation.
--   The batch is read FOR SHARE first, so a cancel in flight is waited for and then seen.
-- * app.payment_batch_insert_guard: a payment batch row is inserted as `draft` only; every later
--   status is reached through payment_batch_guard (release SoD, cancellation record) (I1).
-- New trigger functions and triggers only: no existing function body is replaced, nothing is
-- dropped or renamed. Trigger names sort before the existing guards on each table, so these
-- refusals are reported first.

-- L1: a cancellation row commits only together with its batch cancelled.
CREATE FUNCTION app.payment_batch_cancellation_committed() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  st  text;
  bno text;
BEGIN
  SELECT status, batch_no INTO st, bno FROM app.payment_batch
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.batch_id;
  IF st IS DISTINCT FROM 'cancelled' THEN
    RAISE EXCEPTION 'payment batch % is %; it must be cancelled in the same transaction as its cancellation is recorded',
      coalesce(bno, NEW.batch_id::text), coalesce(st, 'missing')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
COMMENT ON FUNCTION app.payment_batch_cancellation_committed() IS
  'ADR-0116 (T-0266): at commit, the batch of a new cancellation row must be cancelled.';
CREATE CONSTRAINT TRIGGER payment_batch_cancellation_committed
  AFTER INSERT ON app.payment_batch_cancellation
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.payment_batch_cancellation_committed();

-- L1: while a cancellation row exists, no release, bank file or confirmation.
CREATE FUNCTION app.payment_batch_not_cancelled_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  bno  text;
  what text;
BEGIN
  IF TG_TABLE_NAME = 'payment_batch' THEN
    -- BEFORE UPDATE on the batch itself: the row is already locked by the UPDATE.
    IF NEW.status NOT IN ('partially_released', 'released') OR NEW.status = OLD.status THEN
      RETURN NEW;
    END IF;
    IF EXISTS (SELECT 1 FROM app.payment_batch_cancellation x
                WHERE x.tenant_id = OLD.tenant_id AND x.batch_id = OLD.id) THEN
      RAISE EXCEPTION 'payment batch % has a recorded cancellation and cannot be released', OLD.batch_no
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides
  END IF;
  -- Lock the batch first: a cancel in flight holds it FOR UPDATE; once it commits, the next
  -- statement (a new snapshot) sees its cancellation row.
  SELECT batch_no INTO bno FROM app.payment_batch
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.batch_id
     FOR SHARE;
  IF EXISTS (SELECT 1 FROM app.payment_batch_cancellation x
              WHERE x.tenant_id = NEW.tenant_id AND x.batch_id = NEW.batch_id) THEN
    what := CASE TG_TABLE_NAME
      WHEN 'payment_batch_release' THEN 'cannot be released'
      WHEN 'payment_batch_bank_file' THEN 'gets no bank file'
      ELSE 'cannot be confirmed'
    END;
    RAISE EXCEPTION 'payment batch % has a recorded cancellation and %', coalesce(bno, NEW.batch_id::text), what
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION app.payment_batch_not_cancelled_guard() IS
  'ADR-0116 (T-0266): a batch with a cancellation row is never released, given a bank file or confirmed.';
CREATE TRIGGER payment_batch_cancelled_guard BEFORE UPDATE ON app.payment_batch
  FOR EACH ROW EXECUTE FUNCTION app.payment_batch_not_cancelled_guard();
CREATE TRIGGER payment_batch_release_cancelled_guard BEFORE INSERT ON app.payment_batch_release
  FOR EACH ROW EXECUTE FUNCTION app.payment_batch_not_cancelled_guard();
CREATE TRIGGER payment_batch_bank_file_cancelled_guard BEFORE INSERT ON app.payment_batch_bank_file
  FOR EACH ROW EXECUTE FUNCTION app.payment_batch_not_cancelled_guard();
CREATE TRIGGER payment_batch_confirmation_cancelled_guard BEFORE INSERT ON app.payment_batch_confirmation
  FOR EACH ROW EXECUTE FUNCTION app.payment_batch_not_cancelled_guard();

-- I1: a payment batch starts as draft.
CREATE FUNCTION app.payment_batch_insert_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'a payment batch starts as draft, not %', coalesce(NEW.status, 'null')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION app.payment_batch_insert_guard() IS
  'ADR-0116 (T-0266): a payment batch row is inserted as draft only; later statuses go through payment_batch_guard.';
CREATE TRIGGER payment_batch_insert_guard BEFORE INSERT ON app.payment_batch
  FOR EACH ROW EXECUTE FUNCTION app.payment_batch_insert_guard();
