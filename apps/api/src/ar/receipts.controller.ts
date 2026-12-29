/**
 * Customer receipts over HTTP (T-0046, UC-03, DL-0274). POST /ar/receipts records, posts and
 * allocates a receipt (ar.receipt.record, idempotency key; 201 new / 200 replay);
 * POST /ar/receipts/:id/allocations allocates an unallocated receipt later (Idempotency-Key
 * required since T-0151: a repeat replays, DL-0490); GET /ar/receipts lists receipts with their
 * unallocated amount (ar.read, T-0151);
 * GET /ar/invoices/:id/payment-status reads Paid / Partially paid (ar.read).
 * T-0124 (DL-1860): an allocation names `invoice_id` or `opening_item_id` (an invoice brought over
 * from the old system); GET /ar/open-items lists what customers still owe, both kinds (ar.read).
 * T-0537 (DL-1856): a receipt or allocation dated after today anywhere (UTC+14, no company time
 * zone is stored) is refused; one dated before its invoice is refused by the ar module.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  allocateReceipt,
  invoicePaymentStatus,
  listReceipts,
  openItemsOf,
  similarReceipts,
  ReceiptError,
  recordReceipt,
  type AllocationTarget,
  type DocumentOutbox,
  type ReceiptView,
} from '@ledgerforce/ar';
import { listCompanyBankAccounts } from '@ledgerforce/bank';
import { requestPaymentLinkCheck } from '@ledgerforce/connector-stripe';
import { AllocationError, PostingError, type PostingOutbox } from '@ledgerforce/ledger';
import type { Request, Response } from 'express';
import { principalOf, tokenPrincipalOf } from '../auth/session-tenant-resolver.ts';
import { RequirePermission } from '../authz/permission.decorator.ts';
import { AuditTrail, TenantTx } from '../tenancy/tenant-tx.ts';
import type { Clock } from '../auth/session.service.ts';
import { CLOCK, DOCUMENT_OUTBOX, POSTING_OUTBOX } from '../tokens.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const METHODS = ['eft', 'cheque', 'cash', 'card'] as const;

const bad = (message: string): never => {
  throw new BadRequestException({ error: 'invalid_receipt', message });
};
const refusal = (e: unknown): never => {
  if (e instanceof ReceiptError && e.code === 'RECEIPT_NOT_FOUND') {
    throw new NotFoundException({ error: 'not_found', message: 'receipt not found' });
  }
  if (e instanceof ReceiptError || e instanceof PostingError || e instanceof AllocationError) {
    throw new UnprocessableEntityException({ error: e.code, message: e.message });
  }
  throw e;
};
const obj = (v: unknown) =>
  (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
const uuid = (v: unknown, name: string): string =>
  typeof v === 'string' && UUID.test(v) ? v : bad(`${name} must be a uuid`);
const str = (v: unknown, name: string): string =>
  typeof v === 'string' ? v : bad(`${name} is required`);

const AMOUNT = /^\d{1,15}(\.\d{1,2})?$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayWords = (d: string) =>
  `${String(Number(d.slice(8, 10)))} ${MONTHS[Number(d.slice(5, 7)) - 1] ?? ''} ${d.slice(0, 4)}`;

/** An allocation's target: exactly one of invoice_id and opening_item_id (T-0124). */
function targetOf(o: Record<string, unknown>, at: string): AllocationTarget {
  const inv = o['invoice_id'];
  const opening = o['opening_item_id'];
  if (inv !== undefined && opening !== undefined)
    return bad(`${at} names invoice_id or opening_item_id, not both`);
  if (opening !== undefined) return { openingItemId: uuid(opening, `${at}opening_item_id`) };
  return { invoiceId: uuid(inv, `${at}invoice_id`) };
}

const viewOf = (r: ReceiptView) => ({
  id: r.receiptId,
  receipt_no: r.receiptNo,
  entry_id: r.entryId,
  replayed: r.replayed,
  amount: r.amount,
  unallocated: r.unallocated,
});

