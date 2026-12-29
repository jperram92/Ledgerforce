/**
 * Customer receipts and allocations (T-0046, design §3.8 row 2, UC-03, GP-002, DL-0274).
 *
 * recordReceipt posts at once through the engine (source ar_receipt):
 *   Dr bank account (or Undeposited funds for cheques/cash not yet banked, GP-002 variant)
 *   / Cr AR control (party)
 * and allocates it to the customer's invoices (ledger allocate()). What is not allocated stays on
 * the receipt's open item (customer credit) and can be allocated later with allocateReceipt.
 * An invoice's payment status is derived from its open item — unpaid, partially_paid or paid —
 * so a posted (frozen) invoice row never changes. Money is decimal strings; no floating point.
 *
 * T-0124 (DL-1860): an invoice brought over from the old system (an opening AR item, GP-037) is an
 * allocation target too, named by its opening item id; its open item is the opening balance
 * entry's AR line of the same line number. The receipt's journal does not change.
 */
import type { Database } from '@ledgerforce/db';
import {
  allocate,
  dateWords,
  holdBasRecordingFence,
  nextNumber,
  openingBalanceDate,
  post,
  subledgerEntriesOf,
  type PostOptions,
} from '@ledgerforce/ledger';
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';

type Trx = Transaction<Database>;

export const RECEIPT_NUMBER_SERIES = 'ar_receipt_document';

export type ReceiptErrorCode =
  | 'INVALID_RECEIPT'
  | 'OVER_ALLOCATED'
  | 'RECEIPT_NOT_FOUND'
  /** T-0537 (DL-1856): a payment cannot pay an invoice dated after it. */
  | 'ALLOCATION_BEFORE_INVOICE'
  /** T-0537 review 1 M1 (DL-1872): the opening balances already hold money up to their date. */
  | 'BEFORE_OPENING_BALANCE'
  /** T-0537 security review 1 M1 (DL-1872): a repeated key with other details. */
  | 'IDEMPOTENCY_CONFLICT';

export class ReceiptError extends Error {
  readonly code: ReceiptErrorCode;
  constructor(code: ReceiptErrorCode, message: string) {
    super(message);
    this.name = 'ReceiptError';
    this.code = code;
  }
}

export interface ReceiptInput {
  readonly companyId: string;
  readonly partyId: string;
  readonly receiptDate: string;
  /** Decimal string > 0, ≤ 2 decimals. */
  readonly amount: string;
  readonly method: 'eft' | 'cheque' | 'cash' | 'card';
  /** A bank (or other postable asset) account, or the Undeposited funds role. */
  readonly depositTo: { readonly accountId: string } | { readonly undeposited: true };
  readonly reference?: string;
  readonly idempotencyKey: string;
  readonly createdBy?: string;
  /**
   * The journal's source type: `ar_receipt` (default), or `payments_stripe_charge` for a card
   * payment received through Stripe into the clearing account (GP-003, T-0074).
   */
  readonly sourceType?: 'ar_receipt' | 'payments_stripe_charge';
  readonly allocations: readonly ReceiptAllocation[];
}

/** What a receipt pays: a LedgerForce invoice, or an invoice from the old system (T-0124). */
export type AllocationTarget = { readonly invoiceId: string } | { readonly openingItemId: string };
export type ReceiptAllocation = AllocationTarget & { readonly amount: string };

export interface ReceiptView {
  readonly receiptId: string;
  readonly receiptNo: string;
  readonly entryId: string;
  readonly replayed: boolean;
  readonly amount: string;
  /** Still unallocated (customer credit), NUMERIC text. */
  readonly unallocated: string;
}

const AMOUNT_RE = /^\d{1,15}(\.\d{1,2})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const numeric = (d: Decimal | string) => Money.of(d, 'XXX').toNumericString();

