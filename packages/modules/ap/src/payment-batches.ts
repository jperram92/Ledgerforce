/**
 * Supplier payment batches: build and release (T-0054, UC-06 steps 1–2, design §6.5 rule 1,
 * DL-0291). Nothing is posted here: the payments post (GP-009) on bank confirmation
 * (payment-confirmation.ts, T-0057, DL-0304); the ABA file is T-0056.
 *
 * createPaymentBatch takes every posted bill of the company due on or before `dueBy` with an open
 * AP amount that no live batch already pays, and makes one payment per bill at its open amount
 * to the supplier's verified active bank account. A supplier whose bank details are cooling off
 * (or missing) is excluded with the reason (app.party_payment_eligibility, T-0053) — the bill
 * stays due for a later batch. releasePaymentBatch records a release; the batch is released once
 * it has the required releases: two when its total is above the tenant's batch_two_releasers
 * threshold, else one. Creator ≠ releaser, distinct releasers and step-up are enforced by the
 * API (SoD engine, @RequireStepUp). Money is decimal strings; no floating point.
 *
 * Customer refunds (T-0055, UC-11, postings Q9, DL-0305): every requested `bank_batch` refund
 * dated on or before `dueBy` that no live batch pays is added the same way — to the customer's
 * verified active bank account, or excluded with the cooling-off / no-bank-details reason — in
 * app.payment_batch_refund (migration 0049). The batch total and payment count include refunds;
 * each refund posts its own GP-006 entry on confirmation (payment-confirmation.ts).
 */
import type { Database } from '@ledgerforce/db';
import { nextNumber } from '@ledgerforce/ledger';
import { paymentEligibility } from '@ledgerforce/parties';
import { Money } from '@ledgerforce/shared/money';
import { DEFAULT_SOD_SETTINGS } from '@ledgerforce/shared/sod';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';

type Trx = Transaction<Database>;

export const PAYMENT_BATCH_NUMBER_SERIES = 'ap_payment_batch_document';

export type PaymentBatchErrorCode =
  | 'INVALID_BATCH'
  | 'NOTHING_DUE'
  | 'NOT_RELEASABLE'
  | 'NOT_CONFIRMABLE'
  | 'NOT_CONFIRMED'
  | 'NOT_CANCELLABLE';

export class PaymentBatchError extends Error {
  readonly code: PaymentBatchErrorCode;
  constructor(code: PaymentBatchErrorCode, message: string) {
    super(message);
    this.name = 'PaymentBatchError';
    this.code = code;
  }
}

export type ExclusionReason = 'BANK_DETAILS_COOLING_OFF' | 'NO_VERIFIED_BANK_DETAILS';

export interface PaymentBatchView {
  readonly batchId: string;
  readonly batchNo: string;
  readonly status: 'draft' | 'partially_released' | 'released' | 'cancelled';
  readonly paymentDate: string;
  readonly accountId: string;
  readonly total: string;
  readonly paymentCount: number;
  readonly releasesRequired: 1 | 2;
  readonly releases: readonly { releasedBy: string | null; releasedAt: Date }[];
  readonly payments: readonly {
    billId: string;
    partyId: string;
    amount: string;
    bankAccountId: string;
  }[];
  readonly excluded: readonly {
    billId: string;
    partyId: string;
    amount: string;
    reason: ExclusionReason;
    payableFrom: Date | null;
  }[];
  /** Customer refunds paid in the batch (T-0055), after the bills. */
  readonly refunds: readonly {
    refundId: string;
    refundNo: string;
    partyId: string;
    amount: string;
    bankAccountId: string;
  }[];
  /** Requested refunds not paid in this batch, with the reason (cooling-off, Q9). */
  readonly excludedRefunds: readonly {
    refundId: string;
    refundNo: string;
    partyId: string;
    amount: string;
    reason: ExclusionReason;
    payableFrom: Date | null;
  }[];
  /**
   * Bills brought over at conversion (opening AP items, GP-037) paid in the batch, after the bills
   * and before the refunds, named by their old bill number (T-0124 AC-2, DL-1862).
   */
  readonly openingItems: readonly {
    openingItemId: string;
    documentNo: string;
    partyId: string;
    amount: string;
    bankAccountId: string;
  }[];
  /** Due opening AP items not paid in this batch, with the reason. */
  readonly excludedOpeningItems: readonly {
    openingItemId: string;
    documentNo: string;
    partyId: string;
    amount: string;
    reason: ExclusionReason;
    payableFrom: Date | null;
  }[];
  readonly createdBy: string | null;
  /** The bank's confirmation and its GP-009 entry (T-0057); null until confirmed. */
  readonly confirmation: {
    /** The GP-009 entry; null when the batch pays only customer refunds (no GP-009 entry). */
    readonly entryId: string | null;
    readonly confirmedOn: string;
    readonly bankReference: string | null;
    readonly confirmedBy: string | null;
    readonly confirmedAt: Date;
  } | null;
  /** Why and by whom the batch was cancelled (T-0241, ADR-0116); null unless cancelled. */
  readonly cancellation: PaymentBatchCancellation | null;
  /** Bank files (ABA) produced for the batch (migration 0089); once > 0 it is never cancelled. */
  readonly bankFileCount: number;
  readonly replayed: boolean;
}

