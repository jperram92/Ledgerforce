-- 0098 — The acknowledgement-note number filter folds Unicode digits and separators and lets dates
-- through (T-0304, security re-review 2 of T-0289 LOW-2, RQ-0214 Q2, DL-1263).
-- Owner: packages/modules/email (acknowledgement); the same check is
-- packages/shared/src/guards/note-number.ts (module and web). Reserved number 0098 for round 18,
-- row C; the lead may renumber at merge (nothing else refers to the number).
--
-- * app.note_holds_number(text): IMMUTABLE. Step 1 folds every Unicode decimal digit (77 runs of
--   ten, zero code points below, Unicode 17) to ASCII, Unicode spaces and line breaks to a space,
--   dashes and the minus sign to '-', fullwidth full stop to '.', fullwidth, fraction and division
--   slashes to '/', and removes soft hyphens and zero-width characters (translate(): characters
--   with no counterpart are removed). Step 2 replaces ISO (19xx/20xx-M-D) and D/M/YY(YY) dates that
--   no more digits touch with 'x'. Step 3: six or more digits joined by up to three spaces,
--   hyphens, dots or slashes are a number. The shared TypeScript function holds the same tables
--   and patterns; packages/modules/email/src/security-notice-acknowledgement.db.test.ts runs one
--   case list through both.
-- * app.security_notice_acknowledgement_guard: CREATE OR REPLACE of the 0096 body with only the
--   note test changed (from '[0-9]([ -]?[0-9]){5,}' to app.note_holds_number); every other check,
--   the trigger and the refusal (23514 security_notice_ack_note_number) are unchanged. Stricter
--   than 0096 for numbers split by dots, slashes or several spaces and for non-ASCII digits; looser
--   only for dates (ISO dates were refused before).
-- Additive only: one new function and a function body replaced with the same contract.

CREATE FUNCTION app.note_holds_number(note text) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $fn$
  WITH zero(z) AS (
    SELECT unnest(ARRAY[
    48, 1632, 1776, 1984, 2406, 2534, 2662, 2790, 2918, 3046, 3174, 3302, 3430, 3558, 3664, 3792,
    3872, 4160, 4240, 6112, 6160, 6470, 6608, 6784, 6800, 6992, 7088, 7232, 7248, 42528, 43216,
    43264, 43472, 43504, 43600, 44016, 65296, 66720, 68912, 68928, 69734, 69872, 69942, 70096,
    70384, 70736, 70864, 71248, 71360, 71376, 71386, 71472, 71904, 72016, 72688, 72784, 73040,
    73120, 73184, 73552, 90416, 92768, 92864, 93008, 93552, 118000, 120782, 120792, 120802,
    120812, 120822, 123200, 123632, 124144, 124401, 125264, 130032
    ]::int[])
  ),
  digits AS (
    SELECT string_agg(chr(z + k), '' ORDER BY z, k) AS f,
           string_agg(chr(48 + k), '' ORDER BY z, k) AS t
      FROM zero, generate_series(0, 9) AS k
  ),
  marks AS (
    SELECT (SELECT string_agg(chr(c), '' ORDER BY o) FROM unnest(ARRAY[9, 10, 11, 12, 13, 133, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288]) WITH ORDINALITY AS s(c, o)) AS spaces,
           (SELECT string_agg(chr(c), '' ORDER BY o) FROM unnest(ARRAY[8208, 8209, 8210, 8211, 8212, 8213, 8722, 65112, 65123, 65293]) WITH ORDINALITY AS s(c, o)) AS dashes,
           (SELECT string_agg(chr(c), '' ORDER BY o) FROM unnest(ARRAY[65294]) WITH ORDINALITY AS s(c, o)) AS dots,
           (SELECT string_agg(chr(c), '' ORDER BY o) FROM unnest(ARRAY[65295, 8260, 8725]) WITH ORDINALITY AS s(c, o)) AS slashes,
           (SELECT string_agg(chr(c), '' ORDER BY o) FROM unnest(ARRAY[173, 8203, 8204, 8205, 8288, 65279]) WITH ORDINALITY AS s(c, o)) AS invisibles
  ),
  folded AS (
    SELECT translate(note,
                     d.f || m.spaces || m.dashes || m.dots || m.slashes || m.invisibles,
                     d.t || repeat(' ', length(m.spaces)) || repeat('-', length(m.dashes))
                         || repeat('.', length(m.dots)) || repeat('/', length(m.slashes))) AS s
      FROM digits d, marks m
  )
  SELECT regexp_replace(
           regexp_replace(s, '(?<![0-9][-/. ]{0,3})(?:19|20)[0-9]{2}([-/.])(?:0?[1-9]|1[0-2])\1(?:0?[1-9]|[12][0-9]|3[01])(?![-/. ]{0,3}[0-9])', 'x', 'g'),
           '(?<![0-9][-/. ]{0,3})(?:0?[1-9]|[12][0-9]|3[01])([-/.])(?:0?[1-9]|[12][0-9]|3[01])\1(?:(?:19|20)[0-9]{2}|[0-9]{2})(?![-/. ]{0,3}[0-9])', 'x', 'g')
         ~ '[0-9](?:[-/. ]{0,3}[0-9]){5,}'
    FROM folded
