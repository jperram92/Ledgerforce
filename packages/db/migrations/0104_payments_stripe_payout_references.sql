-- 0104 — Stripe payout bank references (T-0130, RQ-0241, DL-1487, ADR-0138).
-- Owner: packages/connectors/stripe.
--
-- * app.stripe_payout gains the references a bank statement line of the payout may carry, both
--   nullable so existing rows stay valid (additive): statement_descriptor (the payout's
--   `statement_descriptor`, what Stripe shows on the bank statement) and trace_id (the bank's
--   trace / reference number, `trace_id.value` when Stripe has one). Bank matching (T-0060) uses
--   them with the payout id as exact-match references. Insert-only for lf_app as before (0060).
-- * Nothing dropped, renamed or relaxed; RLS and grants of 0060 cover the new columns.

ALTER TABLE app.stripe_payout
  ADD COLUMN statement_descriptor text CHECK (length(btrim(statement_descriptor)) BETWEEN 1 AND 100),
  ADD COLUMN trace_id             text CHECK (length(btrim(trace_id)) BETWEEN 1 AND 100);

COMMENT ON COLUMN app.stripe_payout.statement_descriptor IS
  'Stripe payout statement_descriptor (shown on the bank statement); a bank-match reference (T-0130).';
COMMENT ON COLUMN app.stripe_payout.trace_id IS
  'Bank trace / reference number of the payout (Stripe trace_id.value); a bank-match reference (T-0130).';
