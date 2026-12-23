/**
 * Adjustment notes issued as numbered, dated documents (T-0293, ADR-0140, RQ-0243,
 * DL-1495..DL-1499; design §3.8 row 4, UC-04, UC-11).
 *
 * A decreasing adjustment on a single-supply contract — cancellation (GP-044a/c), contract refund
 * (GP-044d), final-invoice price reduction (GP-045c) or decreasing variation (GP-057b) — already
 * returns the particulars of an adjustment note on its view. `issueAdjustmentNote` turns them into
 * an issued document:
 *
 * - the particulars are read from the source's own view (the code that built the posted figures),
 *   so the note equals what was posted; a source without a posted decrease is refused NO_DECREASE;
 * - serialised on the contract's advisory lock; a repeat for the same source returns the issued
 *   note (`replayed`) whatever date is asked; refusals and repeats burn no number;
 * - numbered from the credit-note series `ar_credit_note_document` (gapless row lock, shared with
 *   credit notes), dated on `issueDate` (default the source document date, never before it and
 *   never later than today in the company's report time zone — T-0414 M2, DL-1526);
 * - refused SUPPLIER_ABN_REQUIRED while the company has no ABN: the note must identify the
 *   supplier including its ABN (Determination F2022L01272 s 4(1)(b); T-0414 M3, DL-1527);
 * - stored on the immutable `app.adjustment_note` row and published as `ar.adjustment_note.issued`
 *   on the document outbox in the same transaction (the credit-note path, ADR-0140 R3).
 *
 * Nothing posts: the note documents a decrease the posting engine already recorded.
 */
import type { Database } from '@ledgerforce/db';
import { holdBasRecordingFence, nextNumber } from '@ledgerforce/ledger';
import { DomainError } from '@ledgerforce/shared';
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';
import { CREDIT_NOTE_NUMBER_SERIES } from './credit-notes.ts';
import type { DocumentOutbox } from './invoices.ts';
import { cancellationOf, contractRefundOf } from './single-supply-cancel.ts';
import { finalInvoiceOf, type FinalInvoiceAdjustmentNote } from './single-supply-final.ts';
import { variationOf } from './single-supply-variation.ts';

type Trx = Transaction<Database>;

export const ADJUSTMENT_NOTE_ISSUED = 'ar.adjustment_note.issued';
export const ADJUSTMENT_NOTE_SOURCES = [
  'single_supply_cancellation',
  'single_supply_refund',
  'single_supply_final_invoice',
  'single_supply_variation',
] as const;
export type AdjustmentNoteSource = (typeof ADJUSTMENT_NOTE_SOURCES)[number];

/** GST decrease at or under which an adjustment note is not required (s 29-80, RQ-0243). */
export const ADJUSTMENT_NOTE_THRESHOLD = '75.00';

export type AdjustmentNoteErrorCode =
  'INVALID_ADJUSTMENT_NOTE' | 'UNKNOWN_SOURCE' | 'NO_DECREASE' | 'SUPPLIER_ABN_REQUIRED';

export class AdjustmentNoteError extends DomainError {
  declare readonly code: AdjustmentNoteErrorCode;
}

const fail = (code: AdjustmentNoteErrorCode, message: string): never => {
  throw new AdjustmentNoteError(code, message);
};

