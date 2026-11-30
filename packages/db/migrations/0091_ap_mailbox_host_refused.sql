-- 0091 (built as 0090; moved to 0091 before merge because T-0266 took 0090) — Bills mailbox poll:
-- a destination-guard refusal is stored as host_not_allowed
-- (T-0251, ADR-0111 rule 3 and addendum, ADR-0117, DL-0998, DL-1015, DL-1070).
-- Owner: packages/modules/ap (inbox-mailbox.ts).
--
-- * The poller connects through the destination guard (mailbox-destination.ts). A stored host it
--   refuses outright — a non-public IP literal, localhost, or a port other than 993, possible for
--   rows saved while LF_MAILBOX_ALLOW_PRIVATE_HOSTS was on or before the API's host check — was
--   recorded as connect_failed (DL-0998 stop-gap). It now has its own state.
-- * The last_error CHECK (0074) cannot be widened: the runner refuses DROP CONSTRAINT, and a second
--   CHECK can only narrow. As with secret_rotation_failed_at (0086), the state is its own column:
--   host_refused_at is the time of the poll the guard refused; NULL otherwise. A poll records one
--   outcome, so it never coexists with a last_error class (CHECK). The read model shows it as the
--   class host_not_allowed.
-- * A name that resolves to a non-public address is NOT recorded here: it stays connect_failed,
--   the same answer as a name that does not resolve, so a tenant cannot probe internal names
--   (security review r13 F4, DL-1015).
-- * Existing rows all have host_refused_at NULL, so the CHECK holds; no backfill (FORCE RLS hides
--   the rows from the migrator, and the next poll records the refusal anyway).
-- * lf_app may UPDATE the column; it is not a secret column (the 0083 guard ignores it). The table
--   keeps its RLS ENABLE + FORCE and tenant_isolation policy (0074).
-- Forward-only and additive: a nullable column, a CHECK, a comment, a column grant.

ALTER TABLE app.bill_inbox_mailbox ADD COLUMN host_refused_at timestamptz;
ALTER TABLE app.bill_inbox_mailbox
  ADD CONSTRAINT bill_inbox_mailbox_host_refused_ck
    CHECK (host_refused_at IS NULL OR last_error IS NULL);
COMMENT ON COLUMN app.bill_inbox_mailbox.host_refused_at IS
  'When the last poll was refused by the mail destination guard (stored IP literal not public, localhost, or port not 993); shown as host_not_allowed. NULL after any other outcome. A name resolving to a private address is connect_failed instead (T-0251, ADR-0117).';
GRANT UPDATE (host_refused_at) ON app.bill_inbox_mailbox TO lf_app;
