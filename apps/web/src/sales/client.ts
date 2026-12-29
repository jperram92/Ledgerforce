/**
 * Sales API client (T-0083): companies and the AR invoice read routes (T-0131) and approval
 * (T-0132); batch billing
 * preview, read and approve (T-0043/T-0044, T-0084). Same origin, session cookie; failures are
 * AdminApiError (status + error code). Money stays a decimal string.
 */
import type { AppEnv } from '../env.tsx';
import { AdminApiError } from '../admin/client.ts';

export interface Company {
  id: string;
  name: string;
  base_currency: string;
}

export type InvoiceStatus = 'draft' | 'posted' | 'void';

export interface InvoiceRow {
  id: string;
  invoice_no: string | null;
  status: InvoiceStatus;
  party_id: string;
  party_name: string;
  issue_date: string;
  due_date: string;
  gross_total: string | null;
}

export interface InvoiceLine {
  line_no: number;
  description: string;
  quantity: string;
  unit_price: string;
  tax_code: string | null;
  net: string | null;
  tax: string | null;
  gross: string | null;
}

export interface Invoice extends InvoiceRow {
  kind: 'standard' | 'deposit';
  pricing: 'exclusive' | 'inclusive';
  entry_id: string | null;
  net_total: string | null;
  tax_total: string | null;
  warnings: { line?: number; message?: string }[];
  /** For a draft: what the separation-of-duties rule says about the caller approving it. */
  approval: {
    allowed: boolean;
    rule: string | null;
    small_team_exception_required: boolean;
  } | null;
  lines: InvoiceLine[];
}

/** POST /ar/invoices/:id/approve (T-0132): the posted invoice; `replayed` on a repeat. */
export interface ApprovedInvoice {
  id: string;
  status: InvoiceStatus;
  invoice_no: string | null;
  entry_id: string | null;
  net_total: string | null;
  tax_total: string | null;
  gross_total: string | null;
  replayed: boolean;
}

export interface InvoiceJournal {
  entry_date: string;
  requested_date: string;
  redirected: boolean;
  needs_override: boolean;
  base_currency: string;
  total: string;
  lines: {
    line_no: number;
    account_id: string;
    account_code: string;
    account_name: string;
    account_type: string;
    debit: string;
    credit: string;
    party_id: string | null;
  }[];
}

export type BatchStatus = 'preview' | 'approved' | 'posted' | 'cancelled';

export interface BatchWarning {
  code: 'PROFILE_GAP' | 'NO_BILLING_TO' | 'CREDIT_HOLD';
  /** Billing-line position (1-based) for line warnings; 0 for the whole invoice. */
  line: number;
  message: string;
}

export interface BatchItem {
  item_no: number;
  party_id: string;
  party_name: string;
  line_count: number;
  net: string | null;
  tax: string | null;
  gross: string | null;
  warnings: BatchWarning[];
  /** The item's result once the job has run. */
  status: 'preview' | 'posted' | 'failed';
  invoice_no: string | null;
  failure_code: string | null;
  failure_message: string | null;
}

export interface Batch {
  id: string;
  replayed: boolean;
  status: BatchStatus;
  period_from: string;
  period_to: string;
  issue_date: string;
  items: BatchItem[];
  totals: { invoices: number; ready: number; net: string; tax: string; gross: string };
  outcome: { posted: number; failed: number; posted_gross: string };
}

export interface BatchRequest {
  company_id: string;
  period_from: string;
  period_to: string;
  issue_date?: string;
}

/** GET /ar/receipts (T-0151). */
export interface ReceiptRow {
  id: string;
  receipt_no: string;
  party_id: string;
  party_name: string;
  receipt_date: string;
  method: 'eft' | 'cheque' | 'cash' | 'card';
  reference: string | null;
  amount: string;
  unallocated: string;
}

/** POST /ar/receipts/:id/allocations (T-0046, keyed since T-0151). */
export interface ReceiptResult {
  id: string;
  receipt_no: string;
  entry_id: string;
  replayed: boolean;
  amount: string;
  unallocated: string;
}

export interface AllocationRequest {
  company_id: string;
  invoice_id: string;
  amount: string;
  allocation_date: string;
}

