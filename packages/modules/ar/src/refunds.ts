/**
 * Customer refunds (T-0055, UC-11 step 3, design §3.8, GP-006, postings.md Q9, DL-0305).
 *
 * createCustomerRefund records a refund of a customer's credit balance (status requested). The
 * amount may not exceed the party's available credit: its AR credit balance (the sum of its open
 * AR items, when negative) less the refunds already requested. Method `bank_batch` is paid in the
 * next supplier payment batch, to the customer's verified bank account after the same cooling-off
 * as suppliers (Q9; @ledgerforce/ap payment-batches.ts); method `stripe` is sent on approval (T-0172).
 *
 * payCustomerRefund posts GP-006 through the engine when the money has left the bank (the batch
 * confirmation calls it): one entry per refund, source ar_refund, source id = the refund id,
 *   Dr AR control (customer) / Cr the bank account the batch paid from,
 * then allocates the refund's open item (+amount) to the customer's credit items, oldest first, so
 * the credit is cleared (GP-006 subledger). The refund row records its entry (migration 0049
 * guard: only its own posted ar_refund entry can mark it paid). Money is decimal strings.
 *
 * Approval (T-0152, ADR-0074, migration 0070): a refund is paid only after another person approves
 * it (maker-checker; SOD_REFUND_SELF_APPROVAL is checked by the API guard). approveCustomerRefund
 * records the append-only approval; the payment batch takes only approved refunds and
 * payCustomerRefund refuses an unapproved one (NOT_APPROVED); the database refuses both too.
 * previewCustomerRefundJournal is the engine's preview of the GP-006 entry, writing nothing.
 *
 * Stripe (T-0172, ADR-0083, RQ-0163): method `stripe` is accepted only when the caller supplies the
 * Stripe connector's check (a Stripe payment of the party covers the refund); without it the
 * method is refused (METHOD_NOT_AVAILABLE, fail closed). The approve step sends it (the connector's
 * sendStripeCustomerRefund, which posts GP-006 Stripe variant and calls markCustomerRefundPaid);
 * a Stripe refund dated after today cannot be approved (NOT_DUE), because approval sends it.
 */
import type { Database } from '@ledgerforce/db';
import {
  allocate,
  nextNumber,
  post,
  preview,
  subledgerEntriesOf,
  type PostingLineInput,
  type PostOptions,
} from '@ledgerforce/ledger';
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';

type Trx = Transaction<Database>;

export const REFUND_NUMBER_SERIES = 'ar_refund_document';
/**
 * Outbox topic of a Stripe refund that no document records (T-0208, ADR-0103), and of the delayed
 * re-check after a Stripe document is withdrawn (T-0255, ADR-0113). Never rename.
 */
export const STRIPE_REFUND_UNRECORDED = 'ar.refund.stripe_unrecorded';
/** Its handler: the Stripe connector's read-only re-check whose dead letter is the Sync issue. */
export const STRIPE_REFUND_UNRECORDED_HANDLER = 'stripe.refund.unrecorded_check';
/**
 * Security review r14 L1: the Sync issue handler of a dead letter that carries no handler output
 * (the worker died holding the job), @ledgerforce/outbox UNKNOWN_HANDLER. Never rename.
 */
const DELIVERY_ISSUE_HANDLER = 'outbox.deliver';
/** Security review r14 L2: released holds are shown to approvers for this many days. */
export const STRIPE_HOLD_RELEASE_DAYS = 30;
export const REFUND_SOURCE_TYPE = 'ar_refund';

export type RefundMethod = 'bank_batch' | 'stripe';
export type RefundErrorCode =
  | 'INVALID_REFUND'
  | 'REFUND_EXCEEDS_CREDIT'
  | 'METHOD_NOT_AVAILABLE'
  | 'NOT_PAYABLE'
  | 'NOT_APPROVED'
  | 'NOT_APPROVABLE'
  | 'REFUND_NOT_FOUND'
  | 'PARTY_NOT_FOUND'
  | 'BANK_ACCOUNT_REQUIRED'
  | 'NO_STRIPE_PAYMENT'
  | 'NOT_DUE'
  /**
   * T-0190, T-0207: paid, or a bank refund a live payment batch pays (a Stripe refund Stripe
   * holds is AT_STRIPE instead).
   */
  | 'NOT_CANCELLABLE'
  /** T-0190 (RQ-0173): Stripe holds a live refund for this document; it is never cancelled. */
  | 'AT_STRIPE'
  /** Security review r10 M1/L1: the send has not finished (or only just), so no cancel yet. */
  | 'SEND_NOT_FINISHED'
  /**
   * T-0255 (ADR-0113): a Stripe refund document of this customer was withdrawn or cancelled and
   * Stripe has not yet been asked again whether it holds a refund for it, or it does (an open
   * report). No bank refund is requested or approved for the customer meanwhile.
   */
  | 'AWAITING_STRIPE_CHECK'
  /**
   * Security review r14 L2: whoever released a customer's Stripe hold (ignored its Sync issue)
   * may not approve that customer's bank refunds; another approver must.
   */
  | 'SOD_HOLD_RELEASE_SELF_APPROVAL';

