-- 0094 locally (reserved number 0095 for round 17, row C; the gapless runner needs 0094 on this
-- branch because T-0289's 0094 is not merged yet; the lead renumbers at merge, DL-1206) —
-- credit_note_bas company setting (T-0283, ADR-0124, RQ-0212, DL-1200…DL-1204, golden GP-058).
-- Owner: packages/modules/tax (tax-settings.ts, credit-note-bas.ts).
--
-- * app.tax_settings.credit_note_bas: BAS presentation of sales adjustments, effective-dated with
--   the GST basis and BAS frequency (ADR-0071). `net` (default, GP-029) nets credit notes and
--   single-supply decreases into G1/1A; `ato_adjustment` makes the posting code a later-period
--   adjustment GST-ADJ on its base and GST collected lines (1B / 1A, GP-058). Existing rows take
--   the default `net`. Read at posting time, so a lodged period stays reproducible.
-- * The table is already tenant-owned with RLS ENABLE + FORCE, tenant_isolation and lf_app
--   SELECT/INSERT/UPDATE (0067); nothing changes there.
-- Forward-only and additive: one column with a default and a CHECK.

ALTER TABLE app.tax_settings
  ADD COLUMN credit_note_bas text NOT NULL DEFAULT 'net'
    CONSTRAINT tax_settings_credit_note_bas_chk CHECK (credit_note_bas IN ('net', 'ato_adjustment'));

COMMENT ON COLUMN app.tax_settings.credit_note_bas IS
  'BAS presentation of sales adjustments (ADR-0124): net (default, GP-029) or ato_adjustment (later-period adjustments coded GST-ADJ, GP-058).';