export interface AdjustmentNoteView {
  readonly adjustmentNoteId: string;
  readonly adjustmentNoteNo: string;
  readonly replayed: boolean;
  readonly issueDate: string;
  readonly sourceType: AdjustmentNoteSource;
  /** The contract (cancellation, refund, final invoice) or the variation. */
  readonly sourceId: string;
  /** Date of the source document (cancellation, refund, final invoice or variation). */
  readonly sourceDate: string;
  readonly contractId: string;
  readonly contractReference: string;
  readonly partyId: string;
  /** The entry that posted the decrease. */
  readonly entryId: string;
  readonly reason: string;
  readonly decreaseNet: string;
  readonly decreaseTax: string;
  readonly decreaseGross: string;
  /** The earlier document the decrease adjusts. */
  readonly adjusts: string;
  /** GST decrease of $75 or less (s 29-80): the note is optional but may be issued. */
  readonly withinThreshold: boolean;
  readonly supplier: { readonly legalName: string; readonly abn: string | null };
  readonly customer: { readonly name: string; readonly abn: string | null };
  readonly issuedBy: string | null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isDate = (d: string) => {
  if (!DATE_RE.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
};
const numeric = (v: string) => Money.of(v, 'AUD').toNumericString();

interface Source {
  readonly contractId: string;
  readonly sourceDate: string;
  readonly entryId: string | null;
  readonly note: FinalInvoiceAdjustmentNote | null;
}

/** The contract a source belongs to, or null when the source does not exist in the company. */
async function contractOfSource(
  trx: Trx,
  companyId: string,
  type: AdjustmentNoteSource,
  id: string,
): Promise<string | null> {
  const table = {
    single_supply_cancellation: sql`app.single_supply_cancellation`,
    single_supply_refund: sql`app.single_supply_refund`,
    single_supply_final_invoice: sql`app.single_supply_finalisation`,
    single_supply_variation: sql`app.single_supply_variation`,
  }[type];
  const key = type === 'single_supply_variation' ? sql`id` : sql`contract_id`;
  const r = await sql<{ contract_id: string }>`
    SELECT contract_id::text FROM ${table}
     WHERE company_id = ${companyId}::uuid AND ${key} = ${id}::uuid`.execute(trx);
  return r.rows[0]?.contract_id ?? null;
}

/** The particulars of the posted decrease, from the source's own view. */
async function sourceOf(
  trx: Trx,
  companyId: string,
  type: AdjustmentNoteSource,
  id: string,
): Promise<Source> {
  switch (type) {
    case 'single_supply_cancellation': {
      const v = await cancellationOf(trx, companyId, id);
      return {
        contractId: id,
        sourceDate: v.cancelDate,
        entryId: v.entryId,
        note: v.adjustmentNote,
      };
    }
    case 'single_supply_refund': {
      const v = await contractRefundOf(trx, companyId, id);
      return {
        contractId: id,
        sourceDate: v.refundDate,
        entryId: v.entryId,
        note: v.adjustmentNote,
      };
    }
    case 'single_supply_final_invoice': {
      const v = await finalInvoiceOf(trx, companyId, id);
      return {
        contractId: id,
        sourceDate: v.issueDate,
        entryId: v.entryId,
        note: v.priceChange?.adjustmentNote ?? null,
      };
    }
    case 'single_supply_variation': {
      const v = await variationOf(trx, companyId, id);
      return {
        contractId: v.contractId,
        sourceDate: v.variationDate,
        entryId: v.entryId,
        note: v.adjustmentNote,
      };
    }
  }
}

/** Today (YYYY-MM-DD) in the current tenant's report time zone (`app.sod_report_timezone()`). */
export async function companyToday(trx: Trx): Promise<string> {
  const r = await sql<{ d: string }>`
    SELECT to_char(now() AT TIME ZONE app.sod_report_timezone(), 'YYYY-MM-DD') AS d`.execute(trx);
  return r.rows[0]?.d ?? '';
}

/** Issue the adjustment note for one posted decrease (ADR-0140 R1–R3). */
export async function issueAdjustmentNote(
  trx: Trx,
  c: {
    companyId: string;
    sourceType: AdjustmentNoteSource;
    sourceId: string;
    /**
     * YYYY-MM-DD, on or after the source document date and not later than today in the company's
     * report time zone; default the source document date.
     */
    issueDate?: string;
    issuedBy?: string;
  },
  deps: { outbox?: DocumentOutbox } = {},
): Promise<AdjustmentNoteView> {
  const companyId = c.companyId.toLowerCase();
  if (!(ADJUSTMENT_NOTE_SOURCES as readonly string[]).includes(c.sourceType)) {
    fail('INVALID_ADJUSTMENT_NOTE', `unknown source type ${String(c.sourceType)}`);
  }
  if (c.issueDate !== undefined && !isDate(c.issueDate)) {
    fail('INVALID_ADJUSTMENT_NOTE', 'the issue date is a valid YYYY-MM-DD date');
  }
  if (!UUID_RE.test(c.sourceId)) fail('UNKNOWN_SOURCE', `${c.sourceType} ${c.sourceId} not found`);
  const sourceId = c.sourceId.toLowerCase();
  const contractId = await contractOfSource(trx, companyId, c.sourceType, sourceId);
  if (contractId === null) return fail('UNKNOWN_SOURCE', `${c.sourceType} ${sourceId} not found`);
  // Same key as every other contract document: one writer per contract.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'lf.single-supply:' + contractId}, 0))`.execute(
    trx,
  );
  // A note decides "held" in a BAS preparation: none commits while a lodged BAS is being
  // recorded (T-0457 security M1, DL-1667).
  await holdBasRecordingFence(trx, companyId);
  const existing = await trx
    .selectFrom('app.adjustment_note')
    .select('id')
    .where('company_id', '=', companyId)
    .where('source_type', '=', c.sourceType)
    .where('source_id', '=', sourceId)
    .executeTakeFirst();
  if (existing) return adjustmentNoteOf(trx, companyId, existing.id, true);

  const s = await sourceOf(trx, companyId, c.sourceType, sourceId);
  if (s.note === null || s.entryId === null || !new Decimal(s.note.decreaseNet).gt(0)) {
    return fail(
      'NO_DECREASE',
      `${c.sourceType} ${sourceId} posted no decrease: no adjustment note`,
    );
  }
  const issueDate = c.issueDate ?? s.sourceDate;
  if (issueDate < s.sourceDate) {
    fail(
      'INVALID_ADJUSTMENT_NOTE',
      `the issue date ${issueDate} is before the source document date ${s.sourceDate}`,
    );
  }
  // T-0414 M2 (DL-1526): a note cannot be dated after the day it is issued.
  const today = await companyToday(trx);
  if (issueDate > today) {
    fail(
      'INVALID_ADJUSTMENT_NOTE',
      `the issue date ${issueDate} is later than today ${today} (company time zone)`,
    );
  }
  // T-0414 M3 (DL-1527): s 4(1)(b) requires the supplier's ABN on the note.
  const supplier = await trx
    .selectFrom('app.company')
    .select('abn')
    .where('id', '=', companyId)
    .executeTakeFirst();
  if (!supplier?.abn) {
    fail(
      'SUPPLIER_ABN_REQUIRED',
      'record the company ABN before issuing an adjustment note: the note must show the supplier ABN',
    );
  }
  const party = await sql<{ party_id: string }>`
    SELECT party_id::text FROM app.single_supply_contract
     WHERE company_id = ${companyId}::uuid AND id = ${s.contractId}::uuid`.execute(trx);
  const no = await nextNumber(trx, companyId, CREDIT_NOTE_NUMBER_SERIES);
  const row = await trx
    .insertInto('app.adjustment_note')
    .values({
      company_id: companyId,
      adjustment_note_no: no,
      issue_date: issueDate,
      source_type: c.sourceType,
      source_id: sourceId,
      source_date: s.sourceDate,
      contract_id: s.contractId,
      party_id: party.rows[0]?.party_id ?? '',
      entry_id: s.entryId,
      reason: s.note.reason,
      decrease_net: s.note.decreaseNet,
      decrease_tax: s.note.decreaseTax,
      decrease_gross: s.note.decreaseGross,
      adjusts: s.note.adjusts,
      issued_by: c.issuedBy ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const view = await adjustmentNoteOf(trx, companyId, row.id, false);
  await deps.outbox?.publish(trx, {
    companyId,
    topic: ADJUSTMENT_NOTE_ISSUED,
    aggregateType: 'adjustment_note',
    aggregateId: view.adjustmentNoteId,
    payload: {
      adjustmentNoteId: view.adjustmentNoteId,
      adjustmentNoteNo: view.adjustmentNoteNo,
      partyId: view.partyId,
      contractId: view.contractId,
      sourceType: view.sourceType,
      sourceId: view.sourceId,
      gross: view.decreaseGross,
    },
  });
  return view;
}

/** One issued adjustment note with the supplier and customer it names. */
export async function adjustmentNoteOf(
  trx: Trx,
  companyId: string,
  id: string,
  replayed = false,
): Promise<AdjustmentNoteView> {
  if (!UUID_RE.test(id)) return fail('UNKNOWN_SOURCE', `adjustment note ${id} not found`);
  const r = (
    await sql<{
      id: string;
      adjustment_note_no: string;
      issue_date: string;
      source_type: AdjustmentNoteSource;
      source_id: string;
      source_date: string;
      contract_id: string;
      reference: string;
      party_id: string;
      entry_id: string;
      reason: string;
      decrease_net: string;
      decrease_tax: string;
      decrease_gross: string;
      adjusts: string;
      issued_by: string | null;
      supplier: string;
      supplier_abn: string | null;
      customer: string;
      customer_abn: string | null;
    }>`
      SELECT n.id::text, n.adjustment_note_no, to_char(n.issue_date, 'YYYY-MM-DD') AS issue_date,
             n.source_type, n.source_id::text, to_char(n.source_date, 'YYYY-MM-DD') AS source_date,
             n.contract_id::text, k.reference, n.party_id::text, n.entry_id::text, n.reason,
             n.decrease_net::text, n.decrease_tax::text, n.decrease_gross::text, n.adjusts,
             n.issued_by::text, coalesce(co.legal_name, co.name) AS supplier,
             co.abn AS supplier_abn, p.legal_name AS customer, p.abn AS customer_abn
        FROM app.adjustment_note n
        JOIN app.single_supply_contract k ON k.tenant_id = n.tenant_id AND k.id = n.contract_id
        JOIN app.company co ON co.tenant_id = n.tenant_id AND co.id = n.company_id
        JOIN app.party p ON p.tenant_id = n.tenant_id AND p.id = n.party_id
       WHERE n.company_id = ${companyId}::uuid AND n.id = ${id}::uuid`.execute(trx)
  ).rows[0];
  if (!r) return fail('UNKNOWN_SOURCE', `adjustment note ${id} not found`);
  return {
    adjustmentNoteId: r.id,
    adjustmentNoteNo: r.adjustment_note_no,
    replayed,
    issueDate: r.issue_date,
    sourceType: r.source_type,
    sourceId: r.source_id,
    sourceDate: r.source_date,
    contractId: r.contract_id,
    contractReference: r.reference,
    partyId: r.party_id,
    entryId: r.entry_id,
    reason: r.reason,
    decreaseNet: numeric(r.decrease_net),
    decreaseTax: numeric(r.decrease_tax),
    decreaseGross: numeric(r.decrease_gross),
    adjusts: r.adjusts,
    withinThreshold: new Decimal(r.decrease_tax).lte(ADJUSTMENT_NOTE_THRESHOLD),
    supplier: { legalName: r.supplier, abn: r.supplier_abn },
    customer: { name: r.customer, abn: r.customer_abn },
    issuedBy: r.issued_by,
  };
}