export class RefundError extends Error {
  readonly code: RefundErrorCode;
  constructor(code: RefundErrorCode, message: string) {
    super(message);
    this.name = 'RefundError';
    this.code = code;
  }
}

export interface CustomerRefundInput {
  readonly companyId: string;
  /** Client-chosen uuid; a repeat returns the stored refund. */
  readonly id: string;
  readonly partyId: string;
  /** YYYY-MM-DD: the refund is payable from this date. */
  readonly refundDate: string;
  /** Decimal string > 0, ≤ 2 decimals. */
  readonly amount: string;
  readonly method: RefundMethod;
  readonly reason?: string;
  readonly createdBy?: string;
}

export interface CustomerRefundView {
  readonly refundId: string;
  readonly refundNo: string;
  readonly partyId: string;
  readonly refundDate: string;
  readonly amount: string;
  readonly method: RefundMethod;
  readonly status: 'requested' | 'paid' | 'cancelled';
  readonly entryId: string | null;
  readonly paidOn: string | null;
  readonly createdBy: string | null;
  /** ADR-0074: `approved` once another person approved it; a batch pays only approved refunds. */
  readonly approval: 'pending' | 'approved';
  readonly approvedBy: string | null;
  /** ISO timestamp of the approval. */
  readonly approvedAt: string | null;
  /**
   * T-0207: the live payment batch that pays this bank refund (a payable line in a batch that is
   * not cancelled), or null. `confirmed`: the bank confirmed the batch. Always null for Stripe.
   */
  readonly paymentBatch: RefundPaymentBatch | null;
  readonly replayed: boolean;
}

export interface RefundPaymentBatch {
  readonly batchId: string;
  readonly batchNo: string;
  readonly status: 'draft' | 'partially_released' | 'released' | 'confirmed';
}

export interface CustomerCredit {
  /** Sum of the party's open AR items (negative = the customer is in credit). */
  readonly balance: string;
  /** Refunds requested and not yet paid. */
  readonly requested: string;
  /** What can still be refunded: max(0, −balance − requested). */
  readonly available: string;
}

const AMOUNT_RE = /^\d{1,15}(\.\d{1,2})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const numeric = (d: Decimal | string) => Money.of(d, 'XXX').toNumericString();
const isDate = (d: string) =>
  DATE_RE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/** One refund of the company. */
export async function getCustomerRefund(
  trx: Trx,
  companyId: string,
  refundId: string,
  replayed = false,
): Promise<CustomerRefundView> {
  const cid = companyId.toLowerCase();
  if (!UUID_RE.test(refundId) || !UUID_RE.test(cid))
    throw new RefundError('REFUND_NOT_FOUND', `refund ${refundId} is not in company ${cid}`);
  const r = await trx
    .selectFrom('app.customer_refund as r')
    .leftJoin('app.customer_refund_approval as a', (j) =>
      j.onRef('a.tenant_id', '=', 'r.tenant_id').onRef('a.refund_id', '=', 'r.id'),
    )
    .select([
      'r.id',
      'r.refund_no',
      'r.party_id',
      'r.amount',
      'r.method',
      'r.status',
      'r.entry_id',
      'r.created_by',
      'a.approved_by',
      sql<string>`to_char(r.refund_date, 'YYYY-MM-DD')`.as('refund_date'),
      sql<string | null>`to_char(r.paid_on, 'YYYY-MM-DD')`.as('paid_on'),
      sql<
        string | null
      >`to_char(a.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`.as(
        'approved_at',
      ),
    ])
    .where('r.company_id', '=', cid)
    .where('r.id', '=', refundId.toLowerCase())
    .executeTakeFirst();
  if (!r) throw new RefundError('REFUND_NOT_FOUND', `refund ${refundId} is not in company ${cid}`);
  const paymentBatch = r.method === 'bank_batch' ? await livePaymentBatch(trx, cid, r.id) : null;
  return {
    refundId: r.id,
    refundNo: r.refund_no,
    partyId: r.party_id,
    refundDate: r.refund_date,
    amount: numeric(r.amount),
    method: r.method,
    status: r.status,
    entryId: r.entry_id,
    paidOn: r.paid_on,
    createdBy: r.created_by,
    approval: r.approved_by ? 'approved' : 'pending',
    approvedBy: r.approved_by,
    approvedAt: r.approved_at,
    paymentBatch,
    replayed,
  };
}

/** The live batch paying a bank refund (as the 0055 guard defines live), or null. */
async function livePaymentBatch(
  trx: Trx,
  companyId: string,
  refundId: string,
): Promise<RefundPaymentBatch | null> {
  const b = (
    await sql<{ id: string; batch_no: string; status: RefundPaymentBatch['status'] }>`
      SELECT b.id::text, b.batch_no,
             CASE WHEN EXISTS (
                    SELECT 1 FROM app.payment_batch_confirmation c
                     WHERE c.tenant_id = b.tenant_id AND c.batch_id = b.id)
                  THEN 'confirmed' ELSE b.status END AS status
        FROM app.payment_batch_refund i
        JOIN app.payment_batch b ON b.tenant_id = i.tenant_id AND b.id = i.batch_id
       WHERE i.company_id = ${companyId}::uuid AND i.refund_id = ${refundId}::uuid
         AND i.excluded_reason IS NULL AND b.status <> 'cancelled'
       ORDER BY b.created_at DESC
       LIMIT 1`.execute(trx)
  ).rows[0];
  return b ? { batchId: b.id, batchNo: b.batch_no, status: b.status } : null;
}

