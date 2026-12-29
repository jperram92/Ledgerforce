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
  | 'NOT_CANCELLABLE'
  /** A create's `seen` list no longer matches what can be paid (DL-1854); see `changes`. */
  | 'PROPOSAL_CHANGED';

export class PaymentBatchError extends Error {
  readonly code: PaymentBatchErrorCode;
  /** PROPOSAL_CHANGED: each seen item that changed. */
  readonly changes: readonly ProposalChange[];
  constructor(
    code: PaymentBatchErrorCode,
    message: string,
    changes: readonly ProposalChange[] = [],
  ) {
    super(message);
    this.name = 'PaymentBatchError';
    this.code = code;
    this.changes = changes;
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
const AMOUNT_RE = /^\d{1,15}(\.\d{1,4})?$/;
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
    /**
     * What the person saw in the proposal (DL-1854). When given, only these are paid, each at the
     * amount seen; one no longer payable or with another amount refuses the create
     * (PROPOSAL_CHANGED, naming each). Bank-detail exclusions are still recorded.
     */
    seen?: {
      bills?: readonly { billId: string; amount: string }[];
      openingItems?: readonly { openingItemId: string; amount: string }[];
      refunds?: readonly { refundId: string; amount: string }[];
    };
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

  // The one payable rule (ADR-0153 point 2): the same candidates as the proposal. A bill, old bill
  // or refund is taken when it is due and payable, or due and held back only by its bank details
  // (then recorded as an exclusion with the reason, as before).
  const cand = await candidates(trx, companyId, c.dueBy, company.base_currency, false);
  const takes = (x: Candidate) =>
    x.reason === null ||
    x.reason === 'NO_VERIFIED_BANK_DETAILS' ||
    x.reason === 'BANK_DETAILS_COOLING_OFF';
  const pick = (kind: Candidate['kind']) => cand.rows.filter((x) => x.kind === kind && takes(x));
  const due = pick('bill').map((x) => ({ bill_id: x.id, party_id: x.partyId, open: x.amount }));
  const openingDue = pick('opening').map((x) => ({
    opening_item_id: x.id,
    party_id: x.partyId,
    open: x.amount,
  }));
  const refundsDue = pick('refund').map((x) => ({
    refund_id: x.id,
    party_id: x.partyId,
    amount: x.amount,
  }));
  const eligibility = cand.eligibility;
  const isPayable = (party: string) => eligibility.get(party)?.eligible === true;
  let payable = due.filter((d) => isPayable(d.party_id));
  let payableRefunds = refundsDue.filter((r) => isPayable(r.party_id));
  let payableOpening = openingDue.filter((o) => isPayable(o.party_id));
  if (c.seen) {
    // DL-1854: only what the person saw is paid, and only at the amount they saw.
    const seenList: { kind: Candidate['kind']; id: string; amount: string }[] = [
      ...(c.seen.bills ?? []).map((x) => ({
        kind: 'bill' as const,
        id: x.billId,
        amount: x.amount,
      })),
      ...(c.seen.openingItems ?? []).map((x) => ({
        kind: 'opening' as const,
        id: x.openingItemId,
        amount: x.amount,
      })),
      ...(c.seen.refunds ?? []).map((x) => ({
        kind: 'refund' as const,
        id: x.refundId,
        amount: x.amount,
      })),
    ];
    const changes: ProposalChange[] = [];
    for (const x of seenList) {
      if (!UUID_RE.test(x.id) || !AMOUNT_RE.test(x.amount)) {
        throw new PaymentBatchError('INVALID_BATCH', 'each seen item is a uuid and an amount');
      }
      const now = cand.rows.find((r) => r.kind === x.kind && r.id === x.id.toLowerCase());
      const label = !now
        ? x.id
        : now.number && now.supplierRef
          ? `${now.number} (${now.supplierRef})`
          : (now.number ?? now.supplierRef ?? now.id);
      if (!now || now.reason !== null) {
        changes.push({
          kind: x.kind,
          id: x.id.toLowerCase(),
          label,
          change: 'NOT_PAYABLE',
          reason: now?.reason ?? 'NOT_FOUND',
          amount: now?.amount ?? null,
        });
      } else if (!new Decimal(now.amount).eq(x.amount)) {
        changes.push({
          kind: x.kind,
          id: now.id,
          label,
          change: 'AMOUNT_CHANGED',
          reason: null,
          amount: now.amount,
        });
      }
    }
    if (changes.length > 0) {
      throw new PaymentBatchError(
        'PROPOSAL_CHANGED',
        `the bills changed since they were shown: ${changes
          .map((x) =>
            x.change === 'AMOUNT_CHANGED'
              ? `${x.label} is now ${x.amount ?? ''}`
              : `${x.label} cannot be paid now (${x.reason ?? ''})`,
          )
          .join('; ')}`,
        changes,
      );
    }
    const seenIds = new Set(seenList.map((x) => `${x.kind}:${x.id.toLowerCase()}`));
    payable = payable.filter((d) => seenIds.has(`bill:${d.bill_id}`));
    payableOpening = payableOpening.filter((o) => seenIds.has(`opening:${o.opening_item_id}`));
    payableRefunds = payableRefunds.filter((r) => seenIds.has(`refund:${r.refund_id}`));
  }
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
  const ordered = [...payable, ...due.filter((d) => !isPayable(d.party_id))];
  if (ordered.length > 0) {
    await insertBillItems(trx, companyId, id, ordered, eligibility);
  }
  const orderedOpening = [...payableOpening, ...openingDue.filter((o) => !isPayable(o.party_id))];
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
  const orderedRefunds = [...payableRefunds, ...refundsDue.filter((r) => !isPayable(r.party_id))];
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

/** Why a due item cannot be paid now (ADR-0153 point 2); null when it can. */
export type ProposalReason =
  | 'NOT_APPROVED'
  | 'IN_LIVE_BATCH'
  | 'NO_VERIFIED_BANK_DETAILS'
  | 'BANK_DETAILS_COOLING_OFF'
  | 'NOT_DUE';

export interface ProposalItem {
  /** A bill, a bill brought over at conversion (DL-1862), or a customer refund paid by bank. */
  readonly kind: 'bill' | 'opening' | 'refund';
  readonly id: string;
  /** BILL-…, the old bill number, or the refund number; null for a bill not yet approved. */
  readonly number: string | null;
  /** The supplier's own invoice number (a bill), else null. */
  readonly supplierRef: string | null;
  readonly partyId: string;
  readonly partyName: string;
  /** The payee has no ABN (the no-ABN withholding statement, RQ-0273 Q1; nothing computed). */
  readonly abnMissing: boolean;
  /** YYYY-MM-DD (a refund: its date). */
  readonly dueDate: string;
  /** The amount a batch would pay (a bill: its open amount; unapproved: its total). */
  readonly amount: string;
  readonly payable: boolean;
  readonly reason: ProposalReason | null;
  /** IN_LIVE_BATCH: the batch that pays it. */
  readonly batchNo: string | null;
  /** BANK_DETAILS_COOLING_OFF: when it becomes payable. */
  readonly payableFrom: Date | null;
}

export interface PaymentProposal {
  readonly dueBy: string;
  /** Oldest due first. */
  readonly items: readonly ProposalItem[];
  readonly payableCount: number;
  readonly payableTotal: string;
  /** Releases a batch of the payable total needs (two above the tenant threshold). */
  readonly releasesRequired: 1 | 2;
  readonly twoReleasersAbove: string;
}

/** One item the person saw that has changed (PROPOSAL_CHANGED). */
export interface ProposalChange {
  readonly kind: ProposalItem['kind'];
  readonly id: string;
  /** Its number (or supplier reference) as shown. */
  readonly label: string;
  readonly change: 'NOT_PAYABLE' | 'AMOUNT_CHANGED';
  /** NOT_PAYABLE: why (NOT_FOUND when it is no longer owed at all). */
  readonly reason: ProposalReason | 'NOT_FOUND' | null;
  /** What it would pay now, when it is still owed. */
  readonly amount: string | null;
}

type Candidate = ProposalItem;
type Eligibility = Awaited<ReturnType<typeof paymentEligibility>>[number];

/**
 * Everything owed that a batch could pay, due by `dueBy` (and after it with `includeNotDue`), with
 * the reason each cannot be paid now. Bills: posted with an open AP amount, or not yet approved
 * (draft). Old bills (DL-1862): `ap` credit items of the live opening entry, in the base currency,
 * still open. Refunds: requested bank refunds (approved, else NOT_APPROVED). Database clock for the
 * cooling-off.
 */
async function candidates(
  trx: Trx,
  companyId: string,
  dueBy: string,
  baseCurrency: string,
  includeNotDue: boolean,
): Promise<{ rows: Candidate[]; eligibility: Map<string, Eligibility> }> {
  type Row = {
    kind: 'bill' | 'opening' | 'refund';
    id: string;
    number: string | null;
    supplier_ref: string | null;
    party_id: string;
    party_name: string;
    abn: string | null;
    due_date: string;
    amount: string;
    approved: boolean;
    live_batch: string | null;
  };
  const rows = (
    await sql<Row>`
      SELECT 'bill' AS kind, b.id::text, b.bill_no AS number, b.supplier_ref,
             b.party_id::text AS party_id, p.legal_name AS party_name, p.abn,
             to_char(b.due_date, 'YYYY-MM-DD') AS due_date,
             (CASE WHEN b.status = 'posted' THEN abs(s.open_amount) ELSE b.gross_total END)::text AS amount,
             b.status = 'posted' AS approved,
             (SELECT pb.batch_no FROM app.payment_batch_item i
                JOIN app.payment_batch pb ON pb.tenant_id = i.tenant_id AND pb.id = i.batch_id
               WHERE i.tenant_id = b.tenant_id AND i.bill_id = b.id
                 AND i.excluded_reason IS NULL AND pb.status <> 'cancelled' LIMIT 1) AS live_batch
        FROM app.supplier_bill b
        JOIN app.party p ON p.tenant_id = b.tenant_id AND p.id = b.party_id
        LEFT JOIN app.subledger_entry s ON s.tenant_id = b.tenant_id AND s.entry_id = b.entry_id
                                       AND s.control_role = 'AP_CONTROL'
       WHERE b.company_id = ${companyId}
         AND (b.status = 'draft' OR (b.status = 'posted' AND s.open_amount <> 0))
         AND (${includeNotDue} OR b.due_date <= ${dueBy}::date)
      UNION ALL
      SELECT 'opening', i.id::text, i.document_no, NULL, i.party_id::text, p.legal_name, p.abn,
             to_char(i.due_date, 'YYYY-MM-DD'), abs(s.open_amount)::text, true,
             (SELECT pb.batch_no FROM app.payment_batch_opening_item bi
                JOIN app.payment_batch pb ON pb.tenant_id = bi.tenant_id AND pb.id = bi.batch_id
               WHERE bi.tenant_id = i.tenant_id AND bi.opening_item_id = i.id
                 AND bi.excluded_reason IS NULL AND pb.status <> 'cancelled' LIMIT 1)
        FROM app.opening_balance_item i
        JOIN app.party p ON p.tenant_id = i.tenant_id AND p.id = i.party_id
        JOIN app.opening_balance o ON o.tenant_id = i.tenant_id AND o.id = i.opening_balance_id
        JOIN app.journal_entry e ON e.tenant_id = o.tenant_id AND e.id = o.entry_id
                                AND e.status = 'posted'
        JOIN app.subledger_entry s ON s.tenant_id = i.tenant_id AND s.entry_id = o.entry_id
                                  AND s.line_no = i.line_no AND s.control_role = 'AP_CONTROL'
       WHERE i.company_id = ${companyId} AND i.kind = 'ap' AND i.amount < 0
         AND s.currency = ${baseCurrency} AND s.open_amount < 0
         AND (${includeNotDue} OR i.due_date <= ${dueBy}::date)
      UNION ALL
      SELECT 'refund', r.id::text, r.refund_no, NULL, r.party_id::text, p.legal_name, p.abn,
             to_char(r.refund_date, 'YYYY-MM-DD'), r.amount::text,
             EXISTS (SELECT 1 FROM app.customer_refund_approval a
                      WHERE a.tenant_id = r.tenant_id AND a.refund_id = r.id),
             (SELECT pb.batch_no FROM app.payment_batch_refund ri
                JOIN app.payment_batch pb ON pb.tenant_id = ri.tenant_id AND pb.id = ri.batch_id
               WHERE ri.tenant_id = r.tenant_id AND ri.refund_id = r.id
                 AND ri.excluded_reason IS NULL AND pb.status <> 'cancelled' LIMIT 1)
        FROM app.customer_refund r
        JOIN app.party p ON p.tenant_id = r.tenant_id AND p.id = r.party_id
       WHERE r.company_id = ${companyId} AND r.status = 'requested' AND r.method = 'bank_batch'
         AND (${includeNotDue} OR r.refund_date <= ${dueBy}::date)
       ORDER BY due_date, number NULLS LAST, id`.execute(trx)
  ).rows;
  const eligibility = new Map(
    (await paymentEligibility(trx, [...new Set(rows.map((r) => r.party_id))])).map((e) => [
      e.partyId,
      e,
    ]),
  );
  return {
    eligibility,
    rows: rows.map((r) => {
      const e = eligibility.get(r.party_id);
      const reason: ProposalReason | null =
        r.due_date > dueBy
          ? 'NOT_DUE'
          : !r.approved
            ? 'NOT_APPROVED'
            : r.live_batch !== null
              ? 'IN_LIVE_BATCH'
              : e?.eligible === true
                ? null
                : (e?.reason ?? 'NO_VERIFIED_BANK_DETAILS');
      return {
        kind: r.kind,
        id: r.id,
        number: r.number,
        supplierRef: r.supplier_ref,
        partyId: r.party_id,
        partyName: r.party_name,
        abnMissing: r.abn === null || r.abn.trim() === '',
        dueDate: r.due_date,
        amount: numeric(r.amount),
        payable: reason === null,
        reason,
        batchNo: reason === 'IN_LIVE_BATCH' ? r.live_batch : null,
        payableFrom: reason === 'BANK_DETAILS_COOLING_OFF' ? (e?.payableFrom ?? null) : null,
      };
    }),
  };
}

/**
 * What a batch built now would pay, and what it would not and why (ADR-0153 point 2, SS-PLAT-586):
 * the same rule createPaymentBatch applies. Reads only.
 */
export async function paymentProposal(
  trx: Trx,
  c: { companyId: string; dueBy: string; includeNotDue?: boolean },
): Promise<PaymentProposal> {
  const companyId = c.companyId.toLowerCase();
  if (!DATE_RE.test(c.dueBy)) {
    throw new PaymentBatchError('INVALID_BATCH', 'the due-by date is YYYY-MM-DD');
  }
  const company = await trx
    .selectFrom('app.company')
    .select('base_currency')
    .where('id', '=', companyId)
    .executeTakeFirst();
  if (!company) throw new PaymentBatchError('INVALID_BATCH', `company ${companyId} is not found`);
  const { rows } = await candidates(
    trx,
    companyId,
    c.dueBy,
    company.base_currency,
    c.includeNotDue === true,
  );
  const payable = rows.filter((r) => r.payable);
  const total = payable.reduce((s, r) => s.plus(r.amount), new Decimal(0));
  const threshold = await twoReleaserThreshold(trx);
  return {
    dueBy: c.dueBy,
    items: rows,
    payableCount: payable.length,
    payableTotal: numeric(total),
    releasesRequired: total.gt(threshold) ? 2 : 1,
    twoReleasersAbove: numeric(threshold),
  };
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
