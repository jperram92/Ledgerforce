-- 0127_ap_pay_suppliers.sql — owner: packages/modules/ap (T-0538, T-0531, T-0124 AC-2; ADR-0153,
-- DL-1854, DL-1862). Forward-only and additive.
--
-- 1. app.payment_batch_opening_item: a bill brought over at conversion (an `ap` opening item,
--    GP-037) paid in a payment batch, or its exclusion with the reason, like
--    app.payment_batch_refund. Append-only.
-- 2. app.payment_batch_confirmation.remittance_auto: whether the worker emails the remittance
--    advices of this confirmation by itself. False for the confirmations made before this
--    migration (a redelivered old event sends nothing), true by default for new ones.
-- 3. app.payment_batch_remittance: one row per remittance advice attempt (automatic or by hand):
--    sent or no_recipient, the masked recipients, when and by whom. Append-only.
-- 4. app.party.creation_key: the Idempotency-Key of POST /suppliers.
-- 5. app.party.same_abn_reason: why a second party has an ABN already recorded (DL-1865).

-- (1) A unique key on the opening item for the composite foreign key below.
ALTER TABLE app.opening_balance_item
  ADD CONSTRAINT opening_balance_item_company_id_key UNIQUE (tenant_id, company_id, id);

CREATE TABLE app.payment_batch_opening_item (
  tenant_id         uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                  REFERENCES app.tenant (id),
  company_id        uuid          NOT NULL,
  batch_id          uuid          NOT NULL,
  line_no           integer       NOT NULL CHECK (line_no BETWEEN 1 AND 10000),
  opening_item_id   uuid          NOT NULL,
  party_id          uuid          NOT NULL,
  amount            numeric(19,4) NOT NULL CHECK (amount > 0),
  bank_account_id   uuid,
  excluded_reason   text          CHECK (excluded_reason IN ('BANK_DETAILS_COOLING_OFF', 'NO_VERIFIED_BANK_DETAILS')),
  payable_from      timestamptz,
  PRIMARY KEY (tenant_id, batch_id, line_no),
  UNIQUE (tenant_id, batch_id, opening_item_id),
  CHECK ((excluded_reason IS NULL) = (bank_account_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, batch_id) REFERENCES app.payment_batch (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, opening_item_id) REFERENCES app.opening_balance_item (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES app.party (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, party_id, bank_account_id)
    REFERENCES app.party_bank_account (tenant_id, company_id, party_id, id)
);
COMMENT ON TABLE app.payment_batch_opening_item IS
  'A bill brought over at conversion (opening AP item, GP-037) paid in a payment batch, or its exclusion with the reason. Append-only (DL-1862).';
CREATE INDEX payment_batch_opening_item_item_idx ON app.payment_batch_opening_item (tenant_id, opening_item_id);

-- A paid line (no exclusion) pays only a supplier's credit item (money we owe), for its own supplier,
-- at most its amount; an excluded line pays nothing (as payment_batch_refund_needs_approval). Any
-- line is added only while the batch is a draft.
CREATE FUNCTION app.payment_batch_opening_item_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  k   text;
  amt numeric;
  pty uuid;
  st  text;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides (as migration 0028)
  END IF;
  SELECT i.kind, i.amount, i.party_id INTO k, amt, pty FROM app.opening_balance_item i
   WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.id = NEW.opening_item_id;
  IF NEW.excluded_reason IS NULL AND (k IS DISTINCT FROM 'ap' OR amt >= 0 OR pty IS DISTINCT FROM NEW.party_id OR NEW.amount > -amt) THEN
    RAISE EXCEPTION 'opening item % is not a bill owed to this supplier for at least %', NEW.opening_item_id, NEW.amount
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT b.status INTO st FROM app.payment_batch b
   WHERE b.tenant_id = NEW.tenant_id AND b.company_id = NEW.company_id AND b.id = NEW.batch_id;
  IF st IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'payment batch % is %; items are added only while it is a draft', NEW.batch_id, coalesce(st, 'missing')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_batch_opening_item_guard BEFORE INSERT ON app.payment_batch_opening_item
  FOR EACH ROW EXECUTE FUNCTION app.payment_batch_opening_item_guard();

ALTER TABLE app.payment_batch_opening_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.payment_batch_opening_item FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.payment_batch_opening_item
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.payment_batch_opening_item TO lf_app;

-- (2) Existing confirmations: false (no advice by itself); new ones: true.
ALTER TABLE app.payment_batch_confirmation
  ADD COLUMN remittance_auto boolean NOT NULL DEFAULT false;
ALTER TABLE app.payment_batch_confirmation
  ALTER COLUMN remittance_auto SET DEFAULT true;
COMMENT ON COLUMN app.payment_batch_confirmation.remittance_auto IS
  'True: the worker emails this confirmation''s remittance advices by itself. False for confirmations made before migration 0127 (ADR-0153, DL-1854).';

-- (3) Each remittance advice attempt.
CREATE TABLE app.payment_batch_remittance (
  id                uuid          PRIMARY KEY DEFAULT app.uuid_generate_v7(),
  tenant_id         uuid          NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')::uuid
                                  REFERENCES app.tenant (id),
  company_id        uuid          NOT NULL,
  batch_id          uuid          NOT NULL,
  party_id          uuid          NOT NULL,
  attempt           integer       NOT NULL CHECK (attempt BETWEEN 1 AND 1000),
  origin            text          NOT NULL CHECK (origin IN ('auto', 'resend')),
  status            text          NOT NULL CHECK (status IN ('sent', 'already_sent', 'no_recipient')),
  -- Masked addresses only (first letter and domain), never the full address.
  recipients        text[]        NOT NULL DEFAULT '{}'
                                  CHECK (cardinality(recipients) <= 20),
  sent_by           uuid,
  created_at        timestamptz   NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, batch_id, party_id, attempt),
  FOREIGN KEY (tenant_id, company_id, batch_id) REFERENCES app.payment_batch (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES app.party (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, sent_by) REFERENCES app.app_user (tenant_id, id)
);
COMMENT ON TABLE app.payment_batch_remittance IS
  'One remittance advice attempt per supplier of a confirmed batch: automatic or sent again, with the outcome and masked recipients. Append-only (ADR-0153).';

ALTER TABLE app.payment_batch_remittance ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.payment_batch_remittance FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.payment_batch_remittance
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON app.payment_batch_remittance TO lf_app;

-- (4) The Idempotency-Key of the request that added a party in LedgerForce (POST /suppliers): a
--     repeat of the key returns the same party (design §3.9). Null for parties added otherwise.
ALTER TABLE app.party ADD COLUMN creation_key text
  CHECK (creation_key IS NULL OR length(creation_key) BETWEEN 1 AND 190);
CREATE UNIQUE INDEX party_creation_key_uq ON app.party (tenant_id, company_id, creation_key)
  WHERE creation_key IS NOT NULL;
COMMENT ON COLUMN app.party.creation_key IS
  'Idempotency-Key of the POST /suppliers request that added the party (T-0538); null otherwise.';

ALTER TABLE app.party ADD COLUMN same_abn_reason text
  CHECK (same_abn_reason IS NULL OR length(same_abn_reason) BETWEEN 1 AND 200);
COMMENT ON COLUMN app.party.same_abn_reason IS
  'Why this party shares an ABN already recorded (a division or GST branch with its own bank account; T-0538, DL-1865); null otherwise.';