export interface PaymentBatchCancellation {
  readonly reason: string;
  readonly statusBefore: 'draft' | 'partially_released';
  /** Releases recorded before the cancel; kept as history, never carried over. */
  readonly releaseCount: number;
  readonly cancelledBy: string | null;
  readonly cancelledAt: Date;
}

/** A cancellation reason: 1–500 characters after trimming (migration 0089 CHECK). */
export const CANCEL_REASON_MAX = 500;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const numeric = (d: Decimal | string) => Money.of(d, 'XXX').toNumericString();

/** The tenant's two-releaser threshold (latest SoD settings row, else the placeholder default). */
export async function twoReleaserThreshold(trx: Trx): Promise<string> {
  const r = await sql<{ t: string }>`
    SELECT batch_two_releasers_threshold::text AS t FROM app.sod_settings
     ORDER BY set_at DESC, id DESC LIMIT 1`.execute(trx);
  return r.rows[0]?.t ?? DEFAULT_SOD_SETTINGS.thresholds.batch_two_releasers;
}

/** One batch of the company with its payments, exclusions and releases. */
export async function getPaymentBatch(
  trx: Trx,
  companyId: string,
  batchId: string,
  replayed = false,
): Promise<PaymentBatchView> {
  const cid = companyId.toLowerCase();
  const b = await trx
    .selectFrom('app.payment_batch')
    .select([
      'id',
      'batch_no',
      'status',
      'account_id',
      'total',
      'payment_count',
      'created_by',
      sql<string>`to_char(payment_date, 'YYYY-MM-DD')`.as('payment_date'),
    ])
    .where('company_id', '=', cid)
    .where('id', '=', batchId.toLowerCase())
    .executeTakeFirst();
  if (!b)
    throw new PaymentBatchError(
      'INVALID_BATCH',
      `payment batch ${batchId} is not in company ${cid}`,
    );
  const items = await trx
    .selectFrom('app.payment_batch_item')
    .select(['bill_id', 'party_id', 'amount', 'bank_account_id', 'excluded_reason', 'payable_from'])
    .where('batch_id', '=', b.id)
    .orderBy('line_no')
    .execute();
  const refundItems = await trx
    .selectFrom('app.payment_batch_refund as i')
    .innerJoin('app.customer_refund as r', (j) =>
      j.onRef('r.tenant_id', '=', 'i.tenant_id').onRef('r.id', '=', 'i.refund_id'),
    )
    .select([
      'i.refund_id',
      'r.refund_no',
      'i.party_id',
      'i.amount',
      'i.bank_account_id',
      'i.excluded_reason',
      'i.payable_from',
    ])
    .where('i.batch_id', '=', b.id)
    .orderBy('i.line_no')
    .execute();
  const openingRows = await trx
    .selectFrom('app.payment_batch_opening_item as i')
    .innerJoin('app.opening_balance_item as o', (j) =>
      j.onRef('o.tenant_id', '=', 'i.tenant_id').onRef('o.id', '=', 'i.opening_item_id'),
    )
    .select([
      'i.opening_item_id',
      'o.document_no',
      'i.party_id',
      'i.amount',
      'i.bank_account_id',
      'i.excluded_reason',
      'i.payable_from',
    ])
    .where('i.batch_id', '=', b.id)
    .orderBy('i.line_no')
    .execute();
  const releases = await trx
    .selectFrom('app.payment_batch_release')
    .select(['released_by', 'released_at'])
    .where('batch_id', '=', b.id)
    .orderBy('released_at')
    .orderBy('id')
    .execute();
  const confirmation = await trx
    .selectFrom('app.payment_batch_confirmation')
    .select([
      'entry_id',
      'bank_reference',
      'confirmed_by',
      'confirmed_at',
      sql<string>`to_char(confirmed_on, 'YYYY-MM-DD')`.as('confirmed_on'),
    ])
    .where('batch_id', '=', b.id)
    .executeTakeFirst();
  const cancellation = await trx
    .selectFrom('app.payment_batch_cancellation')
    .select(['reason', 'status_before', 'release_count', 'cancelled_by', 'cancelled_at'])
    .where('batch_id', '=', b.id)
    .executeTakeFirst();
  const files = await trx
    .selectFrom('app.payment_batch_bank_file')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('batch_id', '=', b.id)
    .executeTakeFirstOrThrow();
  const threshold = await twoReleaserThreshold(trx);
  return {
    batchId: b.id,
    batchNo: b.batch_no,
    status: b.status,
    paymentDate: b.payment_date,
    accountId: b.account_id,
    total: numeric(b.total),
    paymentCount: b.payment_count,
    releasesRequired: new Decimal(b.total).gt(threshold) ? 2 : 1,
    releases: releases.map((r) => ({ releasedBy: r.released_by, releasedAt: r.released_at })),
    payments: items.flatMap((i) =>
      i.bank_account_id !== null && i.excluded_reason === null
        ? [
            {
              billId: i.bill_id,
              partyId: i.party_id,
              amount: numeric(i.amount),
              bankAccountId: i.bank_account_id,
            },
          ]
        : [],
    ),
    excluded: items.flatMap((i) =>
      i.excluded_reason !== null
        ? [
            {
              billId: i.bill_id,
              partyId: i.party_id,
              amount: numeric(i.amount),
              reason: i.excluded_reason,
              payableFrom: i.payable_from,
            },
          ]
        : [],
    ),
    refunds: refundItems.flatMap((i) =>
      i.bank_account_id !== null && i.excluded_reason === null
        ? [
            {
              refundId: i.refund_id,
              refundNo: i.refund_no,
              partyId: i.party_id,
              amount: numeric(i.amount),
              bankAccountId: i.bank_account_id,
            },
          ]
        : [],
    ),
    excludedRefunds: refundItems.flatMap((i) =>
      i.excluded_reason !== null
        ? [
            {
              refundId: i.refund_id,
              refundNo: i.refund_no,
              partyId: i.party_id,
              amount: numeric(i.amount),
              reason: i.excluded_reason,
              payableFrom: i.payable_from,
            },
          ]
        : [],
    ),
    openingItems: openingRows.flatMap((i) =>
      i.bank_account_id !== null && i.excluded_reason === null
        ? [
            {
              openingItemId: i.opening_item_id,
              documentNo: i.document_no,
              partyId: i.party_id,
              amount: numeric(i.amount),
              bankAccountId: i.bank_account_id,
            },
          ]
        : [],
    ),
    excludedOpeningItems: openingRows.flatMap((i) =>
      i.excluded_reason !== null
        ? [
            {
              openingItemId: i.opening_item_id,
              documentNo: i.document_no,
              partyId: i.party_id,
              amount: numeric(i.amount),
              reason: i.excluded_reason,
              payableFrom: i.payable_from,
            },
          ]
        : [],
    ),
    createdBy: b.created_by,
    confirmation: confirmation
      ? {
          // A refunds-only batch's row names a GP-006 entry (migration 0049); it has no GP-009.
          entryId: [...items, ...openingRows].some((i) => i.excluded_reason === null)
            ? confirmation.entry_id
            : null,
          confirmedOn: confirmation.confirmed_on,
          bankReference: confirmation.bank_reference,
          confirmedBy: confirmation.confirmed_by,
          confirmedAt: confirmation.confirmed_at,
        }
      : null,
    cancellation: cancellation
      ? {
          reason: cancellation.reason,
          statusBefore: cancellation.status_before,
          releaseCount: cancellation.release_count,
          cancelledBy: cancellation.cancelled_by,
          cancelledAt: cancellation.cancelled_at,
        }
      : null,
    bankFileCount: files.n,
    replayed,
  };
}

