-- 0121 — A failed Stripe payout is compared with statement lines on the bank's date, not Stripe's
-- UTC date (T-0496, RQ-0263; decision log T-0496 entries). Owner: packages/modules/bank, with
-- packages/connectors/stripe for the failure instant. Written as 0119 on its branch and
-- renumbered to 0121 before merge (0120 is T-0464's), DL-1780. ADR-0145.
--
-- Until now the failure date compared with a line (0112/0114 guard, the late-match handler, the
-- release query, the matcher) was app.stripe_payout_failure.failed_on = max(UTC date of the failure
-- balance transaction, the payout's arrival date), while a statement line carries the bank's own
-- date. A failure at 20:00 UTC on 06/11 is 07/11 in Sydney. A deposit dated 07/11 (the local
-- failure date) is still refused by the guard, because the failure date counts as after (DL-1591),
-- but it is no longer flagged by the handler (DL-1640). What changes for the guard is the day
-- before: a deposit dated 06/11 was refused and is now allowed.
--
-- 1. app.bank_account.statement_timezone: the IANA zone the bank dates its statement lines in.
--    NOT NULL DEFAULT 'Australia/Sydney'. This is a default, not a fact about every Australian
--    bank: the banks checked date in Sydney/Melbourne time (RQ-0263 S3, S4), but a bank that dates
--    in Perth time needs its zone set (T-0500, a release condition). A constant default, so no table
--    rewrite and every existing row reads it. A BEFORE trigger accepts only a region name that
--    PostgreSQL knows, such as 'Australia/Perth' (an Area/Location name, not UTC, localtime,
--    posixrules, Factory, Etc/…, posix/… or right/…), since a CHECK cannot read pg_timezone_names.
--    lf_app may set it on insert (it has INSERT on the table) but gets no UPDATE on it.
-- 2. app.stripe_payout_failure.failed_at: the failure balance transaction's `created`, nullable.
--    Failures recorded before this migration have NULL and keep their stored date (nothing changes
--    for them). A BEFORE INSERT guard checks that a given instant agrees with failed_on
--    (failed_on = greatest(UTC date of failed_at, arrival date)): failed_on stays the GP-061 entry
--    date. Adding a nullable column does not fire the immutable trigger and rewrites nothing.
-- 3. app.payout_failure_bank_date(failed_on, failed_at, arrival_date, bank_account_id): the one
--    definition of "the day the payout failed at the bank": greatest(arrival_date, the date of
--    failed_at in the bank account's statement zone), or failed_on when failed_at is NULL or the
--    bank account cannot be read (another tenant's: RLS hides it, and its zone is never used).
--    SQL, STABLE, SECURITY INVOKER, search_path pinned; EXECUTE for lf_app.
-- 4. app.bank_match_payout_failure_guard() (0112, 0114) is redefined to compare the line's date with
--    that bank date of the line's own bank account; the rule (the failure date counts as after,
--    DL-1591), the lock and the error are unchanged.
-- Forward-only and additive: nothing is dropped, renamed or relaxed.

ALTER TABLE app.bank_account
  ADD COLUMN statement_timezone text NOT NULL DEFAULT 'Australia/Sydney';
COMMENT ON COLUMN app.bank_account.statement_timezone IS
  'T-0496 (RQ-0263): IANA time zone the bank dates its statement lines in; Australian banks use Sydney time.';

CREATE FUNCTION app.bank_account_timezone_check() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- A region name (Area/Location, such as Australia/Perth) that PostgreSQL knows; not UTC, localtime,
  -- posixrules, Factory, Etc/…, posix/…, right/… or SystemV/… (bank review I2, DL-1780).
  IF NEW.statement_timezone !~ '^[A-Z][A-Za-z]+/[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+)?$'
     OR NEW.statement_timezone ~ '^(Etc|posix|right|SystemV)/'
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = NEW.statement_timezone) THEN
    RAISE EXCEPTION 'bank account statement time zone % is not a known region time zone name', NEW.statement_timezone
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bank_account_statement_timezone';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION app.bank_account_timezone_check() IS
  'T-0496 (0121): a bank account''s statement_timezone must be a region time zone name PostgreSQL knows, such as Australia/Perth.';
CREATE TRIGGER bank_account_timezone_check BEFORE INSERT OR UPDATE OF statement_timezone
  ON app.bank_account FOR EACH ROW EXECUTE FUNCTION app.bank_account_timezone_check();

ALTER TABLE app.stripe_payout_failure ADD COLUMN failed_at timestamptz;
COMMENT ON COLUMN app.stripe_payout_failure.failed_at IS
  'T-0496 (RQ-0263): the failure balance transaction''s created instant; NULL for failures recorded before 0121.';

CREATE FUNCTION app.stripe_payout_failure_instant_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  arrival date;
BEGIN
  IF NEW.failed_at IS NULL
     OR NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- no instant, or another tenant's row (RLS decides)
  END IF;
  SELECT p.arrival_date INTO arrival FROM app.stripe_payout p
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id
     AND p.stripe_payout_id = NEW.stripe_payout_id;
  IF NOT FOUND THEN
    RETURN NEW; -- the 0113 guard reports a missing payout
  END IF;
  IF NEW.failed_on IS DISTINCT FROM greatest((NEW.failed_at AT TIME ZONE 'UTC')::date, arrival) THEN
    RAISE EXCEPTION 'payout failure of % dated % does not agree with failed_at % (UTC date, never before arrival %)',
      NEW.stripe_payout_id, NEW.failed_on, NEW.failed_at, arrival
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stripe_payout_failure_instant';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION app.stripe_payout_failure_instant_guard() IS
  'T-0496 (0121): a failure''s failed_on is the UTC date of failed_at, never before arrival.';
CREATE TRIGGER stripe_payout_failure_instant_guard BEFORE INSERT ON app.stripe_payout_failure
  FOR EACH ROW EXECUTE FUNCTION app.stripe_payout_failure_instant_guard();

CREATE FUNCTION app.payout_failure_bank_date(
  p_failed_on date, p_failed_at timestamptz, p_arrival date, p_bank_account uuid
) RETURNS date
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
           WHEN p_failed_at IS NULL THEN p_failed_on
           ELSE coalesce(
             (SELECT greatest(p_arrival, (p_failed_at AT TIME ZONE b.statement_timezone)::date)
                FROM app.bank_account b WHERE b.id = p_bank_account),
             p_failed_on)
         END
$$;
COMMENT ON FUNCTION app.payout_failure_bank_date(date, timestamptz, date, uuid) IS
  'T-0496 (0121, RQ-0263): the day a payout failed at the bank: the failure instant in the bank account''s statement zone, never before arrival; failed_on when the instant is unknown.';
REVOKE ALL ON FUNCTION app.payout_failure_bank_date(date, timestamptz, date, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.payout_failure_bank_date(date, timestamptz, date, uuid) TO lf_app;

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
  -- 0121 (T-0496): the failure's date at the line's bank, the one shared definition.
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
  RETURN NEW;
END
$$;
