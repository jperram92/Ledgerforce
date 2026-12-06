/**
 * Acknowledging no-recipient security notices (T-0289, ADR-0129, RQ-0211).
 *
 * A notice with nobody to receive it (0025, 0072) never resolves. The fallback check is a person
 * confirming the change another way (a phone call on a number held before the change). An Owner
 * or Finance Admin records how in app.security_notice_acknowledgement (migration 0094): one per
 * notice, append-only, with who and when from the database. The database refuses a notice that
 * had a recipient, someone who is not an active Owner or Finance Admin, and the person who asked
 * for the change (unless small-team mode is on AND an SoD exception SOD_SECURITY_NOTICE_SELF_ACK
 * for this notice and person is already recorded: migration 0096, security review 1 of T-0289);
 * those refusals arrive here as 23514 with a named constraint and are turned into
 * `SecurityNoticeAcknowledgeRefused`. A note may not hold an account or phone number (6 or more
 * digits in any script, split by up to three spaces, hyphens, dots or slashes; dates excepted:
 * `noteHoldsNumber`, mirrored by `app.note_holds_number` in migration 0098, T-0304): it is shown to
 * every reader of the list.
 * Runs as lf_app inside the caller's tenant transaction (RLS).
 */
import type { Database } from '@ledgerforce/db';
import { noteHoldsNumber } from '@ledgerforce/shared/guards';
import { sql, type Transaction } from 'kysely';
import type { SecurityNoticeKind } from './security-notice-email.ts';

type Trx = Transaction<Database>;

export const ACKNOWLEDGEMENT_NOTE_MIN = 10;
export const ACKNOWLEDGEMENT_NOTE_MAX = 1000;

export interface SecurityNoticeAcknowledgement {
  readonly byUserId: string;
  /** The acknowledger's display name. */
  readonly byName: string;
  readonly at: Date;
  /** How the change was confirmed, trimmed. */
  readonly note: string;
}

export type SecurityNoticeAcknowledgeReason =
  | 'NOT_FOUND'
  | 'NOT_NO_RECIPIENT'
  | 'ALREADY_ACKNOWLEDGED'
  | 'REQUESTER'
  | 'NOT_ALLOWED'
  | 'INVALID_NOTE'
  | 'NOTE_HAS_NUMBER';

export class SecurityNoticeAcknowledgeRefused extends Error {
  readonly reason: SecurityNoticeAcknowledgeReason;
  constructor(reason: SecurityNoticeAcknowledgeReason) {
    super(`security notice acknowledgement refused: ${reason}`);
    this.reason = reason;
    this.name = 'SecurityNoticeAcknowledgeRefused';
  }
}

const GUARD_REASONS: Record<string, SecurityNoticeAcknowledgeReason> = {
  security_notice_ack_no_recipient: 'NOT_NO_RECIPIENT',
  security_notice_ack_role: 'NOT_ALLOWED',
  security_notice_ack_requester: 'REQUESTER',
  security_notice_ack_note_number: 'NOTE_HAS_NUMBER',
};

const idColumn = (kind: SecurityNoticeKind) =>
  kind === 'remittance_account_changed' ? 'remittance_notice_id' : 'bank_detail_notice_id';

async function existing(
  trx: Trx,
  kind: SecurityNoticeKind,
  noticeId: string,
): Promise<SecurityNoticeAcknowledgement | null> {
  const row = await trx
    .selectFrom('app.security_notice_acknowledgement as a')
    .innerJoin('app.app_user as u', (j) =>
      j.onRef('u.tenant_id', '=', 'a.tenant_id').onRef('u.id', '=', 'a.acknowledged_by'),
    )
    .select(['a.acknowledged_by', 'u.display_name', 'a.acknowledged_at', 'a.note'])
    .where(`a.${idColumn(kind)}`, '=', noticeId)
    .executeTakeFirst();
  return row
    ? {
        byUserId: row.acknowledged_by,
        byName: row.display_name,
        at: new Date(row.acknowledged_at),
        note: row.note,
      }
    : null;
}