/** PUT /ar/credit-notes/:id, GET /ar/credit-notes/:id, POST …/approve (T-0045). */
export interface CreditNote {
  id: string;
  replayed: boolean;
  status: 'draft' | 'posted' | 'void';
  credit_note_no: string | null;
  invoice_id: string;
  entry_id: string | null;
  net: string;
  tax: string;
  gross: string;
  /**
   * T-0312 (GP-059 Documents): the single-supply contract GST attribution this credit note
   * adjusts, when the credited invoice finalises an attributed contract; null otherwise.
   */
  contract_attribution?: { contract_reference: string; attribution_date: string } | null;
}

export interface CreditNoteRequest {
  company_id: string;
  invoice_id: string;
  issue_date: string;
  reason_code: string;
  lines: { invoice_line_no: number; amount: string }[];
}

/** Customer refunds (T-0152, ADR-0074): PUT /ar/refunds/:id, GET …, POST …/approve. */
export interface CustomerRefund {
  id: string;
  replayed: boolean;
  refund_no: string;
  party_id: string;
  refund_date: string;
  amount: string;
  method: 'bank_batch' | 'stripe';
  status: 'requested' | 'paid' | 'cancelled';
  approval: 'pending' | 'approved';
  created_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  entry_id: string | null;
  paid_on: string | null;
  /**
   * Bank refunds only (T-0207, ADR-0107): the live payment batch paying it, or null. While one
   * does, the refund cannot be cancelled.
   */
  payment_batch?: {
    id: string;
    batch_no: string;
    status: 'draft' | 'partially_released' | 'released' | 'confirmed';
  } | null;
  /** Stripe refunds only (T-0172, ADR-0083): what happened to the send at Stripe. */
  stripe?: {
    status: 'not_sent' | 'pending' | 'sent' | 'failed';
    stripe_refund_id: string | null;
    message: string | null;
    /** Only when failed; SENT_NOT_POSTED: Stripe has the money out, the books do not (r8 F1). */
    code?: string;
    /** T-0208 (ADR-0103): the resend waiting for a second person, or null. */
    resend?: WaitingResend | null;
  };
}

/** A resend asked by one person and not yet confirmed by another (ADR-0091). */
export interface WaitingResend {
  id: string;
  requested_by: string;
  requested_by_name: string | null;
  requested_at: string;
  reason: string;
}

/** POST /ar/refunds/:id/stripe-check (T-0189, ADR-0091): what Stripe holds; never a create. */
export interface StripeCheck {
  outcome: 'recorded' | 'held_unapproved' | 'held_cancelled' | 'not_at_stripe';
  stripe_refund_id: string | null;
  failed_at_stripe: string[];
  cancelled_held_at_stripe: { refund_id: string; stripe_refund_id: string }[];
  resendable: boolean;
  refund: CustomerRefund;
}

export interface RefundRequest {
  company_id: string;
  party_id: string;
  refund_date: string;
  amount: string;
  method: 'bank_batch' | 'stripe';
  reason?: string;
}

/** GET /ar/parties/:id/credit: the customer's AR balance, refunds requested, what is refundable. */
export interface PartyCredit {
  party_id: string;
  balance: string;
  requested: string;
  available: string;
}

export interface RefundJournal extends InvoiceJournal {
  bank_account_source: 'chosen' | 'batch' | 'only_bank_account' | 'stripe_clearing';
}

/** T-0487 (ADR-0143 amendment 4): one stored PDF version of an invoice. */
export interface PdfVersion {
  version: number;
  file_name: string;
  size_bytes: number;
  stored_at: string;
  /** Why it was issued: null for the original. */
  reason: 'remittance_changed' | 'remittance_unknown' | null;
  state: 'current' | 'replaced' | 'needs_review' | 'outdated';
  /** What bank details it printed, as a status (never an account). */
  printed: 'none' | 'in_force' | 'replaced' | 'not_recorded';
}

export interface PdfReviewRecord {
  id: string;
  outcome: 'reissue' | 'mismatch';
  seller_matches: boolean;
  buyer_matches: boolean;
  lines_match: boolean;
  reason: string;
  reviewed_by: string;
  reviewer_name: string;
  reviewed_at: string;
  sync_issues_closed: number;
}

