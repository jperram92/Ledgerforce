-- 0099 — The acknowledgement-note number filter removes Unicode format characters and folds group
-- separators and digit forms (T-0315, security review of T-0300/T-0304 LOW-A, RQ-0216, DL-1285).
-- Owner: packages/modules/email (acknowledgement); the same check is
-- packages/shared/src/guards/note-number.ts (module and web). Reserved number 0100 for round 19,
-- row B; local number 0099 because the runner refuses gaps. The lead renumbers at merge (nothing
-- else refers to the number).
--
-- * app.note_holds_number(text): CREATE OR REPLACE with the same signature and contract (IMMUTABLE
--   STRICT PARALLEL SAFE, true when the note holds 6+ digits). The guard of 0098
--   (app.security_notice_acknowledgement_guard) calls it and is unchanged. Step 1 now folds
--   character by character (a character may become '' or several digits, which translate()
--   cannot do):
--     - removed: every Unicode format character (Cf), default-ignorable code point and enclosing
--       mark of Unicode 17 (30 ranges: bidi controls, LRM/RLM, ALM, zero-width characters, word
--       joiner, CGJ, variation selectors, Mongolian FVS, Hangul fillers, tags, keycap marks);
--     - every Unicode decimal digit to ASCII (the 0098 table, unchanged);
--     - superscript, subscript, circled, parenthesised, full-stop, comma and dingbat digit forms
--       to their digits ([first code point, value, count]; circled ten becomes '10');
--     - spaces, dashes, dots and slashes as in 0098;
--     - group separators (comma, underscore, U+066B, U+066C, U+060C, U+FF0C, U+FE50, U+FF3F,
--       apostrophe, U+2019) to ','.
--   Step 1b (new): a ',' directly between two digits becomes '.', so 12,345,678 and 0412_345_678
--   are numbers while "ext 204, 205" and "30/11/2026, 10.30 am" stay prose. Steps 2 and 3 (dates,
--   6+ digits) are the 0098 patterns, unchanged. The shared TypeScript function holds the same
--   tables; packages/modules/email/src/security-notice-acknowledgement.db.test.ts runs every
--   range, digit form, group separator and the shared case list through both.
-- * Stricter than 0098 only (more characters fold into digits or separators, or disappear); a note
--   stored before this migration is not re-checked (acknowledgements are append-only).
-- Additive only: a function body replaced with the same contract.

CREATE OR REPLACE FUNCTION app.note_holds_number(note text) RETURNS boolean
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
  removed(lo, hi) AS (
    VALUES (173, 173), (847, 847), (1160, 1161), (1536, 1541), (1564, 1564), (1757, 1757),
           (1807, 1807), (2192, 2193), (2274, 2274), (4447, 4448), (6068, 6069), (6155, 6159),
           (6846, 6846), (8203, 8207), (8234, 8238), (8288, 8303), (8413, 8416), (8418, 8420),
           (12644, 12644), (42608, 42610), (65024, 65039), (65279, 65279), (65440, 65440),
           (65520, 65531), (69821, 69821), (69837, 69837), (78896, 78911), (113824, 113827),
           (119155, 119162), (917504, 921599)
  ),
  form(first, val, n) AS (
    VALUES (178, 2, 2), (185, 1, 1), (8304, 0, 1), (8308, 4, 6), (8320, 0, 10), (9312, 1, 20),
           (9332, 1, 20), (9352, 1, 20), (9450, 0, 1), (9451, 11, 10), (9461, 1, 10), (9471, 0, 1),
           (10102, 1, 10), (10112, 1, 10), (10122, 1, 10), (12881, 21, 15), (12977, 36, 15),
           (127232, 0, 1), (127233, 0, 10), (127243, 0, 1), (127244, 0, 1)
  ),
  fold(cp, rep) AS (
              SELECT z + k, chr(48 + k) FROM zero, generate_series(0, 9) AS k
    UNION ALL SELECT first + k, (val + k)::text FROM form, generate_series(0, n - 1) AS k
    UNION ALL SELECT c, ' ' FROM unnest(ARRAY[9, 10, 11, 12, 13, 133, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288]) AS c
    UNION ALL SELECT c, '-' FROM unnest(ARRAY[8208, 8209, 8210, 8211, 8212, 8213, 8722, 65112, 65123, 65293]) AS c
    UNION ALL SELECT c, '.' FROM unnest(ARRAY[65294]) AS c
    UNION ALL SELECT c, '/' FROM unnest(ARRAY[65295, 8260, 8725]) AS c
    UNION ALL SELECT c, ',' FROM unnest(ARRAY[44, 95, 1643, 1644, 1548, 65292, 65104, 65343, 39, 8217]) AS c
    UNION ALL SELECT c, '' FROM removed, generate_series(lo, hi) AS c
  ),
  folded AS (
    SELECT coalesce(string_agg(coalesce(f.rep, t.ch), '' ORDER BY t.o), '') AS s
      FROM regexp_split_to_table(note, '') WITH ORDINALITY AS t(ch, o)
      LEFT JOIN fold f ON f.cp = ascii(t.ch)
  ),
  grouped AS (
    SELECT regexp_replace(s, '(?<=[0-9]),(?=[0-9])', '.', 'g') AS s FROM folded
  )
  SELECT regexp_replace(
           regexp_replace(s, '(?<![0-9][-/. ]{0,3})(?:19|20)[0-9]{2}([-/.])(?:0?[1-9]|1[0-2])\1(?:0?[1-9]|[12][0-9]|3[01])(?![-/. ]{0,3}[0-9])', 'x', 'g'),
           '(?<![0-9][-/. ]{0,3})(?:0?[1-9]|[12][0-9]|3[01])([-/.])(?:0?[1-9]|[12][0-9]|3[01])\1(?:(?:19|20)[0-9]{2}|[0-9]{2})(?![-/. ]{0,3}[0-9])', 'x', 'g')
         ~ '[0-9](?:[-/. ]{0,3}[0-9]){5,}'
    FROM grouped
$fn$;
COMMENT ON FUNCTION app.note_holds_number(text) IS
  'True when a note holds an account or phone number: 6+ digits (any script or digit form) split by up to 3 spaces, hyphens, dots or slashes, or by one group separator; format characters removed; dates excepted (T-0304 RQ-0214, T-0315 RQ-0216). Mirrors noteHoldsNumber in @ledgerforce/shared/guards.';