/** The party's AR balance, refunds requested and the credit still refundable. */
export async function customerCredit(
  trx: Trx,
  companyId: string,
  partyId: string,
): Promise<CustomerCredit> {
  const cid = companyId.toLowerCase();
  const r = (
    await sql<{ balance: string; requested: string }>`
      SELECT
        (SELECT coalesce(sum(base_open_amount), 0)::text FROM app.subledger_entry
          WHERE company_id = ${cid} AND party_id = ${partyId}::uuid AND control_role = 'AR_CONTROL') AS balance,
        (SELECT coalesce(sum(amount), 0)::text FROM app.customer_refund
          WHERE company_id = ${cid} AND party_id = ${partyId}::uuid AND status = 'requested') AS requested`.execute(
      trx,
    )
  ).rows[0];
  const balance = new Decimal(r?.balance ?? '0');
  const requested = new Decimal(r?.requested ?? '0');
  return {
    balance: numeric(balance),
    requested: numeric(requested),
    available: numeric(Decimal.max(0, balance.negated().minus(requested))),
  };
}

const partyLock = (trx: Trx, companyId: string, partyId: string) =>
  sql`SELECT pg_advisory_xact_lock(hashtext(${`ar-refund:${companyId}:${partyId}`}))`.execute(trx);

/** Serialise refund work on one party (request, approve, pay); held to the end of `trx`. */
export async function lockCustomerRefundParty(
  trx: Trx,
  companyId: string,
  partyId: string,
): Promise<void> {
  await partyLock(trx, companyId.toLowerCase(), partyId.toLowerCase());
}

/**
 * T-0255 (ADR-0113, security review r13 L1): is a bank refund of this customer held until Stripe
 * has been asked again? A Stripe refund document of the party that is cancelled (withdrawn, or
 * cancelled after a failed send) has an `ar.refund.stripe_unrecorded` report (the delayed re-check
 * published with the cancel, or a nightly sweep finding) that its read-only handler has not yet
 * completed: the re-check is still waiting or retrying, or it found a live Stripe refund and its
 * Sync issue is open or being retried. Security review r14: issues are matched under the check's
 * handler and under `outbox.deliver` (a dead letter without handler output, L1); an issue ignored
 * WITH a non-empty note releases the hold (the person decided it is dealt with and said why, L2),
 * one ignored without a note does not. Returns why, or null. Read-only; the caller holds the party lock, which the
 * cancel holds while it publishes the re-check, so the two never interleave.
 */
export async function stripeWithdrawalHold(
  trx: Trx,
  companyId: string,
  partyId: string,
): Promise<string | null> {
  const row = (
    await sql<{ refund_no: string; held: boolean; after: string }>`
      WITH ev AS (
        SELECT r.refund_no, e.id, e.tenant_id, e.created_at,
               EXISTS (SELECT 1 FROM app.sync_issue i
                        WHERE i.event_id = e.id AND i.handler IN (${STRIPE_REFUND_UNRECORDED_HANDLER}, ${DELIVERY_ISSUE_HANDLER})
                          AND i.status IN ('open', 'retried')) AS held,
               EXISTS (SELECT 1 FROM app.sync_issue i
                        WHERE i.event_id = e.id AND i.handler IN (${STRIPE_REFUND_UNRECORDED_HANDLER}, ${DELIVERY_ISSUE_HANDLER})
                          AND i.status = 'ignored' AND nullif(btrim(i.note), '') IS NOT NULL) AS released
          FROM app.customer_refund r
          JOIN app.outbox_event e
            ON e.tenant_id = r.tenant_id AND e.company_id = r.company_id
           AND e.topic = ${STRIPE_REFUND_UNRECORDED} AND e.aggregate_id = r.id
         WHERE r.company_id = ${companyId.toLowerCase()}::uuid
           AND r.party_id = ${partyId.toLowerCase()}::uuid
           AND r.method = 'stripe' AND r.status = 'cancelled')
      SELECT ev.refund_no, ev.held,
             to_char(ev.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"') AS after
        FROM ev
       WHERE NOT EXISTS (SELECT 1 FROM app.outbox_inbox x
                          WHERE x.tenant_id = ev.tenant_id AND x.event_id = ev.id
                            AND x.handler = ${STRIPE_REFUND_UNRECORDED_HANDLER})
         AND (ev.held OR NOT ev.released)
       ORDER BY ev.created_at, ev.id
       LIMIT 1`.execute(trx)
  ).rows[0];
  if (!row) return null;
  return row.held
    ? `the check at Stripe for this customer's cancelled refund ${row.refund_no} did not clear (see Sync issues): Stripe may hold a refund for it, so the money may already have left, or Stripe could not be asked. No bank refund is requested or approved for this customer until that issue is resolved, or ignored with a note saying why`
    : `this customer's Stripe refund ${row.refund_no} was cancelled at ${row.after} and Stripe is asked again about 10 minutes later whether it still received the refund; request or approve a bank refund for this customer once that check is clear`;
}

