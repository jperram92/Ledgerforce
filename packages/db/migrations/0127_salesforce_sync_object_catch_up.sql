-- 0127 — Bounded Salesforce polls: catch-up flag per object (T-0519 part 2, ADR-0152 decision 3,
-- DL-1833). Owner: packages/connectors/salesforce (polling). Additive only. First numbered 0122,
-- then 0123 and 0126; renumbered 0127 after the working branch took 0123 to 0126 (T-0464, T-0516,
-- T-0518, T-0528; the runner allows no gaps). The coordinator settles the final number at the
-- merge. Not yet applied anywhere but test databases.
--
-- * app.salesforce_sync_object.catch_up: the last poll stopped at its page cap with more pages to
--   read. The object is due at once, and the next poll continues from the watermark itself
--   (no overlap window) when no change can still commit behind it — the watermark lies at least
--   the overlap before the start of the poll that read it (last_polled_at). Cleared when a poll
--   reads to the end.
-- The table already has RLS ENABLE + FORCE and its tenant_isolation policy (0050); lf_app's
-- column-level UPDATE grant is extended to the new column.

ALTER TABLE app.salesforce_sync_object ADD COLUMN catch_up boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN app.salesforce_sync_object.catch_up IS
  'The last poll stopped at its page cap; the next continues from the watermark (T-0519, ADR-0152).';
GRANT UPDATE (catch_up) ON app.salesforce_sync_object TO lf_app;
