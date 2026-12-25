/**
 * Customer receipts over HTTP (T-0046, UC-03, DL-0274). POST /ar/receipts records, posts and
 * allocates a receipt (ar.receipt.record, idempotency key; 201 new / 200 replay);
 * POST /ar/receipts/:id/allocations allocates an unallocated receipt later (Idempotency-Key
 * required since T-0151: a repeat replays, DL-0490); GET /ar/receipts lists receipts with their
 * unallocated amount (ar.read, T-0151);
 * GET /ar/invoices/:id/payment-status reads Paid / Partially paid (ar.read).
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
  ReceiptError,
  recordReceipt,
  type DocumentOutbox,
  type ReceiptView,
} from '@ledgerforce/ar';
import { requestPaymentLinkCheck } from '@ledgerforce/connector-stripe';
import { AllocationError, PostingError, type PostingOutbox } from '@ledgerforce/ledger';
import type { Request, Response } from 'express';
import { principalOf, tokenPrincipalOf } from '../auth/session-tenant-resolver.ts';
import { RequirePermission } from '../authz/permission.decorator.ts';
import { AuditTrail, TenantTx } from '../tenancy/tenant-tx.ts';
import { DOCUMENT_OUTBOX, POSTING_OUTBOX } from '../tokens.ts';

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
  ) {}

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
          invoiceId: uuid(obj(a)['invoice_id'], 'allocations[].invoice_id'),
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
    const r = await allocateReceipt(this.tx.get(), {
      companyId: uuid(b['company_id'], 'company_id'),
      receiptId: uuid(id, 'id'),
      invoiceId: uuid(b['invoice_id'], 'invoice_id'),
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

  @Get('invoices/:id/payment-status')
  @RequirePermission('ar.read')
  async paymentStatus(@Param('id') id: string, @Query('company_id') companyId: string | undefined) {
    return invoicePaymentStatus(this.tx.get(), uuid(companyId, 'company_id'), uuid(id, 'id')).catch(
      refusal,
    );
  }
}