$fn$;
COMMENT ON FUNCTION app.note_holds_number(text) IS
  'True when a note holds an account or phone number: 6+ digits (any script) split by up to 3 spaces, hyphens, dots or slashes; dates excepted (T-0304, RQ-0214). Mirrors noteHoldsNumber in @ledgerforce/shared/guards.';
GRANT EXECUTE ON FUNCTION app.note_holds_number(text) TO lf_app;

CREATE OR REPLACE FUNCTION app.security_notice_acknowledgement_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  notice_status text;
  requester     uuid;
  notice_id     uuid;
  small_team    boolean;
BEGIN
  IF NOT app.sod_is_superuser() THEN
    NEW.acknowledged_at := clock_timestamp();
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RETURN NEW; -- another tenant's row (or no tenant): RLS decides, as 0077/0080
  END IF;
  IF NEW.notice_kind = 'remittance_account_changed' THEN
    notice_id := NEW.remittance_notice_id;
    SELECT n.status, c.requested_by INTO notice_status, requester
      FROM app.remittance_account_notice n
      JOIN app.remittance_account_change c ON c.tenant_id = n.tenant_id AND c.id = n.change_id
     WHERE n.tenant_id = NEW.tenant_id AND n.id = NEW.remittance_notice_id
       FOR SHARE OF n;
  ELSE
    notice_id := NEW.bank_detail_notice_id;
    SELECT n.status, c.requested_by INTO notice_status, requester
      FROM app.bank_detail_change_notice n
      JOIN app.bank_detail_change c ON c.tenant_id = n.tenant_id AND c.id = n.change_id
     WHERE n.tenant_id = NEW.tenant_id AND n.id = NEW.bank_detail_notice_id
       FOR SHARE OF n;
  END IF;
  IF notice_status IS DISTINCT FROM 'no_recipient' THEN
    RAISE EXCEPTION 'only a security notice that had nobody to receive it can be acknowledged'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'security_notice_ack_no_recipient';
  END IF;
  IF app.note_holds_number(NEW.note) THEN  -- 0098: was NEW.note ~ '[0-9]([ -]?[0-9]){5,}'
    RAISE EXCEPTION 'an acknowledgement note may not hold an account or phone number'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'security_notice_ack_note_number';
  END IF;
  PERFORM 1
     FROM app.user_role r
     JOIN app.app_user u ON u.tenant_id = r.tenant_id AND u.id = r.user_id
    WHERE r.tenant_id = NEW.tenant_id AND r.user_id = NEW.acknowledged_by
      AND r.revoked_at IS NULL AND u.status = 'active'
      AND r.role IN ('owner', 'finance_admin')
      FOR SHARE OF r;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'user % is not an active Owner or Finance Admin', NEW.acknowledged_by
      USING ERRCODE = 'check_violation', CONSTRAINT = 'security_notice_ack_role';
  END IF;
  IF NEW.acknowledged_by = requester THEN
    SELECT s.small_team_mode INTO small_team
      FROM app.sod_settings s
     WHERE s.tenant_id = NEW.tenant_id
     ORDER BY s.set_at DESC, s.id DESC
     LIMIT 1;
    IF NOT (coalesce(small_team, false) AND EXISTS (
              SELECT 1 FROM app.sod_exception e
               WHERE e.tenant_id = NEW.tenant_id AND e.rule = 'SOD_SECURITY_NOTICE_SELF_ACK'
                 AND e.step = 'security_notice.acknowledge'
                 AND e.subject_type = 'security_notice' AND e.subject_id = notice_id::text
                 AND e.actor_user_id = NEW.acknowledged_by)) THEN
      RAISE EXCEPTION 'the requester of a change cannot acknowledge its security notice without a recorded small-team exception'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'security_notice_ack_requester';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
