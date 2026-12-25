/**
 * Changes to a lodged BAS period after lodgement (T-0465, RQ-0268, ADR-0140 A12). Scaffold for the
 * RED tests: the answers are not built yet.
 */
import type { Database } from '@ledgerforce/db';
import type { Transaction } from 'kysely';

export type LodgedChangeErrorCode =
  | 'NOTHING_TO_ANSWER'
  | 'ANSWER_FINAL'
  | 'REVISION_REQUIRED'
  | 'REVISION_BEFORE_CHANGE'
  | 'UNKNOWN_CHANGE'
  | 'INVALID_ANSWER';

export class LodgedChangeError extends Error {
  constructor(
    readonly code: LodgedChangeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LodgedChangeError';
  }
}

export interface AnswerLodgedPeriodChanges {
  readonly companyId: string;
  readonly lodgementId: string;
  readonly keys: readonly string[];
  readonly answer: 'included_later' | 'revised';
  readonly laterFrom?: string;
  readonly laterTo?: string;
  readonly statementId?: string;
  readonly reason: string;
  readonly answeredBy: string;
}

export function answerLodgedPeriodChanges(
  _trx: Transaction<Database>,
  _q: AnswerLodgedPeriodChanges,
): Promise<never> {
  return Promise.reject(new Error('T-0465: answers are not built yet'));
}
