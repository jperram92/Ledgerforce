-- 0112 — app.bank_match: a failed Stripe payout's GP-027 entry is never matched to a statement line
-- dated on or after its failure (T-0447, T-0436 security review L3, DL-1599, DL-1612).
-- Owner: packages/modules/bank.
--
-- RQ-0251 Q4 / DL-1591: once a payout has failed, its funds cannot arrive from it, so its GP-027
-- entry explains only a deposit dated before the failure. Until now only the module checked this
-- (acceptSuggestion → PAYOUT_FAILED; the matcher drops such candidates). A failure posted while an
-- accept was running was not seen (TOCTOU), and any other lf_app caller could insert the match.
--
-- This BEFORE INSERT trigger on app.bank_match, for a journal entry that is a Stripe payout's
-- GP-027 entry (app.stripe_payout.entry_id, unique per tenant):
-- * takes the payout's transaction advisory lock — the same key the Stripe connector takes before
--   it posts the payout or its failure (`hashtextextended('stripe_payout:' || payout id, 0)`,
--   packages/connectors/stripe/src/payout-webhook.ts lockPayout). A failure being posted therefore
--   either commits first and is seen (each plpgsql statement takes a fresh snapshot under READ
--   COMMITTED), or waits for this match to commit;
-- * refuses the match (constraint bank_match_payout_failed, 23514) when that payout has a failure
--   with failed_on on or before the statement line's posted_on (the failure date itself counts as
--   after: DL-1591).
-- Other entries pass untouched. Rows of another tenant (or no tenant) are skipped so RLS refuses
-- them with 42501, as in 0056/0107/0110. bank_match_guard (0056) and bank_match_offset_guard (0110)
-- are unchanged; triggers fire in name order, so this one runs after both.
-- SECURITY INVOKER, search_path pinned. No table, column, grant or ledger write is added.

CREATE FUNCTION app.bank_match_payout_failure_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  payout_id text;
  posted    date;
  failed    date;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides
  END IF;
  SELECT p.stripe_payout_id INTO payout_id FROM app.stripe_payout p
   WHERE p.tenant_id = NEW.tenant_id AND p.entry_id = NEW.journal_entry_id;
  IF payout_id IS NULL THEN
    RETURN NEW; -- not a payout's GP-027 entry
  END IF;
  -- The connector's payout lock (must stay equal to lockPayout in the Stripe connector).
  PERFORM pg_advisory_xact_lock(hashtextextended('stripe_payout:' || payout_id, 0));
  SELECT l.posted_on INTO posted FROM app.bank_statement_line l
   WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.statement_line_id;
  SELECT x.failed_on INTO failed FROM app.stripe_payout_failure x
   WHERE x.tenant_id = NEW.tenant_id AND x.stripe_payout_id = payout_id AND x.failed_on <= posted;
  IF failed IS NOT NULL THEN
    RAISE EXCEPTION 'PAYOUT_FAILED: Stripe payout % failed on %; its entry % cannot explain a statement line dated %',
      payout_id, failed, NEW.journal_entry_id, posted
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_match_payout_failed';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER bank_match_payout_failure_guard BEFORE INSERT ON app.bank_match
  FOR EACH ROW EXECUTE FUNCTION app.bank_match_payout_failure_guard();
