-- 0095 — Security review 1 of T-0289 (ADR-0129, DL-1214, DL-1221..DL-1223): the requester's own
-- acknowledgement of a no-recipient security notice needs a recorded SoD exception.
-- Owner: packages/modules/email (acknowledgement), apps/api (route, SoD).
-- Numbering: 0095 locally (next free after the base's 0094); T-0283 may also take 0095, and the
-- lead renumbers at merge (nothing else refers to the number).
--
-- * SoD mirror: app.sod_step_known + security_notice.create, security_notice.acknowledge;
--   app.sod_rule_known + SOD_SECURITY_NOTICE_SELF_ACK (packages/shared/src/sod/rules.ts;
--   packages/db/src/sod.db.test.ts proves they agree). `security_notice.create` is the requester
--   of the change the notice reports, reported by the route as the notice's creator (ADR-0073).
--   Widened to a superset, as 0069, 0071 and 0077 did.
-- * app.security_notice_acknowledgement_guard (CREATE OR REPLACE, same trigger, every 0094 check
--   kept) is stricter:
--   - MAJOR-1: the change's requester is refused unless small-team mode is on (latest
--     app.sod_settings) AND an app.sod_exception row already records rule
--     SOD_SECURITY_NOTICE_SELF_ACK, step security_notice.acknowledge, this notice as subject and
--     this person as actor (as 0025's and 0071's small-team exceptions). The API writes that
--     exception before the insert, so the act is on the weekly SoD exception report.
--   - MINOR-1: a note holding 6 or more digits, alone or split by single spaces or hyphens (an
--     account, BSB or phone number), is refused: the note is shown to every reader of the list
--     (Auditor, API tokens with security_notices.read) and copied to the audit log, while account
--     numbers elsewhere are masked to 3 digits.
--   - MINOR-3: the acknowledger's role grant is read FOR SHARE, so a concurrent revoke waits for
--     the acknowledgement to commit (or the acknowledgement waits for the revoke and then fails).
--   Refusals stay 23514 with a named constraint.
-- Additive only; nothing is dropped or renamed.

CREATE OR REPLACE FUNCTION app.sod_step_known(step text) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT step IN ('bill.enter', 'bill.approve',
                  'credit_note.create', 'credit_note.approve',
                  'payment_batch.create', 'payment_batch.approve', 'payment_batch.release',
                  'net_pay_batch.create', 'net_pay_batch.release',
                  'bank_detail_change.request', 'bank_detail_change.verify',
                  'manual_journal.post', 'manual_journal.approve',
                  'posting_rule.author', 'posting_rule.activate',
                  'tax_code.author', 'tax_code.activate',
                  'period_reopen_request.request', 'period_reopen_request.approve',
                  -- 0069 (DL-0477, ADR-0072)
                  'invoice.create', 'invoice.approve', 'refund.create', 'refund.approve',
                  -- 0071 (T-0180, ADR-0079)
                  'remittance_change.request', 'remittance_change.approve',
                  -- 0077 (T-0189, ADR-0091)
                  'refund_resend.request', 'refund_resend.confirm',
                  -- this migration (T-0289, ADR-0129)
                  'security_notice.create', 'security_notice.acknowledge')
$$;

CREATE OR REPLACE FUNCTION app.sod_rule_known(rule text) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT rule IN ('SOD_BATCH_SELF_RELEASE', 'SOD_BATCH_SAME_RELEASER', 'SOD_BATCH_SELF_APPROVAL',
                  'SOD_NET_PAY_SELF_RELEASE', 'SOD_BANK_DETAIL_SELF_VERIFY',
                  'SOD_BILL_SELF_APPROVAL', 'SOD_JOURNAL_SELF_APPROVAL',
                  'SOD_RULE_SELF_ACTIVATION', 'SOD_TAX_CODE_SELF_ACTIVATION',
                  'SOD_PERIOD_REOPEN_SELF_APPROVAL', 'SOD_CREDIT_NOTE_SELF_APPROVAL',
                  -- 0069 (DL-0477, ADR-0072)
                  'SOD_INVOICE_SELF_APPROVAL', 'SOD_REFUND_SELF_APPROVAL',
                  -- 0071 (T-0180, ADR-0079)
                  'SOD_REMITTANCE_SELF_APPROVAL',
                  -- 0077 (T-0189, ADR-0091)
                  'SOD_REFUND_RESEND_SELF_CONFIRM',
                  -- this migration (T-0289, ADR-0129)
                  'SOD_SECURITY_NOTICE_SELF_ACK')
$$;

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
  IF NEW.note ~ '[0-9]([ -]?[0-9]){5,}' THEN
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