async function viewOf(
  trx: Trx,
  companyId: string,
  receiptId: string,
  replayed: boolean,
): Promise<ReceiptView> {
  const r = await trx
    .selectFrom('app.customer_receipt')
    .select(['id', 'receipt_no', 'entry_id', 'amount'])
    .where('company_id', '=', companyId)
    .where('id', '=', receiptId)
    .executeTakeFirst();
  if (!r)
    throw new ReceiptError(
      'INVALID_RECEIPT',
      `receipt ${receiptId} is not in company ${companyId}`,
    );
  const [item] = await subledgerEntriesOf(trx, r.entry_id);
  return {
    receiptId: r.id,
    receiptNo: r.receipt_no,
    entryId: r.entry_id,
    replayed,
    amount: numeric(r.amount),
    unallocated: numeric(new Decimal(item?.openAmount ?? '0').abs()),
  };
}

/** The open item an allocation goes to, refused in plain words when it cannot take it. */
async function targetOf(
  trx: Trx,
  companyId: string,
  partyId: string,
  t: AllocationTarget,
): Promise<{ id: string; openAmount: string; documentNo: string; documentDate: string }> {
  if ('invoiceId' in t) {
    const inv = await trx
      .selectFrom('app.sales_invoice')
      .select(['party_id', 'status', 'entry_id', 'invoice_no'])
      .select(sql<string>`to_char(issue_date, 'YYYY-MM-DD')`.as('issue_day'))
      .where('company_id', '=', companyId)
      .where('id', '=', t.invoiceId)
      .executeTakeFirst();
    if (!inv || inv.status !== 'posted' || !inv.entry_id) {
      throw new ReceiptError(
        'INVALID_RECEIPT',
        `invoice ${t.invoiceId} is not a posted invoice of this company`,
      );
    }
    if (inv.party_id !== partyId) {
      throw new ReceiptError(
        'INVALID_RECEIPT',
        `invoice ${t.invoiceId} belongs to another customer`,
      );
    }
    const [to] = await subledgerEntriesOf(trx, inv.entry_id);
    if (!to) throw new ReceiptError('INVALID_RECEIPT', 'receipt or invoice has no open item');
    return { ...to, documentNo: inv.invoice_no ?? t.invoiceId, documentDate: inv.issue_day };
  }
  const o = (
    await sql<{
      kind: string;
      party_id: string;
      document_no: string;
      document_day: string;
      status: string;
      sid: string | null;
      open_amount: string | null;
    }>`
      SELECT i.kind, i.party_id::text, i.document_no,
             to_char(i.document_date, 'YYYY-MM-DD') AS document_day, e.status, s.id::text AS sid,
             s.open_amount::text
        FROM app.opening_balance_item i
        JOIN app.opening_balance ob ON ob.tenant_id = i.tenant_id AND ob.id = i.opening_balance_id
        JOIN app.journal_entry e ON e.tenant_id = ob.tenant_id AND e.id = ob.entry_id
        LEFT JOIN app.subledger_entry s
          ON s.tenant_id = i.tenant_id AND s.entry_id = ob.entry_id AND s.line_no = i.line_no
       WHERE i.company_id = ${companyId}::uuid AND i.id = ${t.openingItemId}::uuid`.execute(trx)
  ).rows[0];
  if (!o)
    throw new ReceiptError(
      'INVALID_RECEIPT',
      `opening item ${t.openingItemId} is not an opening item of this company`,
    );
  if (o.kind !== 'ar' || !o.sid || o.open_amount === null)
    throw new ReceiptError(
      'INVALID_RECEIPT',
      `opening item ${o.document_no} is a supplier's bill, not an invoice`,
    );
  if (o.status !== 'posted')
    throw new ReceiptError(
      'INVALID_RECEIPT',
      `opening item ${o.document_no} belongs to an opening balance that was reversed`,
    );
  if (o.party_id !== partyId)
    throw new ReceiptError(
      'INVALID_RECEIPT',
      `opening item ${o.document_no} belongs to another customer`,
    );
  return {
    id: o.sid,
    openAmount: o.open_amount,
    documentNo: o.document_no,
    documentDate: o.document_day,
  };
}

const MONTH_WORDS: Record<string, string> = {
  '01': 'Jan',
  '02': 'Feb',
  '03': 'Mar',
  '04': 'Apr',
  '05': 'May',
  '06': 'Jun',
  '07': 'Jul',
  '08': 'Aug',
  '09': 'Sep',
  '10': 'Oct',
  '11': 'Nov',
  '12': 'Dec',
};
/** YYYY-MM-DD as "5 Oct 2026" (text only: no number conversion). */
const dayWords = (d: string) =>
  `${d.slice(8, 10).replace(/^0/, '')} ${MONTH_WORDS[d.slice(5, 7)] ?? ''} ${d.slice(0, 4)}`;