/** Build a payment batch from the bills due on or before `dueBy` (one transaction). */
export async function createPaymentBatch(
  trx: Trx,
  c: {
    companyId: string;
    /** Client-chosen uuid: the SoD subject; a replay returns the stored batch. */
    id: string;
    paymentDate: string;
    dueBy: string;
    /** The operating bank account the payments leave from (GL account, subtype bank). */
    accountId: string;
    createdBy?: string;
  },
): Promise<PaymentBatchView> {
  const companyId = c.companyId.toLowerCase();
  if (!UUID_RE.test(c.id)) throw new PaymentBatchError('INVALID_BATCH', 'the batch id is a uuid');
  const id = c.id.toLowerCase();
  // One batch build at a time per company, so a bill cannot land in two live batches.
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`ap-payment-batch:${companyId}`}))`.execute(
    trx,
  );
  const existing = await trx
    .selectFrom('app.payment_batch')
    .select('id')
    .where('company_id', '=', companyId)
    .where('id', '=', id)
    .executeTakeFirst();
  if (existing) return getPaymentBatch(trx, companyId, id, true);
  if (!DATE_RE.test(c.paymentDate) || !DATE_RE.test(c.dueBy)) {
    throw new PaymentBatchError('INVALID_BATCH', 'payment date and due-by date are YYYY-MM-DD');
  }
  const bank = await trx
    .selectFrom('app.account')
    .select(['subtype', 'status', 'postable'])
    .where('company_id', '=', companyId)
    .where('id', '=', c.accountId)
    .executeTakeFirst();
  if (!bank || bank.subtype !== 'bank' || bank.status !== 'active' || !bank.postable) {
    throw new PaymentBatchError('INVALID_BATCH', 'pay from an active postable bank account');
  }
  const company = await trx
    .selectFrom('app.company')
    .select('base_currency')
    .where('id', '=', companyId)
    .executeTakeFirstOrThrow();

  const due = (
    await sql<{ bill_id: string; party_id: string; open: string }>`
      SELECT b.id::text AS bill_id, b.party_id::text AS party_id, abs(s.open_amount)::text AS open
        FROM app.supplier_bill b
        JOIN app.subledger_entry s ON s.tenant_id = b.tenant_id AND s.entry_id = b.entry_id
                                  AND s.control_role = 'AP_CONTROL'
       WHERE b.company_id = ${companyId} AND b.status = 'posted'
         AND b.due_date <= ${c.dueBy}::date AND s.open_amount <> 0
         AND NOT EXISTS (
           SELECT 1 FROM app.payment_batch_item i
             JOIN app.payment_batch pb ON pb.tenant_id = i.tenant_id AND pb.id = i.batch_id
            WHERE i.tenant_id = b.tenant_id AND i.bill_id = b.id
              AND i.excluded_reason IS NULL AND pb.status <> 'cancelled')
       ORDER BY b.due_date, b.bill_no`.execute(trx)
  ).rows;
  // Bills brought over at conversion (T-0124 AC-2, DL-1862): `ap` credit items of the live opening
  // entry, in the base currency, still open, due by the date, that no live batch pays.
  const openingDue = await dueOpeningItems(trx, companyId, c.dueBy, company.base_currency);
  // Requested and approved (ADR-0074) bank refunds (T-0055) payable by the due-by date that no
  // live batch pays.
  const refundsDue = (
    await sql<{ refund_id: string; party_id: string; amount: string }>`
      SELECT r.id::text AS refund_id, r.party_id::text AS party_id, r.amount::text AS amount
        FROM app.customer_refund r
       WHERE r.company_id = ${companyId} AND r.status = 'requested' AND r.method = 'bank_batch'
         AND r.refund_date <= ${c.dueBy}::date
         AND EXISTS (
           SELECT 1 FROM app.customer_refund_approval a
            WHERE a.tenant_id = r.tenant_id AND a.refund_id = r.id)
         AND NOT EXISTS (
           SELECT 1 FROM app.payment_batch_refund i
             JOIN app.payment_batch pb ON pb.tenant_id = i.tenant_id AND pb.id = i.batch_id
            WHERE i.tenant_id = r.tenant_id AND i.refund_id = r.id
              AND i.excluded_reason IS NULL AND pb.status <> 'cancelled')
       ORDER BY r.refund_date, r.refund_no`.execute(trx)
  ).rows;
  const eligibility = new Map(
    (
      await paymentEligibility(trx, [
        ...new Set([
          ...due.map((d) => d.party_id),
          ...openingDue.map((o) => o.party_id),
          ...refundsDue.map((r) => r.party_id),
        ]),
      ])
    ).map((e) => [e.partyId, e]),
  );
  const payable = due.filter((d) => eligibility.get(d.party_id)?.eligible === true);
  const payableRefunds = refundsDue.filter((r) => eligibility.get(r.party_id)?.eligible === true);
  const payableOpening = openingDue.filter((o) => eligibility.get(o.party_id)?.eligible === true);
  if (payable.length + payableOpening.length + payableRefunds.length === 0) {
    throw new PaymentBatchError(
      'NOTHING_DUE',
      `nothing due by ${c.dueBy} can be paid now (${String(due.length + openingDue.length)} bills and ${String(refundsDue.length)} refunds due, all excluded or already in a batch)`,
    );
  }
  const total = [
    ...payable.map((d) => d.open),
    ...payableOpening.map((o) => o.open),
    ...payableRefunds.map((r) => r.amount),
  ].reduce((s, a) => s.plus(a), new Decimal(0));
  const batchNo = await nextNumber(trx, companyId, PAYMENT_BATCH_NUMBER_SERIES);
  await trx
    .insertInto('app.payment_batch')
    .values({
      id,
      company_id: companyId,
      batch_no: batchNo,
      payment_date: c.paymentDate,
      due_by: c.dueBy,
      account_id: c.accountId,
      currency: company.base_currency,
      total: numeric(total),
      payment_count: payable.length + payableOpening.length + payableRefunds.length,
      created_by: c.createdBy ?? null,
    })
    .execute();
  // Payments first, then exclusions, each in due order.
  const ordered = [...payable, ...due.filter((d) => !payable.includes(d))];
  if (ordered.length > 0) {
    await insertBillItems(trx, companyId, id, ordered, eligibility);
  }
  const orderedOpening = [
    ...payableOpening,
    ...openingDue.filter((o) => !payableOpening.includes(o)),
  ];
  if (orderedOpening.length > 0) {
    await trx
      .insertInto('app.payment_batch_opening_item')
      .values(
        orderedOpening.map((o, i) => {
          const e = eligibility.get(o.party_id);
          const ok = e?.eligible === true;
          return {
            company_id: companyId,
            batch_id: id,
            line_no: i + 1,
            opening_item_id: o.opening_item_id,
            party_id: o.party_id,
            amount: numeric(o.open),
            bank_account_id: ok ? (e.bankAccountId ?? null) : null,
            excluded_reason: ok ? null : (e?.reason ?? 'NO_VERIFIED_BANK_DETAILS'),
            payable_from: ok ? null : (e?.payableFrom ?? null),
          };
        }),
      )
      .execute();
  }
  const orderedRefunds = [
    ...payableRefunds,
    ...refundsDue.filter((r) => !payableRefunds.includes(r)),
  ];
  if (orderedRefunds.length > 0) {
    await trx
      .insertInto('app.payment_batch_refund')
      .values(
        orderedRefunds.map((r, i) => {
          const e = eligibility.get(r.party_id);
          const ok = e?.eligible === true;
          return {
            company_id: companyId,
            batch_id: id,
            line_no: i + 1,
            refund_id: r.refund_id,
            party_id: r.party_id,
            amount: numeric(r.amount),
            bank_account_id: ok ? (e.bankAccountId ?? null) : null,
            excluded_reason: ok ? null : (e?.reason ?? 'NO_VERIFIED_BANK_DETAILS'),
            payable_from: ok ? null : (e?.payableFrom ?? null),
          };
        }),
      )
      .execute();
  }
  return getPaymentBatch(trx, companyId, id);
}

/**
 * Due opening AP items (GP-037) that can still be paid: kind `ap`, a credit (money we owe), on the
 * company's live (posted) opening entry, in the base currency, with an open credit, due by `dueBy`
 * and in no live batch; oldest due first (T-0124 AC-2, DL-1862).
 */
export async function dueOpeningItems(
  trx: Trx,
  companyId: string,
  dueBy: string,
  baseCurrency: string,
): Promise<
  {
    opening_item_id: string;
    party_id: string;
    document_no: string;
    due_date: string;
    open: string;
  }[]
> {
  return (
    await sql<{
      opening_item_id: string;
      party_id: string;
      document_no: string;
      due_date: string;
      open: string;
    }>`
      SELECT i.id::text AS opening_item_id, i.party_id::text AS party_id, i.document_no,
             to_char(i.due_date, 'YYYY-MM-DD') AS due_date, abs(s.open_amount)::text AS open
        FROM app.opening_balance_item i
        JOIN app.opening_balance o ON o.tenant_id = i.tenant_id AND o.id = i.opening_balance_id
        JOIN app.journal_entry e ON e.tenant_id = o.tenant_id AND e.id = o.entry_id
                                AND e.status = 'posted'
        JOIN app.subledger_entry s ON s.tenant_id = i.tenant_id AND s.entry_id = o.entry_id
                                  AND s.line_no = i.line_no AND s.control_role = 'AP_CONTROL'
       WHERE i.company_id = ${companyId} AND i.kind = 'ap' AND i.amount < 0
         AND s.currency = ${baseCurrency} AND s.open_amount < 0
         AND i.due_date <= ${dueBy}::date
         AND NOT EXISTS (
           SELECT 1 FROM app.payment_batch_opening_item bi
             JOIN app.payment_batch pb ON pb.tenant_id = bi.tenant_id AND pb.id = bi.batch_id
            WHERE bi.tenant_id = i.tenant_id AND bi.opening_item_id = i.id
              AND bi.excluded_reason IS NULL AND pb.status <> 'cancelled')
       ORDER BY i.due_date, i.document_no`.execute(trx)
  ).rows;
}

async function insertBillItems(
  trx: Trx,
  companyId: string,
  id: string,
  ordered: readonly { bill_id: string; party_id: string; open: string }[],
  eligibility: ReadonlyMap<string, Awaited<ReturnType<typeof paymentEligibility>>[number]>,
): Promise<void> {
  await trx
    .insertInto('app.payment_batch_item')
    .values(
      ordered.map((d, i) => {
        const e = eligibility.get(d.party_id);
        const ok = e?.eligible === true;
        return {
          company_id: companyId,
          batch_id: id,
          line_no: i + 1,
          bill_id: d.bill_id,
          party_id: d.party_id,
          amount: numeric(d.open),
          bank_account_id: ok ? (e.bankAccountId ?? null) : null,
          excluded_reason: ok ? null : (e?.reason ?? 'NO_VERIFIED_BANK_DETAILS'),
          payable_from: ok ? null : (e?.payableFrom ?? null),
        };
      }),
    )
    .execute();
}

/** Record a release; the batch is released once it has the releases its total requires. */
export async function releasePaymentBatch(
  trx: Trx,
  c: { companyId: string; batchId: string; releasedBy?: string },
): Promise<PaymentBatchView> {
  const companyId = c.companyId.toLowerCase();
  const batchId = c.batchId.toLowerCase();
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`ap-payment-batch-release:${batchId}`}))`.execute(
    trx,
  );
  const before = await getPaymentBatch(trx, companyId, batchId);
  if (before.status !== 'draft' && before.status !== 'partially_released') {
    throw new PaymentBatchError(
      'NOT_RELEASABLE',
      `payment batch ${before.batchNo} is ${before.status}; only draft or partially released batches can be released`,
    );
  }
  await trx
    .insertInto('app.payment_batch_release')
    .values({ company_id: companyId, batch_id: batchId, released_by: c.releasedBy ?? null })
    .execute();
  const status =
    before.releases.length + 1 >= before.releasesRequired ? 'released' : 'partially_released';
  if (status !== before.status) {
    await trx
      .updateTable('app.payment_batch')
      .set({ status, updated_at: sql`clock_timestamp()` })
      .where('company_id', '=', companyId)
      .where('id', '=', batchId)
      .execute();
  }
  return getPaymentBatch(trx, companyId, batchId);
}