/** A hold a person released by ignoring its Sync issue with a note (security review r14 L2). */
export interface StripeHoldRelease {
  /** The cancelled Stripe refund document the report was about. */
  readonly refundId: string;
  readonly refundNo: string;
  readonly issueId: string;
  readonly releasedBy: string | null;
  /** ISO timestamp of the release. */
  readonly releasedAt: string;
  readonly note: string;
}

/**
 * Security review r14 L2: the holds of this customer that a person released by ignoring the Sync
 * issue with a note, in the last STRIPE_HOLD_RELEASE_DAYS days, oldest first. The bank refund's
 * approval view and audit row show them, and their releasers may not approve the customer's bank
 * refunds (SOD_HOLD_RELEASE_SELF_APPROVAL). Read-only.
 */
export async function stripeHoldReleases(
  trx: Trx,
  companyId: string,
  partyId: string,
): Promise<StripeHoldRelease[]> {
  const rows = (
    await sql<{
      refund_id: string;
      refund_no: string;
      issue_id: string;
      released_by: string | null;
      released_at: string;
      note: string;
    }>`
      SELECT r.id::text AS refund_id, r.refund_no, i.id::text AS issue_id,
             i.status_changed_by::text AS released_by, i.note,
             to_char(i.status_changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS released_at
        FROM app.customer_refund r
        JOIN app.outbox_event e
          ON e.tenant_id = r.tenant_id AND e.company_id = r.company_id
         AND e.topic = ${STRIPE_REFUND_UNRECORDED} AND e.aggregate_id = r.id
        JOIN app.sync_issue i
          ON i.event_id = e.id AND i.handler IN (${STRIPE_REFUND_UNRECORDED_HANDLER}, ${DELIVERY_ISSUE_HANDLER})
       WHERE r.company_id = ${companyId.toLowerCase()}::uuid
         AND r.party_id = ${partyId.toLowerCase()}::uuid
         AND r.method = 'stripe' AND r.status = 'cancelled'
         AND i.status = 'ignored' AND nullif(btrim(i.note), '') IS NOT NULL
         AND i.status_changed_at > clock_timestamp() - make_interval(days => ${STRIPE_HOLD_RELEASE_DAYS})
       ORDER BY i.status_changed_at, i.id`.execute(trx)
  ).rows;
  return rows.map((x) => ({
    refundId: x.refund_id,
    refundNo: x.refund_no,
    issueId: x.issue_id,
    releasedBy: x.released_by,
    releasedAt: x.released_at,
    note: x.note,
  }));
}

/** Refuse a bank refund request or approval while a Stripe withdrawal is unsettled (T-0255). */
async function assertNoStripeWithdrawalHold(
  trx: Trx,
  companyId: string,
  partyId: string,
): Promise<void> {
  const why = await stripeWithdrawalHold(trx, companyId, partyId);
  if (why) throw new RefundError('AWAITING_STRIPE_CHECK', why);
}

/**
 * The Stripe connector's check for `method: stripe` (T-0172): throws RefundError
 * NO_STRIPE_PAYMENT when no Stripe payment of the party covers `amount`.
 */
export type StripeRefundCheck = (
  trx: Trx,
  c: { companyId: string; partyId: string; amount: string },
) => Promise<void>;

export interface CreateRefundOptions {
  /** Enables `method: stripe` (T-0172); without it a Stripe refund is METHOD_NOT_AVAILABLE. */
  readonly stripeCheck?: StripeRefundCheck;
}

/** Request a refund of (part of) a customer's credit balance. */
export async function createCustomerRefund(
  trx: Trx,
  c: CustomerRefundInput,
  opts: CreateRefundOptions = {},
): Promise<CustomerRefundView> {
  const companyId = c.companyId.toLowerCase();
  if (!UUID_RE.test(c.id)) throw new RefundError('INVALID_REFUND', 'the refund id is a uuid');
  if (!UUID_RE.test(c.partyId)) throw new RefundError('INVALID_REFUND', 'the party id is a uuid');
  const id = c.id.toLowerCase();
  const partyId = c.partyId.toLowerCase();
  await partyLock(trx, companyId, partyId);
  const existing = await trx
    .selectFrom('app.customer_refund')
    .select('id')
    .where('company_id', '=', companyId)
    .where('id', '=', id)
    .executeTakeFirst();
  if (existing) return getCustomerRefund(trx, companyId, id, true);

  if (!isDate(c.refundDate))
    throw new RefundError('INVALID_REFUND', 'the refund date is YYYY-MM-DD');
  if (!AMOUNT_RE.test(c.amount) || !new Decimal(c.amount).gt(0)) {
    throw new RefundError('INVALID_REFUND', 'a refund is > 0 with at most 2 decimals');
  }
  const reason = c.reason?.trim();
  if (reason !== undefined && (reason.length < 1 || reason.length > 500)) {
    throw new RefundError('INVALID_REFUND', 'the reason is 1–500 characters');
  }
  if (c.method === 'stripe' && !opts.stripeCheck) {
    throw new RefundError(
      'METHOD_NOT_AVAILABLE',
      'refunds through Stripe are not configured here; refund by payment batch',
    );
  }
  if (c.method !== 'bank_batch' && c.method !== 'stripe') {
    throw new RefundError('INVALID_REFUND', `unknown refund method ${JSON.stringify(c.method)}`);
  }
  const party = await trx
    .selectFrom('app.party')
    .select('id')
    .where('company_id', '=', companyId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!party) throw new RefundError('PARTY_NOT_FOUND', `party ${partyId} is not in this company`);
  if (c.method === 'bank_batch') await assertNoStripeWithdrawalHold(trx, companyId, partyId);
  const credit = await customerCredit(trx, companyId, partyId);
  if (new Decimal(c.amount).gt(credit.available)) {
    throw new RefundError(
      'REFUND_EXCEEDS_CREDIT',
      `refund ${numeric(c.amount)} exceeds the customer's refundable credit ${credit.available}`,
    );
  }
  if (c.method === 'stripe' && opts.stripeCheck) {
    await opts.stripeCheck(trx, { companyId, partyId, amount: c.amount });
  }
  const company = await trx
    .selectFrom('app.company')
    .select('base_currency')
    .where('id', '=', companyId)
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('app.customer_refund')
    .values({
      id,
      company_id: companyId,
      refund_no: await nextNumber(trx, companyId, REFUND_NUMBER_SERIES),
      party_id: partyId,
      refund_date: c.refundDate,
      amount: numeric(c.amount),
      currency: company.base_currency,
      method: c.method,
      reason: reason ?? null,
      created_by: c.createdBy ?? null,
    })
    .execute();
  return getCustomerRefund(trx, companyId, id);
}

