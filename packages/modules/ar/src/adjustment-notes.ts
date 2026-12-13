/** Adjustment notes (T-0293, ADR-0140) — RED skeleton: types only, behaviour not built yet. */
import type { Database } from '@ledgerforce/db';
import type { Transaction } from 'kysely';
import type { DocumentOutbox } from './invoices.ts';

type Trx = Transaction<Database>;

export const ADJUSTMENT_NOTE_ISSUED = 'ar.adjustment_note.issued';
export type AdjustmentNoteSource =
  | 'single_supply_cancellation'
  | 'single_supply_refund'
  | 'single_supply_final_invoice'
  | 'single_supply_variation';

export interface AdjustmentNoteView {
  readonly adjustmentNoteId: string;
  readonly adjustmentNoteNo: string;
  readonly replayed: boolean;
  readonly issueDate: string;
  readonly sourceType: AdjustmentNoteSource;
  readonly sourceId: string;
  readonly sourceDate: string;
  readonly contractId: string;
  readonly partyId: string;
  readonly entryId: string;
  readonly reason: string;
  readonly decreaseNet: string;
  readonly decreaseTax: string;
  readonly decreaseGross: string;
  readonly adjusts: string;
  readonly withinThreshold: boolean;
  readonly supplier: { readonly legalName: string; readonly abn: string | null };
  readonly customer: { readonly name: string; readonly abn: string | null };
}

export async function issueAdjustmentNote(
  _trx: Trx,
  _c: { companyId: string; sourceType: AdjustmentNoteSource; sourceId: string; issueDate?: string; issuedBy?: string },
  _deps: { outbox?: DocumentOutbox } = {},
): Promise<AdjustmentNoteView> {
  throw new Error('T-0293: issueAdjustmentNote is not built yet');
}

export async function adjustmentNoteOf(_trx: Trx, _companyId: string, _id: string): Promise<AdjustmentNoteView> {
  throw new Error('T-0293: adjustmentNoteOf is not built yet');
}