/** T-0537 (DL-1856): an allocation dated before its invoice is refused, saying what to do. */
function notBefore(
  date: string,
  to: { documentNo: string; documentDate: string },
  what: 'payment' | 'allocation' = 'payment',
): void {
  if (date < to.documentDate)
    throw new ReceiptError(
      'ALLOCATION_BEFORE_INVOICE',
      what === 'allocation'
        ? `The allocation is dated ${dayWords(date)}, before invoice ${to.documentNo} (dated ${dayWords(to.documentDate)}), so it cannot pay it. Date the allocation on or after ${dayWords(to.documentDate)}.`
        : `The payment is dated ${dayWords(date)}, before invoice ${to.documentNo} (dated ${dayWords(to.documentDate)}), so it cannot pay it. Check the payment date, or record the payment without that invoice and allocate it later.`,
    );
}

async function applyToInvoice(
  trx: Trx,
  c: {
    companyId: string;
    partyId: string;
    receiptEntryId: string;
    target: AllocationTarget;
    amount: string;
    date: string;
    key: string;
    /** Which date `date` is, for the refusal's words (review 1 m6). */
    what?: 'payment' | 'allocation';
  },
): Promise<{ replayed: boolean }> {
  if (!AMOUNT_RE.test(c.amount) || !new Decimal(c.amount).gt(0)) {
    throw new ReceiptError('INVALID_RECEIPT', 'an allocation must be > 0 with ≤ 2 decimals');
  }
  const [from] = await subledgerEntriesOf(trx, c.receiptEntryId);
  if (!from) throw new ReceiptError('INVALID_RECEIPT', 'receipt or invoice has no open item');
  const to = await targetOf(trx, c.companyId, c.partyId, c.target);
  notBefore(c.date, to, c.what);
  const amount = new Decimal(c.amount);
  // A repeat of a key already recorded goes straight to the ledger, which replays it (or refuses
  // IDEMPOTENCY_CONFLICT when the repeat differs); the open amounts no longer cover it (T-0151).
  const prior = await trx
    .selectFrom('app.allocation')
    .select('id')
    .where('company_id', '=', c.companyId)
    .where('idempotency_key', '=', c.key)
    .executeTakeFirst();
  if (
    !prior &&
    (amount.gt(new Decimal(from.openAmount).abs()) || amount.gt(new Decimal(to.openAmount)))
  ) {
    throw new ReceiptError(
      'OVER_ALLOCATED',
      `allocation ${numeric(amount)} exceeds the receipt's unallocated ${numeric(new Decimal(from.openAmount).abs())} or the invoice's open ${numeric(to.openAmount)}`,
    );
  }
  return allocate(trx, {
    companyId: c.companyId,
    idempotencyKey: c.key,
    fromEntryId: from.id,
    toEntryId: to.id,
    amount: numeric(amount),
    allocationDate: c.date,
  });
}

/**
 * Security review 1 M1 (DL-1872): a repeat of the key must be the same payment — customer, amount,
 * date, method, account, reference and allocations — or it is refused. A form whose first answer
 * was lost and whose details were then changed is told that the first version was recorded.
 */