/** T-0487: what a person compares before a legacy PDF is issued again. */
/**
 * T-0508 security review 1 L-3 (DL-1835): the held invoice email whose recipients changed after the
 * PDF review, with whom it would go to now in full (review permission and step-up only).
 */
/**
 * T-0508 security re-review 3 L-f (DL-1850): an invoice email that was posted but not delivered,
 * whatever the reason, with the one action that sends it (`GET …/email/undelivered`, ar.read).
 */
export interface UndeliveredEmail {
  reason:
    | 'recipients_not_approved'
    | 'no_contact'
    | 'pdf_needs_review'
    | 'new_pdf_not_ready'
    | 'pdf_failed'
    | 'payment_link_failed'
    | 'send_failed'
    | 'waiting_for_pdf'
    | 'retrying';
  action: 'confirm_recipients' | 'add_contact' | 'review_pdf' | 'retry_issue' | 'none';
  issue_id: string | null;
  issue_status: 'open' | 'ignored' | null;
}

export type HeldEmailRecipients =
  | { held: false }
  | {
      held: true;
      issue_id: string;
      issue_status: 'open' | 'ignored';
      failed_at: string;
      to: string[];
      cc: string[];
      /** Null when the customer has no Billing To contact now. */
      recipients_digest: string | null;
      reference: string | null;
    };

export interface PdfReview {
  version: number;
  file_name: string;
  stored_at: string;
  digest: string;
  document: {
    seller: { legal_name: string; abn: string | null };
    buyer: { name: string; abn: string | null };
    invoice_no: string;
    issue_date: string;
    due_date: string;
    currency: string;
    pricing: 'exclusive' | 'inclusive';
    lines: {
      description: string;
      quantity: string;
      unit_price: string;
      tax_code: string;
      net: string;
      tax: string;
      gross: string;
    }[];
    net: string;
    tax: string;
    gross: string;
  };
  remittance: { account_name: string; bsb: string; last3: string } | null;
  email_held: boolean;
  /** Security review 1 (DL-1736): what a reissue does about the email; addresses are masked. */
  email: {
    sends: boolean;
    reason: 'held' | 'not_held' | 'no_recipient';
    to: string[];
    cc: string[];
    /** T-0508 R-3: binds a decision to send to the recipients shown. Optional for older servers. */
    recipients_digest?: string | null;
  };
  amounts: { total: string; owed: string };
  pending: boolean;
  /** T-0508 R-1: the open Sync issue to retry while a decision is pending; null when none. */
  pending_issue_id?: string | null;
  mismatch_by_you: boolean;
  reissue_allowed: boolean;
  latest_review: PdfReviewRecord | null;
  /** Re-review 1 L-9: every check of this PDF, newest first. */
  reviews: PdfReviewRecord[];
}

export interface PdfReviewDecision {
  outcome: 'reissue' | 'mismatch';
  digest: string;
  reason: string;
  seller_matches: boolean;
  buyer_matches: boolean;
  lines_match: boolean;
  /** What the page said about the held email (re-review 1 L-6). */
  email_sends: boolean;
  /** Whom the page said it goes to (T-0508 R-3): the view's `email.recipients_digest`. */
  email_recipients_digest: string | null;
}

