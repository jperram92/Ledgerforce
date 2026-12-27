-- 0121 — A bank account's statement time zone becomes a setting (T-0500, ADR-0148 amending ADR-0145,
-- DL-1781, DL-1782; RQ-0263 addendum). Owner: packages/modules/bank. Written as 0121 on its
-- branch; renumber at merge if another 0121 lands first.
--
-- 0120 added app.bank_account.statement_timezone (default Australia/Sydney, set on insert only).
-- The bank review of T-0496 (F1) found that a bank dating its lines in Perth time makes the late-match
-- check weaker than the old UTC rule, so the zone must be chosen and confirmed by a person.
--
-- 1. statement_timezone_set_by uuid: who confirmed the zone, NULL for a zone nobody confirmed.
--    statement_timezone_confirmed_at timestamptz: when. Existing rows keep Sydney and NULL (not
--    confirmed): nothing changes by itself.
-- 2. lf_app gets UPDATE on statement_timezone only (a column grant). It already had INSERT.
-- 3. app.bank_account_timezone_set(): BEFORE INSERT OR UPDATE OF the three columns.
--    - Insert: a row with set_by (an active user of the row's tenant) is confirmed now; without, it is a
--      suggestion, not confirmed.
--    - Update: the user is the transaction's app.actor_user_id (set_config(..., true)), which must
--      be an active user of the row's tenant (security review I1: a disabled user is refused);
--      the trigger writes set_by and confirmed_at from it, so
--      neither can be claimed or left stale by the statement, and an update without a named user
--      is refused. This holds for every role that can update the row.
-- 4. app.bank_account_timezone_audit(): AFTER UPDATE OF those columns.
--    One audit row, actor = set_by, with the zone before and after, whatever path updated it
--    (the app, a script as lf_app, or the migration role with a tenant set).
-- 5. app.bank_account_zone_lock_key(tenant, bank account): the advisory lock (uuid text is
--    always lower case, so one account has one key) that orders a zone change against the
--    things that read the zone (ADR-0148). The change takes it EXCLUSIVE before it writes or reads;
--    the bank_match payout guard and the late-match handler take it SHARE before they read the
--    zone. A match or a late-match check in flight therefore finishes before a change reads the
--    matches, and one that starts during a change waits for it and then reads the new zone.
--    Lock order (security review F2, DL-1804): a bank-account row lock (FOR NO KEY UPDATE) comes
--    before this lock, everywhere. The change locks the account row first, then takes this lock;
--    the matching run locks the same row first and only then reaches the guard, which takes the
--    payout lock (0114) and then this one SHARE. The handler takes this lock SHARE without a row
--    lock. A first version took this lock before the row in the change and deadlocked against a
--    matching run (40P01); the order above has no cycle.
-- 6. app.bank_match_payout_failure_guard() (0112, 0114, 0120) is redefined to take that lock
--    (SHARE) on the line's bank account before it reads the failure's bank date, and to set a
--    payout match's matched_at after the locks (security re-review 2 L3, N2; DL-1816), so that
--    the order of matched_at and the failure's received_at is the order of the commits. The rule,
--    the payout lock and the error are unchanged.
-- 7. One date rule and one lateness rule for every reader (security review F1, bank review F2 and
--    F9, DL-1803):
--    - app.payout_failure_bank_date_in(failed_on, failed_at, arrival, zone): the failure's date in a
--      given zone, never before arrival; failed_on when the instant is unknown. 0120's
--      app.payout_failure_bank_date(…, bank_account) now calls it with the account's zone, so the
--      guard, the handler, the zone-change preview and the release query share one formula.
--    - app.payout_match_late(line date, bank date, matched_at, failure received_at): a match is
--      late when its line is dated after the failure's bank date, or on that date and the match
--      was made after the failure was received. The second part is a match the guard refuses today
--      and that could only exist because it was made under another zone; a match made before the
--      failure arrived (DL-1640, corrected by DL-1658) is not late.
-- Forward-only and additive: nothing is dropped, renamed or relaxed.

ALTER TABLE app.bank_account
  ADD COLUMN statement_timezone_set_by uuid,
  ADD COLUMN statement_timezone_confirmed_at timestamptz;
ALTER TABLE app.bank_account
  ADD CONSTRAINT bank_account_timezone_set_by_fk
  FOREIGN KEY (tenant_id, statement_timezone_set_by) REFERENCES app.app_user (tenant_id, id);
COMMENT ON COLUMN app.bank_account.statement_timezone_set_by IS
  'T-0500 (0121): the user who confirmed statement_timezone; NULL = suggested, not confirmed.';
COMMENT ON COLUMN app.bank_account.statement_timezone_confirmed_at IS
  'T-0500 (0121): when statement_timezone was confirmed; written by app.bank_account_timezone_set() only.';

CREATE FUNCTION app.bank_account_timezone_set() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  actor uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.statement_timezone_set_by IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app.app_user u
                        WHERE u.tenant_id = NEW.tenant_id AND u.id = NEW.statement_timezone_set_by
                          AND u.status = 'active') THEN
      RAISE EXCEPTION 'bank account %: the statement time zone is confirmed by a user of the tenant', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_account_timezone_set_by';
    END IF;
    NEW.statement_timezone_confirmed_at :=
      CASE WHEN NEW.statement_timezone_set_by IS NULL THEN NULL ELSE clock_timestamp() END;
    RETURN NEW;
  END IF;
  BEGIN
    actor := nullif(current_setting('app.actor_user_id', true), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    actor := NULL;
  END;
  IF actor IS NULL
     OR NOT EXISTS (SELECT 1 FROM app.app_user u
                     WHERE u.tenant_id = NEW.tenant_id AND u.id = actor AND u.status = 'active') THEN
    RAISE EXCEPTION 'bank account %: a statement time zone change names the user who made it (app.actor_user_id)', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_account_timezone_set_by';
  END IF;
  NEW.statement_timezone_set_by := actor;
  NEW.statement_timezone_confirmed_at := clock_timestamp();
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION app.bank_account_timezone_set() IS
  'T-0500 (0121): a statement time zone update is made by the transaction''s app.actor_user_id, an active user of the tenant; set_by and confirmed_at follow it.';
CREATE TRIGGER bank_account_timezone_set
  BEFORE INSERT OR UPDATE OF statement_timezone, statement_timezone_set_by, statement_timezone_confirmed_at
  ON app.bank_account FOR EACH ROW EXECUTE FUNCTION app.bank_account_timezone_set();

CREATE FUNCTION app.bank_account_timezone_audit() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO audit.audit_log (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id,
                               before, after)
  VALUES (NEW.tenant_id, 'user', NEW.statement_timezone_set_by, 'bank_account.statement_timezone_set',
          'bank_account', NEW.id::text,
          jsonb_build_object('statement_timezone', OLD.statement_timezone,
                             'confirmed', OLD.statement_timezone_set_by IS NOT NULL),
          jsonb_build_object('statement_timezone', NEW.statement_timezone, 'confirmed', true,
                             'confirmed_at', NEW.statement_timezone_confirmed_at,
                             'name', NEW.name, 'bsb', NEW.bsb));
  RETURN NULL;
END
$$;
COMMENT ON FUNCTION app.bank_account_timezone_audit() IS
  'T-0500 (0121): every statement time zone change or confirmation is audited, whatever path made it.';
CREATE TRIGGER bank_account_timezone_audit
  AFTER UPDATE OF statement_timezone, statement_timezone_set_by, statement_timezone_confirmed_at
  ON app.bank_account
  FOR EACH ROW EXECUTE FUNCTION app.bank_account_timezone_audit();

GRANT UPDATE (statement_timezone) ON app.bank_account TO lf_app;

CREATE FUNCTION app.bank_account_zone_lock_key(p_tenant uuid, p_bank_account uuid) RETURNS bigint
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $$ SELECT hashtextextended('bank_account_zone:' || p_tenant::text || ':' || p_bank_account::text, 0) $$;
COMMENT ON FUNCTION app.bank_account_zone_lock_key(uuid, uuid) IS
  'T-0500 (0121, ADR-0148): advisory lock of a bank account''s statement zone: EXCLUSIVE for a change, SHARE for the payout guard and the late-match handler.';
REVOKE ALL ON FUNCTION app.bank_account_zone_lock_key(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.bank_account_zone_lock_key(uuid, uuid) TO lf_app;

CREATE OR REPLACE FUNCTION app.bank_match_payout_failure_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  payout_id text;
  posted    date;
  line_bank uuid;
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
  -- The connector's payout lock (0114: one key function, shared with lockPayout).
  PERFORM pg_advisory_xact_lock(app.stripe_payout_lock_key(payout_id));
  SELECT l.posted_on, l.bank_account_id INTO posted, line_bank FROM app.bank_statement_line l
   WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.statement_line_id;
  -- 0121 (T-0500): wait for a statement zone change of the line's bank account in flight, and
  -- hold a change back until this match commits (the change then sees it).
  IF line_bank IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(app.bank_account_zone_lock_key(NEW.tenant_id, line_bank));
  END IF;
  -- 0120 (T-0496): the failure's date at the line's bank, the one shared definition.
  SELECT d.bank_date INTO failed
    FROM app.stripe_payout_failure x
    JOIN app.stripe_payout p ON p.tenant_id = x.tenant_id AND p.stripe_payout_id = x.stripe_payout_id
    CROSS JOIN LATERAL (SELECT app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date,
                                                            line_bank) AS bank_date) d
   WHERE x.tenant_id = NEW.tenant_id AND x.stripe_payout_id = payout_id AND d.bank_date <= posted;
  IF failed IS NOT NULL THEN
    RAISE EXCEPTION 'PAYOUT_FAILED: Stripe payout % failed on %; its entry % cannot explain a statement line dated %',
      payout_id, failed, NEW.journal_entry_id, posted
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_match_payout_failed';
  END IF;
  -- 0121 (security re-review 2 L3, N2; DL-1816): the match's time is taken here, after the payout
  -- and zone locks, so a match that waited behind the failure's posting is timed after it, and a
  -- given matched_at (direct SQL) cannot backdate a payout match. app.payout_match_late compares it
  -- with the failure's received_at.
  NEW.matched_at := clock_timestamp();
  RETURN NEW;
END
$$;

-- 7. One date rule and one lateness rule (DL-1803).
CREATE FUNCTION app.payout_failure_bank_date_in(
  p_failed_on date, p_failed_at timestamptz, p_arrival date, p_zone text
) RETURNS date
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
           WHEN p_failed_at IS NULL OR p_zone IS NULL THEN p_failed_on
           ELSE greatest(p_arrival, (p_failed_at AT TIME ZONE p_zone)::date)
         END
$$;
COMMENT ON FUNCTION app.payout_failure_bank_date_in(date, timestamptz, date, text) IS
  'T-0500 (0121, DL-1803): the day a payout failed at a bank dating in p_zone: the failure instant in that zone, never before arrival; failed_on when the instant is unknown. The one formula.';
REVOKE ALL ON FUNCTION app.payout_failure_bank_date_in(date, timestamptz, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.payout_failure_bank_date_in(date, timestamptz, date, text) TO lf_app;

CREATE OR REPLACE FUNCTION app.payout_failure_bank_date(
  p_failed_on date, p_failed_at timestamptz, p_arrival date, p_bank_account uuid
) RETURNS date
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT app.payout_failure_bank_date_in(
           p_failed_on, p_failed_at, p_arrival,
           (SELECT b.statement_timezone FROM app.bank_account b WHERE b.id = p_bank_account))
$$;
COMMENT ON FUNCTION app.payout_failure_bank_date(date, timestamptz, date, uuid) IS
  'T-0496 (0120), T-0500 (0121): app.payout_failure_bank_date_in with the bank account''s statement zone (failed_on when the account is not visible).';

CREATE FUNCTION app.payout_match_late(
  p_posted_on date, p_bank_date date, p_matched_at timestamptz, p_failure_received_at timestamptz
) RETURNS boolean
  LANGUAGE sql
  IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_posted_on > p_bank_date
      OR (p_posted_on = p_bank_date AND p_matched_at > p_failure_received_at)
$$;
COMMENT ON FUNCTION app.payout_match_late(date, date, timestamptz, timestamptz) IS
  'T-0500 (0121, DL-1803): a failed payout''s match is late when its line is after the failure''s bank date, or on it and matched after the failure was received (a match the guard refuses, made under another zone). The handler, the zone-change preview and the release query use it.';
REVOKE ALL ON FUNCTION app.payout_match_late(date, date, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.payout_match_late(date, date, timestamptz, timestamptz) TO lf_app;

