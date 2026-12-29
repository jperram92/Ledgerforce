/**
 * The customer payment form's words and request (T-0537, RQ-0274, DL-1856; T-0124, DL-1860).
 * No accounting here: amounts stay the API's decimal strings, shown as text with amountInput; the
 * API decides what fits (OVER_ALLOCATED, dates, periods).
 */
import { dayWords } from '../reports/logic.ts';
import { amountInput } from './cash-logic.ts';
import type { OpenItem, ReceiptRequest, SimilarReceipt } from './client.ts';

const AMOUNT = /^\d{1,15}(\.\d{1,2})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isZero = (n: string) => /^-?0*(\.0*)?$/.test(n);

/** An open item in a list: an invoice brought over from the old system says so (T-0124). */
export const itemLabel = (i: OpenItem): string =>
  `${i.document_no}${i.kind === 'opening' ? ', from your old system' : ''}, dated ${dayWords(i.document_date)}`;

export interface PaymentForm {
  companyId: string;
  partyId: string;
  date: string;
  amount: string;
  method: ReceiptRequest['method'];
  /** The bank account's GL account (GET /ar/deposit-accounts). */
  depositGl: string;
  reference: string;
  allocations: readonly { item: OpenItem; amount: string }[];
}

/** POST /ar/receipts body, or null while the form is incomplete. */
export function paymentRequest(f: PaymentForm): ReceiptRequest | null {
  const amount = f.amount.trim();
  if (!f.partyId || !f.depositGl || !DATE.test(f.date) || !AMOUNT.test(amount) || isZero(amount))
    return null;
  const reference = f.reference.trim();
  return {
    company_id: f.companyId,
    party_id: f.partyId,
    receipt_date: f.date,
    amount,
    method: f.method,
    deposit_to: { account_id: f.depositGl },
    ...(reference === '' ? {} : { reference }),
    allocations: f.allocations
      .filter((a) => a.amount.trim() !== '')
      .map((a) =>
        a.item.kind === 'opening'
          ? { opening_item_id: a.item.id, amount: a.amount.trim() }
          : { invoice_id: a.item.id, amount: a.amount.trim() },
      ),
  };
}

/** Today's date where the browser is, as YYYY-MM-DD (the form's default and latest day). */
export const localToday = (now: Date = new Date()): string =>
  `${String(now.getFullYear())}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

const METHOD_WORDS: Record<SimilarReceipt['method'], string> = {
  eft: 'a bank transfer',
  cheque: 'a cheque',
  cash: 'cash',
  card: 'a card payment',
};

/** A receipt that may be the same payment (coordinator addition 2). */
export const similarText = (r: SimilarReceipt): string =>
  `${r.receipt_no}: ${amountInput(r.amount)} received ${dayWords(r.receipt_date)}, ${
    r.stripe
      ? 'a card payment through Stripe'
      : r.reference
        ? `reference ${r.reference}`
        : METHOD_WORDS[r.method]
  }${r.matched ? ', already matched to a bank line' : ''}.`;

/** Before saving: what happens to a part not allocated (T-0534 accounting check, section 3). */
export const UNALLOCATED_NOTE =
  'Any part not allocated to an invoice stays on the customer’s account. GST on it is not in this BAS unless the invoice it pays is already counted.';

/** After saving: the amount left unallocated, in one sentence, or null. */
export function unallocatedNote(unallocated: string): string | null {
  if (isZero(unallocated)) return null;
  return `${amountInput(unallocated)} of this payment is not allocated to an invoice. GST on it is not in this BAS unless the invoice it pays is already counted: allocate it, dated the day you received it, once you know which invoice it pays.`;
}

/** AC-3 (T-0534 section 3): the transaction page sends no GST code. */
export const TRANSACTION_GST_NOTE =
  'This entry has no GST code, so it will not be in your BAS. Record customer payments as receipts and supplier costs as bills.';

/** Coordinator addition 7: a known limit, said where it matters. */
export const MULTI_CUSTOMER_NOTE =
  'One deposit that pays for several customers cannot be recorded here yet. Record each customer’s payment on the Receipts page; this line then stays unmatched until LedgerForce can match several payments to one line.';

/**
 * Coordinator addition 6 (adapted, DL-1856): money in for exactly what a customer owes is probably
 * their payment; entered as a transaction against income the sale would be counted twice.
 */
export function bankCustomerWarning(items: readonly OpenItem[]): string | null {
  const [first, ...rest] = items;
  if (!first) return null;
  const who = [
    `${first.party_name} owes exactly this amount on ${first.document_no}`,
    ...rest.map((i) => `${i.party_name} on ${i.document_no}`),
  ].join('; ');
  return `This may be a customer payment: ${who}. If it is, record it as a customer payment instead: entered here it would count the sale twice.`;
}
