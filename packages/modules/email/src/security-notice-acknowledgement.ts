/**
 * Acknowledging no-recipient security notices (T-0289, ADR-0129, RQ-0211). RED stub.
 */
import type { Database } from '@ledgerforce/db';
import type { Transaction } from 'kysely';
import type { SecurityNoticeKind } from './security-notice-email.ts';

type Trx = Transaction<Database>;

export interface SecurityNoticeAcknowledgement {
  readonly byUserId: string;
  readonly byName: string;
  readonly at: Date;
  readonly note: string;
}

export type SecurityNoticeAcknowledgeReason =
  | 'NOT_FOUND'
  | 'NOT_NO_RECIPIENT'
  | 'ALREADY_ACKNOWLEDGED'
  | 'REQUESTER'
  | 'NOT_ALLOWED'
  | 'INVALID_NOTE';

export class SecurityNoticeAcknowledgeRefused extends Error {
  readonly reason: SecurityNoticeAcknowledgeReason;
  constructor(reason: SecurityNoticeAcknowledgeReason) {
    super(`security notice acknowledgement refused: ${reason}`);
    this.reason = reason;
    this.name = 'SecurityNoticeAcknowledgeRefused';
  }
}

export function acknowledgeSecurityNotice(
  _trx: Trx,
  _r: { kind: SecurityNoticeKind; noticeId: string; acknowledgedBy: string; note: string },
): Promise<{ created: boolean; acknowledgement: SecurityNoticeAcknowledgement }> {
  return Promise.reject(new Error('not implemented'));
}

export function countUnacknowledgedNoRecipientSecurityNotices(_trx: Trx): Promise<number> {
  return Promise.reject(new Error('not implemented'));
}