@Controller('ar')
export class ArReceiptsController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    @Inject(DOCUMENT_OUTBOX) private readonly documents: DocumentOutbox | null,
    // T-0501 security review M1 (DL-1794): the receipt's entry raises ledger.entry.posted, so a
    // payment link emailed for the old amount is switched off.
    @Inject(POSTING_OUTBOX) private readonly posting: PostingOutbox | null,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** T-0537: refused when after today anywhere (UTC+14), so a real Australian today never is. */
  private notFuture(date: string, what: string): void {
    const latest = new Date(this.clock.now().getTime() + 14 * 3_600_000).toISOString().slice(0, 10);
    if (date > latest)
      throw new UnprocessableEntityException({
        error: 'RECEIPT_DATE_IN_FUTURE',
        message: `The ${what} ${dayWords(date)} is after today. Enter the day the money arrived.`,
      });
  }

  @Post('receipts')
  @HttpCode(201)
  @RequirePermission('ar.receipt.record')
  async record(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    if (!key || key.length > 200)
      throw new BadRequestException({ error: 'idempotency_key_required' });
    const b = obj(body);
    const method = str(b['method'], 'method');
    if (!(METHODS as readonly string[]).includes(method))
      bad(`method must be one of ${METHODS.join(', ')}`);
    const date = str(b['receipt_date'], 'receipt_date');
    if (!DATE.test(date)) bad('receipt_date must be YYYY-MM-DD');
    this.notFuture(date, 'payment date');
    const deposit = obj(b['deposit_to']);
    const allocations = Array.isArray(b['allocations']) ? (b['allocations'] as unknown[]) : [];
    const createdBy = principalOf(req)?.userId ?? tokenPrincipalOf(req)?.userId;
    const r = await recordReceipt(
      this.tx.get(),
      {
        companyId: uuid(b['company_id'], 'company_id'),
        partyId: uuid(b['party_id'], 'party_id'),
        receiptDate: date,
        amount: str(b['amount'], 'amount'),
        method: method as (typeof METHODS)[number],
        depositTo:
          deposit['undeposited'] === true
            ? { undeposited: true }
            : { accountId: uuid(deposit['account_id'], 'deposit_to.account_id') },
        ...(typeof b['reference'] === 'string' ? { reference: b['reference'] } : {}),
        idempotencyKey: key,
        ...(createdBy ? { createdBy } : {}),
        allocations: allocations.map((a) => ({
          ...targetOf(obj(a), 'allocations[].'),
          amount: str(obj(a)['amount'], 'allocations[].amount'),
        })),
      },
      this.posting ? { outbox: this.posting } : {},
    ).catch(refusal);
    if (r.replayed) res.status(200);
    else
      this.audit.describe({
        entityType: 'customer_receipt',
        entityId: r.receiptId,
        after: viewOf(r),
      });
    return viewOf(r);
  }

  @Get('receipts')
  @RequirePermission('ar.read')
  async list(@Query('company_id') companyId: unknown, @Query('unallocated') unallocated: unknown) {
    if (unallocated !== undefined && unallocated !== 'true' && unallocated !== 'false')
      bad('unallocated must be true or false');
    const rows = await listReceipts(this.tx.get(), {
      companyId: uuid(companyId, 'company_id'),
      unallocatedOnly: unallocated === 'true',
    });
    return {
      receipts: rows.map((r) => ({
        id: r.receiptId,
        receipt_no: r.receiptNo,
        party_id: r.partyId,
        party_name: r.partyName,
        receipt_date: r.receiptDate,
        method: r.method,
        reference: r.reference,
        amount: r.amount,
        unallocated: r.unallocated,
      })),
    };
  }

  @Post('receipts/:id/allocations')
  @HttpCode(200)
  @RequirePermission('ar.receipt.record')
  async allocate(
    @Headers('idempotency-key') key: string | undefined,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    if (!key || key.length > 200)
      throw new BadRequestException({ error: 'idempotency_key_required' });
    const b = obj(body);
    const date = str(b['allocation_date'], 'allocation_date');
    if (!DATE.test(date)) bad('allocation_date must be YYYY-MM-DD');
    this.notFuture(date, 'allocation date');
    const r = await allocateReceipt(this.tx.get(), {
      companyId: uuid(b['company_id'], 'company_id'),
      receiptId: uuid(id, 'id'),
      ...targetOf(b, ''),
      amount: str(b['amount'], 'amount'),
      allocationDate: date,
      idempotencyKey: key,
    }).catch(refusal);
    if (!r.replayed) {
      this.audit.describe({
        entityType: 'customer_receipt',
        entityId: r.receiptId,
        after: viewOf(r),
      });
      // An allocation posts no entry: ask the worker to switch off a link that is now for more
      // than is owed (T-0501, RQ-0265 F9).
      if (this.documents) {
        await requestPaymentLinkCheck(
          this.tx.get(),
          this.documents,
          uuid(b['company_id'], 'company_id'),
        );
      }
    }
    return viewOf(r);
  }

  /**
   * Where a payment can be deposited (T-0537): the company's active bank accounts, masked, with
   * the GL account the receipt debits (`deposit_to.account_id`). Undeposited funds is not offered
   * (RQ-0274 F1: no page banks undeposited receipts yet).
   */
  @Get('deposit-accounts')
  @RequirePermission('ar.receipt.record')
  async depositAccounts(@Query('company_id') companyId: unknown) {
    const list = await listCompanyBankAccounts(this.tx.get(), uuid(companyId, 'company_id'));
    return {
      accounts: list
        .filter((a) => a.status === 'active')
        .map((a) => ({
          id: a.id,
          name: a.name,
          account_number: a.accountNumber,
          gl_account_id: a.glAccountId,
        })),
    };
  }

  /** Receipts that may be the same payment (T-0537): same customer and amount, within 7 days. */
  @Get('receipts/similar')
  @RequirePermission('ar.read')
  async similar(
    @Query('company_id') companyId: unknown,
    @Query('party_id') partyId: unknown,
    @Query('amount') amount: unknown,
    @Query('date') date: unknown,
  ) {
    if (typeof amount !== 'string' || !AMOUNT.test(amount))
      bad('amount must be a decimal with at most 2 places');
    if (typeof date !== 'string' || !DATE.test(date)) bad('date must be YYYY-MM-DD');
    const rows = await similarReceipts(this.tx.get(), {
      companyId: uuid(companyId, 'company_id'),
      partyId: uuid(partyId, 'party_id'),
      amount: amount as string,
      date: date as string,
    });
    return {
      receipts: rows.map((r) => ({
        id: r.receiptId,
        receipt_no: r.receiptNo,
        receipt_date: r.receiptDate,
        amount: r.amount,
        method: r.method,
        reference: r.reference,
        stripe: r.stripe,
        matched: r.matched,
      })),
    };
  }

  /** What customers still owe (T-0124, T-0537): posted invoices and opening AR items, oldest first. */
  @Get('open-items')
  @RequirePermission('ar.read')
  async openItems(
    @Query('company_id') companyId: unknown,
    @Query('party_id') partyId: unknown,
    @Query('amount') amount: unknown,
  ) {
    if (amount !== undefined && (typeof amount !== 'string' || !AMOUNT.test(amount)))
      bad('amount must be a decimal with at most 2 places');
    const rows = await openItemsOf(this.tx.get(), {
      companyId: uuid(companyId, 'company_id'),
      ...(partyId === undefined ? {} : { partyId: uuid(partyId, 'party_id') }),
      ...(typeof amount === 'string' ? { amount } : {}),
    });
    return {
      items: rows.map((i) => ({
        kind: i.kind,
        id: i.id,
        document_no: i.documentNo,
        document_date: i.documentDate,
        due_date: i.dueDate,
        party_id: i.partyId,
        party_name: i.partyName,
        amount: i.amount,
        open: i.open,
      })),
    };
  }

  @Get('invoices/:id/payment-status')
  @RequirePermission('ar.read')
  async paymentStatus(@Param('id') id: string, @Query('company_id') companyId: string | undefined) {
    return invoicePaymentStatus(this.tx.get(), uuid(companyId, 'company_id'), uuid(id, 'id')).catch(
      refusal,
    );
  }
}