/**
 * Pay a requested bank refund: post GP-006 (Dr AR control / Cr `bankAccountId`) dated `paidOn`
 * and clear the customer's credit. A repeat returns the paid refund (`replayed`).
 */
export async function payCustomerRefund(
  trx: Trx,
  c: {
    companyId: string;
    refundId: string;
    /** YYYY-MM-DD the bank paid the refund; not before the refund date. */
    paidOn: string;
    /** The GL bank account the refund left from. */
    bankAccountId: string;
    /** e.g. the payment batch number, for the entry memo. */
    reference?: string;
    createdBy?: string;
  },
  opts: PostOptions = {},
): Promise<CustomerRefundView> {
  const companyId = c.companyId.toLowerCase();
  if (!UUID_RE.test(c.refundId)) throw new RefundError('INVALID_REFUND', 'the refund id is a uuid');
  const before = await getCustomerRefund(trx, companyId, c.refundId);
  await partyLock(trx, companyId, before.partyId);
  const r = await getCustomerRefund(trx, companyId, before.refundId);
  if (r.status === 'paid') return { ...r, replayed: true };
  if (r.status !== 'requested' || r.method !== 'bank_batch') {
    throw new RefundError('NOT_PAYABLE', `refund ${r.refundNo} is ${r.status} (${r.method})`);
  }
  if (r.approval !== 'approved') {
    throw new RefundError('NOT_APPROVED', `refund ${r.refundNo} is not approved (ADR-0074)`);
  }
  if (!isDate(c.paidOn) || c.paidOn < r.refundDate) {
    throw new RefundError(
      'INVALID_REFUND',
      `refund ${r.refundNo} cannot be paid on ${c.paidOn}, before its date ${r.refundDate}`,
    );
  }
  const credit = await customerCredit(trx, companyId, r.partyId);
  if (new Decimal(r.amount).gt(new Decimal(credit.balance).negated())) {
    throw new RefundError(
      'REFUND_EXCEEDS_CREDIT',
      `refund ${r.refundNo} of ${r.amount} exceeds the customer's credit balance ${credit.balance}`,
    );
  }
  const posted = await post(
    trx,
    {
      companyId,
      idempotencyKey: `ar-refund:${r.refundId}`,
      entryDate: c.paidOn,
      sourceType: REFUND_SOURCE_TYPE,
      sourceId: r.refundId,
      memo: `Customer refund ${r.refundNo}${c.reference ? ` ${c.reference}` : ''}`,
      ...(c.createdBy ? { createdBy: c.createdBy } : {}),
      lines: refundJournal(r, c.bankAccountId),
    },
    opts,
  );
  // Clear the credit: the refund's open item against the customer's credit items, oldest first.
  const [refundItem] = await subledgerEntriesOf(trx, posted.entryId);
  if (!refundItem) throw new RefundError('NOT_PAYABLE', 'the refund entry has no open item');
  const credits = (
    await sql<{ id: string; open: string }>`
      SELECT id::text, (-open_amount)::text AS open FROM app.subledger_entry
       WHERE company_id = ${companyId} AND party_id = ${r.partyId}::uuid
         AND control_role = 'AR_CONTROL' AND open_amount < 0
         AND document_date <= ${posted.entryDate}::date
       ORDER BY document_date, created_at, id`.execute(trx)
  ).rows;
  let left = new Decimal(r.amount);
  for (const [i, item] of credits.entries()) {
    if (left.lte(0)) break;
    const amount = Decimal.min(left, item.open);
    await allocate(trx, {
      companyId,
      idempotencyKey: `ar-refund-alloc:${r.refundId}:${String(i + 1)}`,
      fromEntryId: refundItem.id,
      toEntryId: item.id,
      amount: numeric(amount),
      // DL-1455: on the entry's date; the lock-date policy may have moved it past the paid date.
      allocationDate: posted.entryDate,
      ...(c.createdBy ? { createdBy: c.createdBy } : {}),
    });
    left = left.minus(amount);
  }
  await trx
    .updateTable('app.customer_refund')
    .set({
      status: 'paid',
      entry_id: posted.entryId,
      paid_on: c.paidOn,
      updated_at: sql`clock_timestamp()`,
    })
    .where('company_id', '=', companyId)
    .where('id', '=', r.refundId)
    .execute();
  return getCustomerRefund(trx, companyId, r.refundId);
}