export interface SalesClient {
  receipts(companyId: string): Promise<{ receipts: ReceiptRow[] }>;
  allocate(
    receiptId: string,
    body: AllocationRequest,
    idempotencyKey: string,
  ): Promise<ReceiptResult>;
  paymentStatus(
    companyId: string,
    invoiceId: string,
  ): Promise<{ status: 'unpaid' | 'partially_paid' | 'paid'; open: string }>;
  createCreditNote(id: string, body: CreditNoteRequest): Promise<CreditNote>;
  creditNote(companyId: string, id: string): Promise<CreditNote>;
  creditNoteJournal(companyId: string, id: string): Promise<InvoiceJournal>;
  approveCreditNote(companyId: string, id: string): Promise<CreditNote>;
  partyCredit(companyId: string, partyId: string): Promise<PartyCredit>;
  createRefund(id: string, body: RefundRequest): Promise<CustomerRefund>;
  refund(companyId: string, id: string): Promise<CustomerRefund>;
  refundJournal(companyId: string, id: string): Promise<RefundJournal>;
  approveRefund(companyId: string, id: string): Promise<CustomerRefund>;
  /**
   * T-0190, T-0207 (ADR-0107): cancel a requested refund (POST …/cancel, Idempotency-Key): a
   * Stripe one Stripe holds no refund for, a bank one no live payment batch pays.
   */
  cancelRefund(companyId: string, id: string, idempotencyKey: string): Promise<CustomerRefund>;
  /** T-0208: check a Stripe refund with Stripe (read-only at Stripe; may record what it holds). */
  checkRefundAtStripe(companyId: string, id: string): Promise<StripeCheck>;
  /** T-0208: ask for a resend (client id kept for the form's life; a repeat replays). */
  askRefundResend(
    companyId: string,
    id: string,
    resendId: string,
    reason: string,
  ): Promise<{ id: string; status: 'requested' | 'confirmed' }>;
  /** T-0208: another person confirms the resend (step-up 300 s); it is sent. */
  confirmRefundResend(
    companyId: string,
    id: string,
    resendId: string,
  ): Promise<{ resend: { id: string; status: string }; refund: CustomerRefund }>;
  companies(): Promise<Company[]>;
  invoices(companyId: string, status?: InvoiceStatus): Promise<{ invoices: InvoiceRow[] }>;
  invoice(companyId: string, id: string): Promise<Invoice>;
  journal(companyId: string, id: string): Promise<InvoiceJournal>;
  approveInvoice(
    companyId: string,
    id: string,
    idempotencyKey: string,
    sodException?: { reason: string },
  ): Promise<ApprovedInvoice>;
  /** T-0487: the stored PDF versions (404 when none is stored). */
  /**
   * `email_recipients_changed`: the invoice email waits for a person to confirm its changed
   * recipients (T-0508 security review 1 L-3; no addresses here).
   */
  pdfVersions(
    companyId: string,
    id: string,
  ): Promise<{ versions: PdfVersion[]; email_recipients_changed?: boolean }>;
  /** T-0508 security review 1: the held email's new recipients (ar.invoice.pdf_review, step-up). */
  heldEmailRecipients(companyId: string, id: string): Promise<HeldEmailRecipients>;
  /** T-0508 security re-review 3: the undelivered invoice email, or null. */
  undeliveredEmail(
    companyId: string,
    id: string,
  ): Promise<{ undelivered: UndeliveredEmail | null }>;
  /** Confirms the recipients shown and sends the held email to them (one key per view). */
  confirmHeldEmailRecipients(
    companyId: string,
    id: string,
    recipientsDigest: string,
    idempotencyKey: string,
  ): Promise<{ confirmed: boolean; replayed: boolean }>;
  /** T-0487: the review view of a legacy PDF (ar.invoice.pdf_review). */
  pdfReview(companyId: string, id: string): Promise<PdfReview>;
  /** T-0487: record the decision (step-up; one Idempotency-Key per form). */
  decidePdfReview(
    companyId: string,
    id: string,
    body: PdfReviewDecision,
    idempotencyKey: string,
  ): Promise<{
    review: PdfReviewRecord;
    requested: 'invoice_email' | 'reissue_only' | null;
    replayed: boolean;
  }>;
  previewBatch(body: BatchRequest, idempotencyKey: string): Promise<Batch>;
  batch(companyId: string, id: string): Promise<Batch>;
  approveBatch(companyId: string, id: string): Promise<Batch>;
}