/**
 * Record how a no-recipient notice was confirmed. `created` is false when the same person already
 * recorded the same note (a replay); any other second acknowledgement is ALREADY_ACKNOWLEDGED.
 */
export async function acknowledgeSecurityNotice(
  trx: Trx,
  r: { kind: SecurityNoticeKind; noticeId: string; acknowledgedBy: string; note: string },
): Promise<{ created: boolean; acknowledgement: SecurityNoticeAcknowledgement }> {
  const note = r.note.trim();
  if (note.length < ACKNOWLEDGEMENT_NOTE_MIN || note.length > ACKNOWLEDGEMENT_NOTE_MAX)
    throw new SecurityNoticeAcknowledgeRefused('INVALID_NOTE');
  if (noteHoldsNumber(note)) throw new SecurityNoticeAcknowledgeRefused('NOTE_HAS_NUMBER');
  const table =
    r.kind === 'remittance_account_changed'
      ? sql`app.remittance_account_notice`
      : sql`app.bank_detail_change_notice`;
  const { rows } = await sql<{ status: string }>`
    SELECT status FROM ${table} WHERE id = ${r.noticeId} FOR SHARE`.execute(trx);
  if (!rows[0]) throw new SecurityNoticeAcknowledgeRefused('NOT_FOUND');
  if (rows[0].status !== 'no_recipient')
    throw new SecurityNoticeAcknowledgeRefused('NOT_NO_RECIPIENT');
  const replayOrRefuse = (a: SecurityNoticeAcknowledgement) => {
    if (a.byUserId === r.acknowledgedBy && a.note === note)
      return { created: false, acknowledgement: a };
    throw new SecurityNoticeAcknowledgeRefused('ALREADY_ACKNOWLEDGED');
  };
  const before = await existing(trx, r.kind, r.noticeId);
  if (before) return replayOrRefuse(before);
  const column = idColumn(r.kind);
  const inserted = await trx
    .insertInto('app.security_notice_acknowledgement')
    .values({
      notice_kind: r.kind,
      [column]: r.noticeId,
      note,
      acknowledged_by: r.acknowledgedBy,
    })
    .onConflict((oc) => oc.columns(['tenant_id', column]).doNothing())
    .returning('id')
    .executeTakeFirst()
    .catch((e: unknown) => {
      const err = e as { code?: string; constraint?: string };
      const reason = err.code === '23514' ? GUARD_REASONS[err.constraint ?? ''] : undefined;
      if (reason) throw new SecurityNoticeAcknowledgeRefused(reason);
      throw e;
    });
  const after = await existing(trx, r.kind, r.noticeId);
  if (!after) throw new Error('security notice acknowledgement not found after insert');
  // Lost a race with a concurrent acknowledgement: same rules as a replay.
  if (inserted === undefined) return replayOrRefuse(after);
  return { created: true, acknowledgement: after };
}

/**
 * How many of the tenant's no-recipient notices nobody has acknowledged yet (T-0289): shown with
 * the failing count on `GET /auth/me`. Index-backed (0094 partial indexes, UNIQUE per notice).
 */
export async function countUnacknowledgedNoRecipientSecurityNotices(trx: Trx): Promise<number> {
  const { rows } = await sql<{ n: number }>`
    SELECT ((SELECT count(*) FROM app.remittance_account_notice n
              WHERE n.status = 'no_recipient'
                AND NOT EXISTS (SELECT 1 FROM app.security_notice_acknowledgement a
                                 WHERE a.tenant_id = n.tenant_id AND a.remittance_notice_id = n.id))
          + (SELECT count(*) FROM app.bank_detail_change_notice n
              WHERE n.status = 'no_recipient'
                AND NOT EXISTS (SELECT 1 FROM app.security_notice_acknowledgement a
                                 WHERE a.tenant_id = n.tenant_id AND a.bank_detail_notice_id = n.id))
           )::int AS n`.execute(trx);
  return rows[0]?.n ?? 0;
}