/**
 * Record that a requested, approved Stripe refund was paid by its own posted ar_refund entry
 * (T-0172; the 0055 guard checks the entry). Only the Stripe connector's send calls this.
 */
export async function markCustomerRefundPaid(
  trx: Trx,
  c: { companyId: string; refundId: string; entryId: string; paidOn: string },
): Promise<CustomerRefundView> {
  const companyId = c.companyId.toLowerCase();
  const r = await getCustomerRefund(trx, companyId, c.refundId);
  if (r.status !== 'requested' || r.method !== 'stripe') {
    throw new RefundError('NOT_PAYABLE', `refund ${r.refundNo} is ${r.status} (${r.method})`);
  }
  if (r.approval !== 'approved') {
    throw new RefundError('NOT_APPROVED', `refund ${r.refundNo} is not approved (ADR-0074)`);
  }
  await trx
    .updateTable('app.customer_refund')
    .set({
      status: 'paid',
      entry_id: c.entryId,
      paid_on: c.paidOn,
      updated_at: sql`clock_timestamp()`,
    })
    .where('company_id', '=', companyId)
    .where('id', '=', r.refundId)
    .execute();
  return getCustomerRefund(trx, companyId, r.refundId);
}

/**
 * A paid Stripe refund that Stripe failed or canceled afterwards (T-0229, ADR-0112, GP-053): the
 * document moves paid → cancelled, entry and paid date cleared, so it no longer counts and the
 * credit (restored by the connector's reversal) can be refunded through a new document under the
 * normal approval. Only the Stripe connector calls this, after it recorded the failure and reversed
 * `entryId`; the 0087 guard refuses the move otherwise. Returns the document as it was before.
 */
export async function markCustomerRefundFailed(
  trx: Trx,
  c: { companyId: string; refundId: string; entryId: string },
): Promise<CustomerRefundView> {
  const companyId = c.companyId.toLowerCase();
  const r = await getCustomerRefund(trx, companyId, c.refundId);
  if (r.status !== 'paid' || r.method !== 'stripe' || r.entryId !== c.entryId.toLowerCase()) {
    throw new RefundError(
      'NOT_CANCELLABLE',
      `refund ${r.refundNo} is ${r.status} (${r.method}); only a paid Stripe refund whose entry was reversed is cancelled after a failure at Stripe`,
    );
  }
  await trx
    .updateTable('app.customer_refund')
    .set({ status: 'cancelled', entry_id: null, paid_on: null, updated_at: sql`clock_timestamp()` })
    .where('company_id', '=', companyId)
    .where('id', '=', r.refundId)
    .execute();
  return r;
}

/**
 * The Stripe connector's lookup for a cancel (T-0190, RQ-0173): the id of a live refund Stripe
 * holds for this refund document, or null. Throws when Stripe cannot be asked (fail closed).
 */
export type StripeRefundHeldCheck = (trx: Trx, r: CustomerRefundView) => Promise<string | null>;

/**
 * The Stripe connector's "has the send finished?" for a cancel (security review r10 M1(b), L1):
 * why not, or null when the document may be cancelled.
 */
export type StripeSendFinishedCheck = (trx: Trx, r: CustomerRefundView) => Promise<string | null>;

/**
 * Cancel a requested refund (T-0190, T-0207; RQ-0173, RQ-0189, ADR-0107): its amount stops
 * counting as requested, so the credit can be refunded another way. Under the party lock (no
 * send of the party runs meanwhile):
 * - **bank_batch**, approved or not: refused NOT_CANCELLABLE while a live payment batch pays it
 *   (draft, partially released, released or confirmed; the message names the batch). Nothing was
 *   sent, so there is no external call. The 0055 guard refuses it too, and the 0084 guard keeps a
 *   cancelled refund out of every later batch line.
 * - **stripe**: the caller's `heldAtStripe` asks Stripe first (fail closed: METHOD_NOT_AVAILABLE
 *   without it); a live refund there is AT_STRIPE. This holds for an *unapproved* request too
 *   (withdrawing it, T-0207): a commit lost after the send leaves Stripe holding a refund for a
 *   document that reads unapproved (review r8 R2). An approved one must also have finished its
 *   send and gone quiet (`sendNotFinished`, security review r10 M1/L1; else SEND_NOT_FINISHED).
 * A paid refund is NOT_CANCELLABLE. A repeat returns the cancelled refund (`replayed`). The 0055
 * guard keeps it cancelled for good. No money moves, so neither a checker nor a step-up is needed.
 */