/**
 * Cancel a draft or partially released batch (T-0241, ADR-0116, RQ-0198). Its bills and refunds
 * are then taken by the next batch (no live batch pays them) and a requested bank refund it held
 * can be cancelled (T-0207). Releases already recorded stay as history. Refused NOT_CANCELLABLE,
 * with nothing written, once the batch is released or confirmed, or when a bank file, a posted
 * payment or a paid refund is recorded for it (review r13 I4; migration 0089 guards the same in
 * the database). A cancelled batch replays the stored cancellation. Same lock as the release, and
 * the batch row FOR UPDATE, so a release and a cancel of one batch never interleave.
 */
export async function cancelPaymentBatch(
  trx: Trx,
  c: { companyId: string; batchId: string; reason: string; cancelledBy?: string },
): Promise<PaymentBatchView> {
  const companyId = c.companyId.toLowerCase();
  if (!UUID_RE.test(c.batchId))
    throw new PaymentBatchError('INVALID_BATCH', 'the batch id is a uuid');
  const batchId = c.batchId.toLowerCase();
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`ap-payment-batch-release:${batchId}`}))`.execute(
    trx,
  );
  const row = await trx
    .selectFrom('app.payment_batch')
    .select(['id', 'status'])
    .where('company_id', '=', companyId)
    .where('id', '=', batchId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) {
    throw new PaymentBatchError(
      'INVALID_BATCH',
      `payment batch ${batchId} is not in company ${companyId}`,
    );
  }
  const before = await getPaymentBatch(trx, companyId, batchId);
  if (before.status === 'cancelled') return { ...before, replayed: true };
  const reason = typeof c.reason === 'string' ? c.reason.trim() : '';
  if (reason.length === 0 || reason.length > CANCEL_REASON_MAX) {
    throw new PaymentBatchError(
      'INVALID_BATCH',
      `a cancellation needs a reason of 1 to ${String(CANCEL_REASON_MAX)} characters`,
    );
  }
  if (before.status !== 'draft' && before.status !== 'partially_released') {
    throw new PaymentBatchError(
      'NOT_CANCELLABLE',
      `payment batch ${before.batchNo} is ${before.confirmation ? 'confirmed by the bank' : 'released to the bank'}; only a draft or partially released batch can be cancelled`,
    );
  }
  const out = (
    await sql<{ why: string | null }>`
      SELECT app.payment_batch_money_out(tenant_id, company_id, id) AS why
        FROM app.payment_batch WHERE id = ${batchId}::uuid`.execute(trx)
  ).rows[0]?.why;
  if (out) {
    throw new PaymentBatchError(
      'NOT_CANCELLABLE',
      `payment batch ${before.batchNo} ${out} and cannot be cancelled`,
    );
  }
  await trx
    .insertInto('app.payment_batch_cancellation')
    .values({
      company_id: companyId,
      batch_id: batchId,
      reason,
      status_before: before.status,
      release_count: before.releases.length,
      cancelled_by: c.cancelledBy ?? null,
    })
    .execute();
  await trx
    .updateTable('app.payment_batch')
    .set({ status: 'cancelled', updated_at: sql`clock_timestamp()` })
    .where('company_id', '=', companyId)
    .where('id', '=', batchId)
    .execute();
  return getPaymentBatch(trx, companyId, batchId);
}