async function sameRequest(
  trx: Trx,
  companyId: string,
  id: string,
  c: ReceiptInput,
): Promise<void> {
  const conflict = (): never => {
    throw new ReceiptError(
      'IDEMPOTENCY_CONFLICT',
      'A payment was already recorded by this form with other details. Check the Receipts page before you record another.',
    );
  };
  if (!AMOUNT_RE.test(c.amount) || !DATE_RE.test(c.receiptDate)) conflict();
  const account = 'accountId' in c.depositTo ? c.depositTo.accountId : null;
  const r = (
    await sql<{ same: boolean }>`
      SELECT party_id = ${c.partyId}::uuid AND amount = ${c.amount}::numeric
             AND to_char(receipt_date, 'YYYY-MM-DD') = ${c.receiptDate} AND method = ${c.method}
             AND reference IS NOT DISTINCT FROM ${c.reference ?? null}
             AND (${account}::uuid IS NULL OR account_id = ${account}::uuid) AS same
        FROM app.customer_receipt WHERE company_id = ${companyId}::uuid AND id = ${id}::uuid`.execute(
      trx,
    )
  ).rows[0];
  if (!r?.same) conflict();
  const was = (
    await sql<{ to: string; amount: string }>`
      SELECT to_entry_id::text AS to, amount::text FROM app.allocation
       WHERE company_id = ${companyId}::uuid
         AND idempotency_key ~ ${`^ar-receipt-alloc:${id}:[0-9]+$`}
       ORDER BY length(idempotency_key), idempotency_key`.execute(trx)
  ).rows;
  if (was.length !== c.allocations.length) conflict();
  for (const [i, a] of c.allocations.entries()) {
    const t = await targetOf(
      trx,
      companyId,
      c.partyId,
      'invoiceId' in a ? { invoiceId: a.invoiceId } : { openingItemId: a.openingItemId },
    );
    const w = was[i];
    if (!w || w.to !== t.id || !AMOUNT_RE.test(a.amount) || !new Decimal(w.amount).eq(a.amount))
      conflict();
  }
}