export async function cancelCustomerRefund(
  trx: Trx,
  c: { companyId: string; refundId: string },
  opts: { heldAtStripe?: StripeRefundHeldCheck; sendNotFinished?: StripeSendFinishedCheck } = {},
): Promise<CustomerRefundView> {
  const companyId = c.companyId.toLowerCase();
  const before = await getCustomerRefund(trx, companyId, c.refundId);
  await partyLock(trx, companyId, before.partyId);
  const r = await getCustomerRefund(trx, companyId, before.refundId);
  if (r.status === 'cancelled') return { ...r, replayed: true };
  if (r.status !== 'requested') {
    throw new RefundError(
      'NOT_CANCELLABLE',
      `refund ${r.refundNo} is ${r.status}; only a requested refund is cancelled`,
    );
  }
  if (r.method === 'bank_batch') {
    const b = r.paymentBatch;
    if (b) {
      const unreleased = b.status === 'draft' || b.status === 'partially_released';
      throw new RefundError(
        'NOT_CANCELLABLE',
        unreleased
          ? `refund ${r.refundNo} is in payment batch ${b.batchNo} (${b.status === 'draft' ? 'draft' : 'partially released'}); a batch's payments are fixed when it is built, so the refund can be cancelled only after that batch is cancelled`
          : `refund ${r.refundNo} is in payment batch ${b.batchNo}, ${b.status === 'confirmed' ? 'confirmed by the bank' : 'released to the bank'}; it can no longer be cancelled`,
      );
    }
  } else {
    if (!opts.heldAtStripe || !opts.sendNotFinished) {
      throw new RefundError(
        'METHOD_NOT_AVAILABLE',
        'refunds through Stripe are not configured here, so Stripe cannot be asked first',
      );
    }
    if (r.approval === 'approved') {
      const notYet = await opts.sendNotFinished(trx, r);
      if (notYet) throw new RefundError('SEND_NOT_FINISHED', notYet);
    }
    const held = await opts.heldAtStripe(trx, r);
    if (held) {
      throw new RefundError(
        'AT_STRIPE',
        `refund ${r.refundNo} cannot be cancelled: Stripe holds refund ${held} for it (the money has left or is leaving); record it instead`,
      );
    }
  }
  await trx
    .updateTable('app.customer_refund')
    .set({ status: 'cancelled', updated_at: sql`clock_timestamp()` })
    .where('company_id', '=', companyId)
    .where('id', '=', r.refundId)
    .execute();
  return getCustomerRefund(trx, companyId, r.refundId);
}

/** GP-006: Dr AR control (customer) / Cr the bank account. Shared by payment and preview. */
function refundJournal(r: CustomerRefundView, bankAccountId: string): PostingLineInput[] {
  return [
    { account: { role: 'AR_CONTROL' }, debit: r.amount, partyId: r.partyId, memo: r.refundNo },
    { account: { id: bankAccountId }, credit: r.amount },
  ];
}

/**
 * Approve a requested refund (ADR-0074). The caller (the API's SoD guard) has already refused the
 * refund's creator (SOD_REFUND_SELF_APPROVAL). A repeat returns the approved refund (`replayed`).
 */
export async function approveCustomerRefund(
  trx: Trx,
  c: {
    companyId: string;
    refundId: string;
    approvedBy: string;
    /** YYYY-MM-DD in the tenant's time zone: a Stripe refund dated later is NOT_DUE (T-0172). */
    today?: string;
  },
): Promise<CustomerRefundView> {
  const companyId = c.companyId.toLowerCase();
  if (!UUID_RE.test(c.approvedBy))
    throw new RefundError('INVALID_REFUND', 'the approver is a user id');
  const before = await getCustomerRefund(trx, companyId, c.refundId);
  await partyLock(trx, companyId, before.partyId);
  const r = await getCustomerRefund(trx, companyId, before.refundId);
  if (r.approval === 'approved') return { ...r, replayed: true };
  if (r.status !== 'requested') {
    throw new RefundError('NOT_APPROVABLE', `refund ${r.refundNo} is ${r.status}`);
  }
  if (r.method === 'bank_batch') {
    await assertNoStripeWithdrawalHold(trx, companyId, r.partyId);
    const mine = (await stripeHoldReleases(trx, companyId, r.partyId)).find(
      (x) => x.releasedBy === c.approvedBy.toLowerCase(),
    );
    if (mine) {
      throw new RefundError(
        'SOD_HOLD_RELEASE_SELF_APPROVAL',
        `you released the Stripe hold of this customer's cancelled refund ${mine.refundNo} on ${mine.releasedAt.slice(0, 10)}; another approver must approve refund ${r.refundNo}`,
      );
    }
  }
  if (r.method === 'stripe' && c.today !== undefined && r.refundDate > c.today) {
    throw new RefundError(
      'NOT_DUE',
      `refund ${r.refundNo} is dated ${r.refundDate}; a Stripe refund is sent when approved, so approve it on or after that date`,
    );
  }
  await trx
    .insertInto('app.customer_refund_approval')
    .values({ company_id: companyId, refund_id: r.refundId, approved_by: c.approvedBy })
    .execute();
  return getCustomerRefund(trx, companyId, r.refundId);
}