export function createSalesClient(env: Pick<AppEnv, 'apiBase' | 'fetch'>): SalesClient {
  async function send<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ): Promise<T> {
    const res = await env.fetch(`${env.apiBase}${path}`, {
      method,
      credentials: 'same-origin',
      headers:
        body === undefined
          ? { accept: 'application/json', ...extra }
          : { accept: 'application/json', 'content-type': 'application/json', ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new AdminApiError(res.status, data);
    return data as T;
  }
  const get = <T>(path: string) => send<T>('GET', path);
  const seg = encodeURIComponent;
  const co = (companyId: string) => `company_id=${seg(companyId)}`;
  return {
    receipts: (companyId) => get(`/ar/receipts?${co(companyId)}&unallocated=true`),
    allocate: (receiptId, body, key) =>
      send('POST', `/ar/receipts/${seg(receiptId)}/allocations`, body, { 'idempotency-key': key }),
    paymentStatus: (companyId, invoiceId) =>
      get(`/ar/invoices/${seg(invoiceId)}/payment-status?${co(companyId)}`),
    createCreditNote: (id, body) => send('PUT', `/ar/credit-notes/${seg(id)}`, body),
    creditNote: (companyId, id) => get(`/ar/credit-notes/${seg(id)}?${co(companyId)}`),
    creditNoteJournal: (companyId, id) =>
      get(`/ar/credit-notes/${seg(id)}/journal?${co(companyId)}`),
    approveCreditNote: (companyId, id) =>
      send('POST', `/ar/credit-notes/${seg(id)}/approve?${co(companyId)}`, {}),
    partyCredit: (companyId, partyId) => get(`/ar/parties/${seg(partyId)}/credit?${co(companyId)}`),
    createRefund: (id, body) => send('PUT', `/ar/refunds/${seg(id)}`, body),
    refund: (companyId, id) => get(`/ar/refunds/${seg(id)}?${co(companyId)}`),
    refundJournal: (companyId, id) => get(`/ar/refunds/${seg(id)}/journal?${co(companyId)}`),
    approveRefund: (companyId, id) =>
      send('POST', `/ar/refunds/${seg(id)}/approve?${co(companyId)}`, {}),
    cancelRefund: (companyId, id, key) =>
      send(
        'POST',
        `/ar/refunds/${seg(id)}/cancel?${co(companyId)}`,
        {},
        { 'idempotency-key': key },
      ),
    checkRefundAtStripe: (companyId, id) =>
      send('POST', `/ar/refunds/${seg(id)}/stripe-check?${co(companyId)}`, {}),
    askRefundResend: (companyId, id, resendId, reason) =>
      send('PUT', `/ar/refunds/${seg(id)}/stripe-resends/${seg(resendId)}?${co(companyId)}`, {
        reason,
      }),
    confirmRefundResend: (companyId, id, resendId) =>
      send(
        'POST',
        `/ar/refunds/${seg(id)}/stripe-resends/${seg(resendId)}/confirm?${co(companyId)}`,
        {},
      ),
    companies: () => get('/companies'),
    invoices: (companyId, status) =>
      get(`/ar/invoices?company_id=${seg(companyId)}${status ? `&status=${seg(status)}` : ''}`),
    invoice: (companyId, id) => get(`/ar/invoices/${seg(id)}?company_id=${seg(companyId)}`),
    journal: (companyId, id) => get(`/ar/invoices/${seg(id)}/journal?company_id=${seg(companyId)}`),
    approveInvoice: (companyId, id, key, sodException) =>
      send(
        'POST',
        `/ar/invoices/${seg(id)}/approve?${co(companyId)}`,
        sodException ? { sod_exception: sodException } : {},
        { 'idempotency-key': key },
      ),
    pdfVersions: (companyId, id) => get(`/ar/invoices/${seg(id)}/pdf/versions?${co(companyId)}`),
    pdfReview: (companyId, id) => get(`/ar/invoices/${seg(id)}/pdf/review?${co(companyId)}`),
    undeliveredEmail: (companyId, id) =>
      get(`/ar/invoices/${seg(id)}/email/undelivered?${co(companyId)}`),
    heldEmailRecipients: (companyId, id) =>
      get(`/ar/invoices/${seg(id)}/pdf/review/recipients?${co(companyId)}`),
    confirmHeldEmailRecipients: (companyId, id, digest, key) =>
      send(
        'POST',
        `/ar/invoices/${seg(id)}/pdf/review/recipients?${co(companyId)}`,
        { email_recipients_digest: digest },
        { 'idempotency-key': key },
      ),
    decidePdfReview: (companyId, id, body, key) =>
      send('POST', `/ar/invoices/${seg(id)}/pdf/review?${co(companyId)}`, body, {
        'idempotency-key': key,
      }),
    previewBatch: (body, key) =>
      send('POST', '/ar/batches/preview', body, { 'idempotency-key': key }),
    batch: (companyId, id) => get(`/ar/batches/${seg(id)}?company_id=${seg(companyId)}`),
    approveBatch: (companyId, id) =>
      send('POST', `/ar/batches/${seg(id)}/approve?company_id=${seg(companyId)}`, {}),
  };
}