/** Record a customer receipt, post it and allocate it to invoices (one transaction). */
export async function recordReceipt(
  trx: Trx,
  c: ReceiptInput,
  opts: PostOptions & { strictReplay?: boolean } = {},
): Promise<ReceiptView> {
  const companyId = c.companyId.toLowerCase();
  // Security review 1 L1 (DL-1872): equal requests at once wait for each other on the key, so the
  // second replays (200) instead of failing on the unique key. The BAS recording fence comes
  // first, as for every writer (DL-1674).
  await holdBasRecordingFence(trx, companyId);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(
      'ar.receipt:' || current_setting('app.tenant_id', true) || ':' || ${companyId} || ':' || ${c.idempotencyKey}, 0))`.execute(
    trx,
  );
  const existing = await trx
    .selectFrom('app.customer_receipt')
    .select('id')
    .where('company_id', '=', companyId)
    .where('idempotency_key', '=', c.idempotencyKey)
    .executeTakeFirst();
  if (existing) {
    if (opts.strictReplay) await sameRequest(trx, companyId, existing.id, c);
    return viewOf(trx, companyId, existing.id, true);
  }
  if (!AMOUNT_RE.test(c.amount) || !new Decimal(c.amount).gt(0)) {
    throw new ReceiptError('INVALID_RECEIPT', 'the amount must be > 0 with ≤ 2 decimals');
  }
  if (!DATE_RE.test(c.receiptDate))
    throw new ReceiptError('INVALID_RECEIPT', 'receipt date is YYYY-MM-DD');
  // Review 1 M1 (DL-1872): money up to the opening balance date is in the opening balances. A
  // Stripe card payment is not refused here (the webhook must not lose it; it pays an invoice
  // issued in LedgerForce, so it cannot predate the books unless that invoice does).
  const opening = await openingBalanceDate(trx, companyId);
  if (opening !== null && c.receiptDate <= opening && c.sourceType !== 'payments_stripe_charge')
    throw new ReceiptError(
      'BEFORE_OPENING_BALANCE',
      `Payments up to ${dateWords(opening)} are already in your opening balances. If the invoice was still owed then, the payment came later: check the date.`,
    );
  const allocated = c.allocations.reduce(
    (s, a) => s.plus(AMOUNT_RE.test(a.amount) ? a.amount : '0'),
    new Decimal(0),
  );
  if (allocated.gt(c.amount)) {
    throw new ReceiptError(
      'OVER_ALLOCATED',
      `allocations ${numeric(allocated)} exceed the receipt ${numeric(c.amount)}`,
    );
  }
  // Every allocation is checked before anything posts (T-0124, T-0537): its target, and that the
  // payment is not dated before it.
  for (const a of c.allocations)
    notBefore(
      c.receiptDate,
      await targetOf(
        trx,
        companyId,
        c.partyId,
        'invoiceId' in a ? { invoiceId: a.invoiceId } : { openingItemId: a.openingItemId },
      ),
    );
  const debitAccount =
    'undeposited' in c.depositTo
      ? (
          await trx
            .selectFrom('app.account_system_role')
            .select('account_id')
            .where('company_id', '=', companyId)
            .where('role', '=', 'UNDEPOSITED_FUNDS')
            .executeTakeFirstOrThrow()
        ).account_id
      : c.depositTo.accountId;
  const receiptNo = await nextNumber(trx, companyId, RECEIPT_NUMBER_SERIES);
  const posted = await post(
    trx,
    {
      companyId,
      idempotencyKey: `ar-receipt:${c.idempotencyKey}`,
      entryDate: c.receiptDate,
      sourceType: c.sourceType ?? 'ar_receipt',
      memo: `Receipt ${receiptNo}${c.reference ? ` ${c.reference}` : ''}`,
      ...(c.createdBy ? { createdBy: c.createdBy } : {}),
      lines: [
        { account: { id: debitAccount }, debit: c.amount },
        { account: { role: 'AR_CONTROL' }, credit: c.amount, partyId: c.partyId },
      ],
    },
    opts,
  );
  const row = await trx
    .insertInto('app.customer_receipt')
    .values({
      company_id: companyId,
      party_id: c.partyId,
      receipt_no: receiptNo,
      receipt_date: c.receiptDate,
      amount: c.amount,
      method: c.method,
      account_id: debitAccount,
      reference: c.reference ?? null,
      idempotency_key: c.idempotencyKey,
      entry_id: posted.entryId,
      created_by: c.createdBy ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  for (const [i, a] of c.allocations.entries()) {
    await applyToInvoice(trx, {
      companyId,
      partyId: c.partyId,
      receiptEntryId: posted.entryId,
      target: 'invoiceId' in a ? { invoiceId: a.invoiceId } : { openingItemId: a.openingItemId },
      amount: a.amount,
      // DL-1455: on the entry's date; the lock-date policy may have moved it past the receipt date.
      date: posted.entryDate,
      key: `ar-receipt-alloc:${row.id}:${String(i + 1)}`,
    });
  }
  return viewOf(trx, companyId, row.id, false);
}

/** Allocate (part of) an existing receipt's unallocated amount to an invoice of the same customer. */
export async function allocateReceipt(
  trx: Trx,
  c: AllocationTarget & {
    companyId: string;
    receiptId: string;
    amount: string;
    allocationDate: string;
    /**
     * The caller's idempotency key (the API's Idempotency-Key, T-0151): a repeat with the same key
     * replays the allocation instead of allocating again. Without one, each call allocates anew.
     */
    idempotencyKey?: string;
  },
): Promise<ReceiptView> {
  const companyId = c.companyId.toLowerCase();
  const r = await trx
    .selectFrom('app.customer_receipt')
    .select(['id', 'party_id', 'entry_id'])
    .where('company_id', '=', companyId)
    .where('id', '=', c.receiptId)
    .executeTakeFirst();
  if (!r)
    throw new ReceiptError(
      'RECEIPT_NOT_FOUND',
      `receipt ${c.receiptId} is not in company ${companyId}`,
    );
  let key: string;
  if (c.idempotencyKey !== undefined) key = `ar-receipt-alloc:${r.id}:key:${c.idempotencyKey}`;
  else {
    const n = await sql<{ n: number }>`SELECT count(*)::int AS n FROM app.allocation a
      JOIN app.subledger_entry s ON s.tenant_id = a.tenant_id AND s.id = a.from_entry_id
     WHERE s.entry_id = ${r.entry_id}::uuid`.execute(trx);
    key = `ar-receipt-alloc:${r.id}:later-${String((n.rows[0]?.n ?? 0) + 1)}`;
  }
  const { replayed } = await applyToInvoice(trx, {
    companyId,
    partyId: r.party_id,
    receiptEntryId: r.entry_id,
    target: 'invoiceId' in c ? { invoiceId: c.invoiceId } : { openingItemId: c.openingItemId },
    amount: c.amount,
    date: c.allocationDate,
    key,
    what: 'allocation',
  });
  return viewOf(trx, companyId, r.id, replayed);
}

export interface ReceiptSummary {
  readonly receiptId: string;
  readonly receiptNo: string;
  readonly partyId: string;
  readonly partyName: string;
  readonly receiptDate: string;
  readonly method: 'eft' | 'cheque' | 'cash' | 'card';
  readonly reference: string | null;
  readonly amount: string;
  /** Still unallocated (customer credit), NUMERIC text. */
  readonly unallocated: string;
}

/**
 * The company's receipts, newest first, with what each still has unallocated — the receipt's own
 * open item in the AR subledger (T-0151). `unallocatedOnly` keeps those with something left.
 */
export async function listReceipts(
  trx: Trx,
  q: { companyId: string; unallocatedOnly?: boolean },
): Promise<ReceiptSummary[]> {
  const companyId = q.companyId.toLowerCase();
  const rows = (
    await sql<{
      id: string;
      receipt_no: string;
      party_id: string;
      party_name: string;
      receipt_date: string;
      method: ReceiptSummary['method'];
      reference: string | null;
      amount: string;
      unallocated: string;
    }>`
      SELECT r.id::text, r.receipt_no, r.party_id::text,
             p.legal_name AS party_name,
             to_char(r.receipt_date, 'YYYY-MM-DD') AS receipt_date, r.method, r.reference,
             r.amount::text,
             coalesce((SELECT abs(sum(s.open_amount)) FROM app.subledger_entry s
                        WHERE s.entry_id = r.entry_id AND s.control_role = 'AR_CONTROL'), 0)::text
               AS unallocated
        FROM app.customer_receipt r
        JOIN app.party p ON p.tenant_id = r.tenant_id AND p.id = r.party_id
       WHERE r.company_id = ${companyId}
       ORDER BY r.receipt_date DESC, r.receipt_no DESC`.execute(trx)
  ).rows;
  return rows
    .map((x) => ({
      receiptId: x.id,
      receiptNo: x.receipt_no,
      partyId: x.party_id,
      partyName: x.party_name,
      receiptDate: x.receipt_date,
      method: x.method,
      reference: x.reference,
      amount: numeric(x.amount),
      unallocated: numeric(x.unallocated),
    }))
    .filter((x) => !q.unallocatedOnly || !new Decimal(x.unallocated).isZero());
}

/** An invoice's payment status, derived from its open item (UC-03). */
export async function invoicePaymentStatus(
  trx: Trx,
  companyId: string,
  invoiceId: string,
): Promise<{ status: 'unpaid' | 'partially_paid' | 'paid'; open: string }> {
  const inv = await trx
    .selectFrom('app.sales_invoice')
    .select(['entry_id', 'gross_total'])
    .where('company_id', '=', companyId.toLowerCase())
    .where('id', '=', invoiceId)
    .executeTakeFirst();
  if (!inv?.entry_id || inv.gross_total === null) {
    throw new ReceiptError('INVALID_RECEIPT', `invoice ${invoiceId} is not posted`);
  }
  const [item] = await subledgerEntriesOf(trx, inv.entry_id);
  const open = new Decimal(item?.openAmount ?? '0');
  const status = open.isZero()
    ? 'paid'
    : open.equals(inv.gross_total)
      ? 'unpaid'
      : 'partially_paid';
  return { status, open: numeric(open) };
}

/** A customer's item still owed: a posted invoice, or an invoice from the old system (T-0124). */
export interface OpenItem {
  readonly kind: 'invoice' | 'opening';
  readonly id: string;
  readonly documentNo: string;
  readonly documentDate: string;
  readonly dueDate: string;
  readonly partyId: string;
  readonly partyName: string;
  /** In `currency` (the document's): `amount` and `open`. */
  readonly amount: string;
  readonly open: string;
  /** The document's currency (review 1 M5): a foreign item cannot be paid from this form yet. */
  readonly currency: string;
}

/**
 * What a customer (or, without partyId, every customer) still owes, oldest first: posted invoices
 * and the opening AR items of the live opening balance whose open amount is above zero
 * (T-0124, T-0537). `amount` keeps those with exactly that open amount (the bank page's check).
 */
export async function openItemsOf(
  trx: Trx,
  q: { companyId: string; partyId?: string; amount?: string; limit?: number },
): Promise<OpenItem[]> {
  const companyId = q.companyId.toLowerCase();
  const party = q.partyId ?? null;
  const rows = (
    await sql<{
      kind: OpenItem['kind'];
      id: string;
      document_no: string;
      document_date: string;
      due_date: string;
      party_id: string;
      party_name: string;
      amount: string;
      open: string;
      currency: string;
    }>`
      SELECT * FROM (
        SELECT 'invoice' AS kind, v.id::text, v.invoice_no AS document_no,
               to_char(v.issue_date, 'YYYY-MM-DD') AS document_date,
               to_char(v.due_date, 'YYYY-MM-DD') AS due_date, v.party_id::text,
               p.legal_name AS party_name, v.gross_total::text AS amount,
               (SELECT sum(s.open_amount) FROM app.subledger_entry s
                 WHERE s.tenant_id = v.tenant_id AND s.entry_id = v.entry_id
                   AND s.control_role = 'AR_CONTROL')::text AS open,
               v.currency::text AS currency
          FROM app.sales_invoice v
          JOIN app.party p ON p.tenant_id = v.tenant_id AND p.id = v.party_id
         WHERE v.company_id = ${companyId}::uuid AND v.status = 'posted' AND v.entry_id IS NOT NULL
           AND (${party}::uuid IS NULL OR v.party_id = ${party}::uuid)
        UNION ALL
        SELECT 'opening', i.id::text, i.document_no, to_char(i.document_date, 'YYYY-MM-DD'),
               to_char(i.due_date, 'YYYY-MM-DD'), i.party_id::text, p.legal_name,
               s.original_amount::text, s.open_amount::text, s.currency::text
          FROM app.opening_balance_item i
          JOIN app.opening_balance ob ON ob.tenant_id = i.tenant_id AND ob.id = i.opening_balance_id
          JOIN app.journal_entry e ON e.tenant_id = ob.tenant_id AND e.id = ob.entry_id
          JOIN app.subledger_entry s
            ON s.tenant_id = i.tenant_id AND s.entry_id = ob.entry_id AND s.line_no = i.line_no
          JOIN app.party p ON p.tenant_id = i.tenant_id AND p.id = i.party_id
         WHERE i.company_id = ${companyId}::uuid AND i.kind = 'ar' AND e.status = 'posted'
           AND (${party}::uuid IS NULL OR i.party_id = ${party}::uuid)
      ) x
      WHERE x.open::numeric > 0
        AND (${q.amount ?? null}::numeric IS NULL
             OR x.open::numeric = ${q.amount ?? null}::numeric
                AND x.currency = (SELECT c.base_currency FROM app.company c
                                   WHERE c.id = ${companyId}::uuid))
      ORDER BY x.document_date, x.document_no, x.id
      LIMIT ${q.limit ?? null}`.execute(trx)
  ).rows;
  return rows.map((r) => ({
    kind: r.kind,
    id: r.id,
    documentNo: r.document_no,
    documentDate: r.document_date,
    dueDate: r.due_date,
    partyId: r.party_id,
    partyName: r.party_name,
    amount: numeric(r.amount),
    open: numeric(r.open),
    currency: r.currency,
  }));
}

/** A receipt that may be the same payment as one about to be entered (T-0537). */
export interface SimilarReceipt {
  readonly receiptId: string;
  readonly receiptNo: string;
  readonly receiptDate: string;
  readonly amount: string;
  readonly method: ReceiptSummary['method'];
  readonly reference: string | null;
  /** Recorded from a Stripe card payment (GP-003). */
  readonly stripe: boolean;
  /** Already matched to a bank statement line. */
  readonly matched: boolean;
}

/**
 * Receipts of the customer for exactly this amount dated within 7 days either side of `date`,
 * nearest first (T-0537, coordinator addition 2, RQ-0274 F2): shown before saving with "Is this
 * the same payment?". Stripe receipts included.
 */
export async function similarReceipts(
  trx: Trx,
  q: { companyId: string; partyId: string; amount: string; date: string },
): Promise<SimilarReceipt[]> {
  const rows = (
    await sql<{
      id: string;
      receipt_no: string;
      receipt_date: string;
      amount: string;
      method: SimilarReceipt['method'];
      reference: string | null;
      stripe: boolean;
      matched: boolean;
    }>`
      SELECT r.id::text, r.receipt_no, to_char(r.receipt_date, 'YYYY-MM-DD') AS receipt_date,
             r.amount::text, r.method, r.reference,
             e.source_type = 'payments_stripe_charge' AS stripe,
             EXISTS (SELECT 1 FROM app.bank_match m
                      WHERE m.tenant_id = r.tenant_id AND m.journal_entry_id = r.entry_id
                        AND m.status = 'matched') AS matched
        FROM app.customer_receipt r
        JOIN app.journal_entry e ON e.tenant_id = r.tenant_id AND e.id = r.entry_id
       WHERE r.company_id = ${q.companyId.toLowerCase()}::uuid AND r.party_id = ${q.partyId}::uuid
         AND r.amount = ${q.amount}::numeric AND e.status = 'posted'
         AND r.receipt_date BETWEEN ${q.date}::date - 7 AND ${q.date}::date + 7
       ORDER BY abs(r.receipt_date - ${q.date}::date), r.receipt_date DESC, r.receipt_no`.execute(
      trx,
    )
  ).rows;
  return rows.map((r) => ({
    receiptId: r.id,
    receiptNo: r.receipt_no,
    receiptDate: r.receipt_date,
    amount: numeric(r.amount),
    method: r.method,
    reference: r.reference,
    stripe: r.stripe,
    matched: r.matched,
  }));
}

/** A bank line already entered as a bank transaction (review 1 M3). */
export interface SimilarBankEntry {
  readonly entryNo: string;
  readonly date: string;
  readonly amount: string;
  /** The account the transaction put the money to (its first line not on the bank account). */
  readonly accountCode: string;
  readonly accountName: string;
}

/**
 * Money-in bank lines of exactly this amount, within 7 days of `date`, on the bank account whose
 * GL account is `glAccountId`, that were entered as bank transactions (T-0537 review 1 M3,
 * DL-1872): recording the payment as well would count the money and the sale twice.
 */
export async function similarBankEntries(
  trx: Trx,
  q: { companyId: string; glAccountId: string; amount: string; date: string },
): Promise<SimilarBankEntry[]> {
  const rows = (
    await sql<{
      entry_no: string;
      date: string;
      amount: string;
      account_code: string;
      account_name: string;
    }>`
      SELECT e.entry_no, to_char(l.posted_on, 'YYYY-MM-DD') AS date, l.amount::text AS amount,
             a.code AS account_code, a.name AS account_name
        FROM app.bank_statement_line l
        JOIN app.bank_account b ON b.tenant_id = l.tenant_id AND b.id = l.bank_account_id
        JOIN app.bank_match m ON m.tenant_id = l.tenant_id AND m.statement_line_id = l.id
                             AND m.status = 'matched' AND m.source_kind = 'bank_transaction'
        JOIN app.journal_entry e ON e.tenant_id = m.tenant_id AND e.id = m.journal_entry_id
                                AND e.status = 'posted'
        JOIN LATERAL (
          SELECT jl.account_id FROM app.journal_line jl
           WHERE jl.tenant_id = e.tenant_id AND jl.entry_id = e.id
             AND jl.account_id <> b.gl_account_id
           ORDER BY jl.line_no LIMIT 1) c ON true
        JOIN app.account a ON a.tenant_id = e.tenant_id AND a.id = c.account_id
       WHERE l.company_id = ${q.companyId.toLowerCase()}::uuid
         AND b.gl_account_id = ${q.glAccountId}::uuid
         AND l.amount = ${q.amount}::numeric
         AND l.posted_on BETWEEN ${q.date}::date - 7 AND ${q.date}::date + 7
       ORDER BY abs(l.posted_on - ${q.date}::date), l.posted_on DESC, e.entry_no`.execute(trx)
  ).rows;
  return rows.map((r) => ({
    entryNo: r.entry_no,
    date: r.date,
    amount: numeric(r.amount),
    accountCode: r.account_code,
    accountName: r.account_name,
  }));
}