export interface RefundJournalPreview {
  readonly entryDate: string;
  readonly requestedDate: string;
  readonly redirected: boolean;
  readonly needsOverride: boolean;
  readonly baseCurrency: string;
  readonly total: string;
  /**
   * Where the credit line comes from (ADR-0074): chosen, the paying batch, or the only bank
   * account; for a Stripe refund the Stripe clearing account (GP-006 Stripe variant, T-0172).
   */
  readonly bankAccountSource: 'chosen' | 'batch' | 'only_bank_account' | 'stripe_clearing';
  readonly lines: readonly {
    readonly lineNo: number;
    readonly accountId: string;
    readonly accountCode: string;
    readonly accountName: string;
    readonly accountType: string;
    readonly debit: string;
    readonly credit: string;
    readonly partyId: string | null;
  }[];
}

/** The GL bank account GP-006 will credit (ADR-0074): chosen, else the paying batch's, else the only one. */
async function refundBankAccount(
  trx: Trx,
  companyId: string,
  refundId: string,
  chosen: string | undefined,
): Promise<{ id: string; source: RefundJournalPreview['bankAccountSource'] }> {
  if (chosen !== undefined) {
    if (!UUID_RE.test(chosen))
      throw new RefundError('INVALID_REFUND', 'the bank account is a GL account id');
    return { id: chosen.toLowerCase(), source: 'chosen' };
  }
  const batch = (
    await sql<{ account_id: string }>`
      SELECT b.account_id::text FROM app.payment_batch_refund i
        JOIN app.payment_batch b ON b.tenant_id = i.tenant_id AND b.id = i.batch_id
       WHERE i.company_id = ${companyId} AND i.refund_id = ${refundId}::uuid
         AND i.excluded_reason IS NULL AND b.status <> 'cancelled'`.execute(trx)
  ).rows[0];
  if (batch) return { id: batch.account_id, source: 'batch' };
  const banks = (
    await sql<{ gl: string }>`
      SELECT gl_account_id::text AS gl FROM app.bank_account
       WHERE company_id = ${companyId} AND status = 'active'`.execute(trx)
  ).rows;
  const [only] = banks;
  if (banks.length !== 1 || !only) {
    throw new RefundError(
      'BANK_ACCOUNT_REQUIRED',
      `choose the bank account the refund will be paid from (the company has ${String(banks.length)} active bank accounts)`,
    );
  }
  return { id: only.gl, source: 'only_bank_account' };
}

/** GP-006 Stripe variant credits the Stripe connector's clearing account (postings Q2). */
async function stripeClearing(
  trx: Trx,
  companyId: string,
): Promise<{ id: string; source: RefundJournalPreview['bankAccountSource'] }> {
  const s = await trx
    .selectFrom('app.stripe_settings')
    .select('clearing_account_id')
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!s) {
    throw new RefundError('BANK_ACCOUNT_REQUIRED', 'the company has no Stripe clearing account');
  }
  return { id: s.clearing_account_id, source: 'stripe_clearing' };
}

/**
 * "Show me the journal" for a requested refund (T-0152, SS-UC11-08, design §3.9): the engine's
 * preview of the GP-006 entry the bank confirmation will post, dated the refund date (the real
 * entry is dated the confirmation date). Writes nothing.
 */
export async function previewCustomerRefundJournal(
  trx: Trx,
  q: { companyId: string; refundId: string; accountId?: string },
): Promise<RefundJournalPreview> {
  const companyId = q.companyId.toLowerCase();
  const r = await getCustomerRefund(trx, companyId, q.refundId);
  if (r.status !== 'requested') {
    throw new RefundError('NOT_PAYABLE', `refund ${r.refundNo} is ${r.status}`);
  }
  const bank =
    r.method === 'stripe'
      ? await stripeClearing(trx, companyId)
      : await refundBankAccount(trx, companyId, r.refundId, q.accountId);
  const built = await preview(trx, {
    companyId,
    idempotencyKey: `ar-refund:${r.refundId}`,
    entryDate: r.refundDate,
    sourceType: REFUND_SOURCE_TYPE,
    sourceId: r.refundId,
    memo: `Customer refund ${r.refundNo} (preview)`,
    lines: refundJournal(r, bank.id),
  });
  const ids = [...new Set(built.lines.map((l) => l.accountId))];
  const names = new Map(
    (
      await sql<{ id: string; name: string; type: string }>`
        SELECT id::text, name, type FROM app.account
         WHERE company_id = ${companyId} AND id = ANY(${sql.val(ids)}::uuid[])`.execute(trx)
    ).rows.map((a) => [a.id, a]),
  );
  return {
    entryDate: built.entryDate,
    requestedDate: built.requestedDate,
    redirected: built.redirected,
    needsOverride: built.needsOverride,
    baseCurrency: built.baseCurrency,
    total: built.total,
    bankAccountSource: bank.source,
    lines: built.lines.map((l) => ({
      lineNo: l.lineNo,
      accountId: l.accountId,
      accountCode: l.accountCode,
      accountName: names.get(l.accountId)?.name ?? l.accountCode,
      accountType: names.get(l.accountId)?.type ?? '',
      debit: l.debit,
      credit: l.credit,
      partyId: l.partyId,
    })),
  };
}
