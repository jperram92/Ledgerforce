/**
 * Supplier payment batches over HTTP (T-0054, UC-06, design §6.5 rule 1, DL-0291). Thin: validates
 * and calls @ledgerforce/ap. PUT /ap/payment-batches/:id builds a batch from the bills due by a
 * date (client-chosen id; SoD step payment_batch.create recorded against it). POST
 * /ap/payment-batches/:id/release needs a fresh step-up (ADR-0025) and passes the SoD engine with
 * the batch total read from the database: creator ≠ releaser (SOD_BATCH_SELF_RELEASE) and, above
 * the two-releaser threshold, nobody releases twice (SOD_BATCH_SAME_RELEASER).
 * POST /ap/payment-batches/:id/aba returns the ABA (Cemtex) file of a released batch as an
 * attachment (T-0056, DL-0292): it unseals account numbers, so it is a POST — audited like a
 * mutation — and needs ap.payment_batch.release; it can be repeated, and each file produced is
 * recorded (app.payment_batch_bank_file, T-0241), after which the batch can never be cancelled.
 * POST /ap/payment-batches/:id/confirm records the bank's confirmation of a released batch
 * (T-0057, DL-0304): GP-009 posts (one entry per batch) with its `ledger.entry.posted` outbox
 * event in the same transaction — the event sends the remittance advices — so the route answers
 * 503 queue_not_configured without the posting queue. It needs ap.payment_batch.release (only
 * releasers record that the money left the bank); design §6.5 has no SoD rule for it. A repeat
 * returns the first confirmation (replayed).
 * POST /ap/payment-batches/:id/cancel cancels a draft or partially released batch with a reason
 * (T-0241, ADR-0116): ap.payment_batch.cancel (Owner, AP Clerk, Approver), a fresh step-up, no SoD
 * step (a cancel lets no money out; the rebuilt batch is a new SoD subject), Idempotency-Key
 * required (not stored: idempotent by state), audited once. Released or with a bank file: 422.
 */
import {
  BadRequestException,
  Inject,
  Body,
  NotFoundException,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  AbaExportError,
  cancelPaymentBatch,
  confirmPaymentBatch,
  createPaymentBatch,
  exportPaymentBatchAba,
  getPaymentBatch,
  listPaymentBatches,
  PaymentBatchError,
  paymentBatchNames,
  type PaymentBatchNames,
  paymentProposal,
  type PaymentProposal,
  listBatchRemittances,
  requestRemittanceResend,
  releasePaymentBatch,
  type PaymentBatchView,
  type PaymentConfirmationView,
} from '@ledgerforce/ap';
import type { PostingOutbox } from '@ledgerforce/ledger';
import type { Kms } from '@ledgerforce/shared/crypto';
import type { Request, Response } from 'express';
import { principalOf, tokenPrincipalOf } from '../auth/session-tenant-resolver.ts';
import { RequirePermission, RequireStepUp } from '../authz/permission.decorator.ts';
import { contentDispositionAttachment } from '../security/content-disposition.ts';
import { requireKey } from '../settings/settings-common.ts';
import { InvalidSodSubject, SoD, type SubjectFrom } from '../sod/sod.decorator.ts';
import { AuditTrail, TenantTx } from '../tenancy/tenant-tx.ts';
import { DOCUMENT_OUTBOX, KMS, POSTING_OUTBOX } from '../tokens.ts';
import type { DocumentOutbox } from '@ledgerforce/ar';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bad = (message: string): never => {
  throw new BadRequestException({ error: 'invalid_payment_batch', message });
};
const refusal = (e: unknown): never => {
  if (e instanceof PaymentBatchError && e.code === 'PROPOSAL_CHANGED') {
    // DL-1854: each seen item that changed, by name, so the page can show the new proposal.
    throw new UnprocessableEntityException({
      error: 'proposal_changed',
      message: e.message,
      changes: e.changes.map((x) => ({
        kind: x.kind,
        id: x.id,
        label: x.label,
        change: x.change,
        reason: x.reason,
        amount: x.amount,
      })),
    });
  }
  if (e instanceof PaymentBatchError || e instanceof AbaExportError) {
    throw new UnprocessableEntityException({ error: e.code, message: e.message });
  }
  throw e;
};
const obj = (v: unknown) =>
  (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
const uuid = (v: unknown, name: string): string =>
  typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : bad(`${name} must be a uuid`);
const str = (v: unknown, name: string): string =>
  typeof v === 'string' ? v : bad(`${name} is required`);
const actorOf = (req: Request) => principalOf(req)?.userId ?? tokenPrincipalOf(req)?.userId;

const AMOUNT = /^\d{1,15}(\.\d{1,4})?$/;
/** `seen` (DL-1854): lists of {<id field>, amount}; amounts are decimal strings. */
const seenList = <K extends string>(v: unknown, idField: K, name: string) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 2000) bad(`seen.${name} must be a list`);
  return (v as unknown[]).map((x) => {
    const o = obj(x);
    const amount = o['amount'];
    if (typeof amount !== 'string' || !AMOUNT.test(amount)) {
      bad(`seen.${name}[].amount must be a decimal string`);
    }
    return { id: uuid(o[idField], `seen.${name}[].${idField}`), amount: amount as string };
  });
};
const seenOf = (v: unknown) => {
  if (v === undefined) return undefined;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) bad('seen must be an object');
  const o = obj(v);
  return {
    bills: seenList(o['bills'], 'bill_id', 'bills').map((x) => ({
      billId: x.id,
      amount: x.amount,
    })),
    openingItems: seenList(o['opening_items'], 'opening_item_id', 'opening_items').map((x) => ({
      openingItemId: x.id,
      amount: x.amount,
    })),
    refunds: seenList(o['refunds'], 'refund_id', 'refunds').map((x) => ({
      refundId: x.id,
      amount: x.amount,
    })),
  };
};

const proposalOf = (pr: PaymentProposal) => ({
  due_by: pr.dueBy,
  payable_count: pr.payableCount,
  payable_total: pr.payableTotal,
  releases_required: pr.releasesRequired,
  two_releasers_above: pr.twoReleasersAbove,
  items: pr.items.map((i) => ({
    kind: i.kind,
    id: i.id,
    number: i.number,
    supplier_ref: i.supplierRef,
    party_id: i.partyId,
    party_name: i.partyName,
    abn_missing: i.abnMissing,
    due_date: i.dueDate,
    amount: i.amount,
    payable: i.payable,
    reason: i.reason,
    batch_no: i.batchNo,
    payable_from: i.payableFrom?.toISOString() ?? null,
  })),
});

const idFromParam: SubjectFrom = (req) => {
  const id = req.params.id;
  if (typeof id !== 'string' || !UUID.test(id)) throw new InvalidSodSubject();
  return { id: id.toLowerCase() };
};

/** The batch and its total from the database (the amount the two-releaser threshold applies to). */
const idWithTotal: SubjectFrom = async (req, trx) => {
  const { id } = await idFromParam(req, trx, 'payment_batch.release');
  const companyId = req.query['company_id'];
  if (typeof companyId !== 'string' || !UUID.test(companyId)) throw new InvalidSodSubject();
  const b = await getPaymentBatch(trx, companyId, id).catch(() => null);
  return { id, amount: b?.total ?? null };
};

const cancellationOf = (b: PaymentBatchView) =>
  b.cancellation
    ? {
        reason: b.cancellation.reason,
        status_before: b.cancellation.statusBefore,
        release_count: b.cancellation.releaseCount,
        cancelled_by: b.cancellation.cancelledBy,
        cancelled_at: b.cancellation.cancelledAt.toISOString(),
      }
    : null;

const viewOf = (b: PaymentBatchView) => ({
  id: b.batchId,
  batch_no: b.batchNo,
  status: b.status,
  payment_date: b.paymentDate,
  account_id: b.accountId,
  total: b.total,
  payment_count: b.paymentCount,
  releases_required: b.releasesRequired,
  releases: b.releases.map((r) => ({
    released_by: r.releasedBy,
    released_at: r.releasedAt.toISOString(),
  })),
  payments: b.payments.map((p) => ({
    bill_id: p.billId,
    party_id: p.partyId,
    amount: p.amount,
    bank_account_id: p.bankAccountId,
  })),
  excluded: b.excluded.map((x) => ({
    bill_id: x.billId,
    party_id: x.partyId,
    amount: x.amount,
    reason: x.reason,
    payable_from: x.payableFrom?.toISOString() ?? null,
  })),
  opening_items: b.openingItems.map((o) => ({
    opening_item_id: o.openingItemId,
    document_no: o.documentNo,
    party_id: o.partyId,
    amount: o.amount,
    bank_account_id: o.bankAccountId,
  })),
  excluded_opening_items: b.excludedOpeningItems.map((o) => ({
    opening_item_id: o.openingItemId,
    document_no: o.documentNo,
    party_id: o.partyId,
    amount: o.amount,
    reason: o.reason,
    payable_from: o.payableFrom?.toISOString() ?? null,
  })),
  confirmation: b.confirmation
    ? {
        entry_id: b.confirmation.entryId,
        confirmed_on: b.confirmation.confirmedOn,
        bank_reference: b.confirmation.bankReference,
        confirmed_by: b.confirmation.confirmedBy,
        confirmed_at: b.confirmation.confirmedAt.toISOString(),
      }
    : null,
  cancellation: cancellationOf(b),
  bank_file_count: b.bankFileCount,
});

/** The view with names instead of bare ids, payee accounts masked (T-0153, for T-0087). */
const namedViewOf = (b: PaymentBatchView, n: PaymentBatchNames) => {
  const v = viewOf(b);
  return {
    ...v,
    created_by: b.createdBy,
    created_by_name: b.createdBy === null ? null : (n.users.get(b.createdBy) ?? null),
    cancellation: v.cancellation
      ? {
          ...v.cancellation,
          cancelled_by_name:
            v.cancellation.cancelled_by === null
              ? null
              : (n.users.get(v.cancellation.cancelled_by) ?? null),
        }
      : null,
    releases: b.releases.map((r, i) => ({
      ...v.releases[i],
      released_by_name: r.releasedBy === null ? null : (n.users.get(r.releasedBy) ?? null),
    })),
    payments: b.payments.map((p, i) => {
      const a = n.accounts.get(p.bankAccountId);
      return {
        ...v.payments[i],
        bill_no: n.bills.get(p.billId) ?? null,
        party_name: n.parties.get(p.partyId) ?? null,
        bank_account: a ? { bsb: a.bsb, account_number: a.accountNumber } : null,
      };
    }),
    excluded: b.excluded.map((x, i) => ({
      ...v.excluded[i],
      bill_no: n.bills.get(x.billId) ?? null,
      party_name: n.parties.get(x.partyId) ?? null,
    })),
    opening_items: b.openingItems.map((o, i) => {
      const a = n.accounts.get(o.bankAccountId);
      return {
        ...v.opening_items[i],
        party_name: n.parties.get(o.partyId) ?? null,
        bank_account: a ? { bsb: a.bsb, account_number: a.accountNumber } : null,
      };
    }),
    excluded_opening_items: b.excludedOpeningItems.map((o, i) => ({
      ...v.excluded_opening_items[i],
      party_name: n.parties.get(o.partyId) ?? null,
    })),
  };
};

const confirmationOf = (c: PaymentConfirmationView) => ({
  batch_id: c.batchId,
  batch_no: c.batchNo,
  entry_id: c.entryId,
  confirmed_on: c.confirmedOn,
  bank_reference: c.bankReference,
  confirmed_by: c.confirmedBy,
  total: c.total,
  replayed: c.replayed,
  payments: c.payments.map((x) => ({
    bill_id: x.billId,
    bill_no: x.billNo,
    party_id: x.partyId,
    amount: x.amount,
  })),
  opening_items: c.openingItems.map((x) => ({
    opening_item_id: x.openingItemId,
    document_no: x.documentNo,
    party_id: x.partyId,
    amount: x.amount,
  })),
  remittance_missing: c.remittanceMissing,
});

@Controller('ap/payment-batches')
export class ApPaymentBatchesController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    @Inject(KMS) private readonly kms: Kms | null,
    @Inject(POSTING_OUTBOX) private readonly outbox: PostingOutbox | null,
    @Inject(DOCUMENT_OUTBOX) private readonly documents: DocumentOutbox | null,
  ) {}

  @Put(':id')
  @HttpCode(201)
  @RequirePermission('ap.payment_batch.create')
  @SoD('payment_batch.create', idFromParam)
  async create(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const b = obj(body);
    const by = actorOf(req);
    const seen = seenOf(b['seen']);
    const batch = await createPaymentBatch(this.tx.get(), {
      ...(seen ? { seen } : {}),
      companyId: uuid(b['company_id'], 'company_id'),
      id: uuid(id, 'id'),
      paymentDate: str(b['payment_date'], 'payment_date'),
      dueBy: str(b['due_by'], 'due_by'),
      accountId: uuid(b['account_id'], 'account_id'),
      ...(by ? { createdBy: by } : {}),
    }).catch(refusal);
    if (batch.replayed) res.status(200);
    else
      this.audit.describe({
        entityType: 'payment_batch',
        entityId: batch.batchId,
        after: { batch_no: batch.batchNo, total: batch.total, payment_count: batch.paymentCount },
      });
    return viewOf(batch);
  }

  /** The company's batches, newest first (T-0153): what the release screen lists. */
  @Get()
  @RequirePermission('ap.read')
  async list(@Query('company_id') companyId: string | undefined) {
    const rows = await listPaymentBatches(this.tx.get(), uuid(companyId, 'company_id'));
    return {
      batches: rows.map((b) => ({
        id: b.batchId,
        batch_no: b.batchNo,
        status: b.status,
        payment_date: b.paymentDate,
        total: b.total,
        payment_count: b.paymentCount,
        excluded_count: b.excludedCount,
        releases_required: b.releasesRequired,
        release_count: b.releaseCount,
        created_by_name: b.createdByName,
        created_at: b.createdAt.toISOString(),
        released_at: b.releasedAt?.toISOString() ?? null,
        confirmed_on: b.confirmedOn,
        days_awaiting_confirmation: b.daysAwaitingConfirmation,
        awaiting_confirmation_too_long: b.awaitingConfirmationTooLong,
      })),
    };
  }

  /**
   * What a batch built now would pay, and what it would not and why (ADR-0153 point 2): the rule
   * the create applies. Declared before `:id` so the path is not read as a batch id.
   */
  @Get('proposal')
  @RequirePermission('ap.read')
  async proposal(
    @Query('company_id') companyId: string | undefined,
    @Query('due_by') dueBy: string | undefined,
    @Query('include_not_due') includeNotDue: string | undefined,
  ) {
    const pr = await paymentProposal(this.tx.get(), {
      companyId: uuid(companyId, 'company_id'),
      dueBy: str(dueBy, 'due_by'),
      includeNotDue: includeNotDue === 'true',
    }).catch(refusal);
    return proposalOf(pr);
  }

  /** One batch with names (T-0153); a batch not in the caller's company is 404. */
  @Get(':id')
  @RequirePermission('ap.read')
  async get(@Param('id') id: string, @Query('company_id') companyId: string | undefined) {
    const trx = this.tx.get();
    const b = await getPaymentBatch(trx, uuid(companyId, 'company_id'), uuid(id, 'id')).catch(
      (e: unknown) => {
        if (e instanceof PaymentBatchError && e.code === 'INVALID_BATCH') {
          throw new NotFoundException({ error: 'not_found' });
        }
        return refusal(e);
      },
    );
    const remittances = await listBatchRemittances(trx, uuid(companyId, 'company_id'), b.batchId);
    return {
      ...namedViewOf(b, await paymentBatchNames(trx, b)),
      // T-0531 (ADR-0153 point 4): each advice attempt, recipients masked.
      remittances: remittances.map((r) => ({
        party_id: r.partyId,
        party_name: r.partyName,
        attempt: r.attempt,
        origin: r.origin,
        status: r.status,
        recipients: r.recipients,
        sent_by: r.sentBy,
        created_at: r.createdAt.toISOString(),
      })),
    };
  }

  /**
   * Ask for one supplier's remittance advice to be sent again (T-0531, ADR-0153 point 4): the
   * worker sends it with a new dedupe key. 202 when queued; a repeat of the key answers 200.
   */
  @Post(':id/remittances/:partyId/resend')
  @HttpCode(202)
  @RequirePermission('ap.payment_batch.release')
  async resend(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Param('id') id: string,
    @Param('partyId') partyId: string,
    @Query('company_id') companyId: string | undefined,
  ) {
    requireKey(key);
    if (!this.documents) throw new ServiceUnavailableException({ error: 'queue_not_configured' });
    const by = actorOf(req);
    const r = await requestRemittanceResend(
      this.tx.get(),
      {
        companyId: uuid(companyId, 'company_id'),
        batchId: uuid(id, 'id'),
        partyId: uuid(partyId, 'partyId'),
        requestKey: key as string,
        ...(by ? { requestedBy: by } : {}),
      },
      { outbox: this.documents },
    ).catch(refusal);
    if (r.replayed) res.status(200);
    else
      this.audit.describe({
        entityType: 'payment_batch',
        entityId: id.toLowerCase(),
        after: { remittance_resend_requested: partyId.toLowerCase() },
      });
    return r;
  }

  @Post(':id/release')
  @HttpCode(200)
  @RequirePermission('ap.payment_batch.release')
  @RequireStepUp(300)
  @SoD('payment_batch.release', idWithTotal)
  async release(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('company_id') companyId: string | undefined,
  ) {
    const by = actorOf(req);
    const b = await releasePaymentBatch(this.tx.get(), {
      companyId: uuid(companyId, 'company_id'),
      batchId: uuid(id, 'id'),
      ...(by ? { releasedBy: by } : {}),
    }).catch(refusal);
    this.audit.describe({
      entityType: 'payment_batch',
      entityId: b.batchId,
      after: {
        status: b.status,
        releases: b.releases.length,
        releases_required: b.releasesRequired,
      },
    });
    return viewOf(b);
  }

  /** Cancel an unreleased batch (T-0241, ADR-0116); see the file comment. */
  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('ap.payment_batch.cancel')
  @RequireStepUp(300)
  async cancel(
    @Req() req: Request,
    @Headers('idempotency-key') key: string | undefined,
    @Param('id') id: string,
    @Query('company_id') companyId: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const cid = uuid(companyId, 'company_id');
    const batchId = uuid(id, 'id');
    const reason = obj(body)['reason'];
    if (typeof reason !== 'string') bad('reason is required');
    const trx = this.tx.get();
    const before = await getPaymentBatch(trx, cid, batchId).catch((e: unknown) => {
      if (e instanceof PaymentBatchError && e.code === 'INVALID_BATCH') {
        throw new NotFoundException({ error: 'not_found' });
      }
      return refusal(e);
    });
    const by = actorOf(req);
    const b = await cancelPaymentBatch(trx, {
      companyId: cid,
      batchId,
      reason: reason as string,
      ...(by ? { cancelledBy: by } : {}),
    }).catch(refusal);
    if (!b.replayed) {
      this.audit.describe({
        entityType: 'payment_batch',
        entityId: b.batchId,
        before: { status: before.status, releases: before.releases.length },
        after: { status: b.status, cancellation: cancellationOf(b) },
      });
    }
    return { ...viewOf(b), replayed: b.replayed };
  }

  @Post(':id/aba')
  @HttpCode(200)
  @RequirePermission('ap.payment_batch.release')
  async aba(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
    @Query('company_id') companyId: string | undefined,
  ): Promise<string> {
    if (!this.kms) throw new ServiceUnavailableException({ error: 'kms_not_configured' });
    const by = actorOf(req);
    const file = await exportPaymentBatchAba(this.tx.get(), this.kms, {
      companyId: uuid(companyId, 'company_id'),
      batchId: uuid(id, 'id'),
      ...(by ? { exportedBy: by } : {}),
    }).catch(refusal);
    this.audit.describe({
      entityType: 'payment_batch',
      entityId: file.batchId,
      after: { aba_file: file.fileName, payment_count: file.paymentCount, total: file.total },
    });
    res.setHeader('Content-Type', 'text/plain; charset=us-ascii');
    // RFC 6266/8187 (T-0391, DL-1577): unchanged for the exporter's [A-Za-z0-9._-] names.
    res.setHeader('Content-Disposition', contentDispositionAttachment(file.fileName));
    res.setHeader('Cache-Control', 'no-store');
    return file.content;
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @RequirePermission('ap.payment_batch.release')
  async confirm(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('company_id') companyId: string | undefined,
    @Body() body: unknown,
  ) {
    const b = obj(body);
    const confirmedOn = str(b['confirmed_on'], 'confirmed_on');
    const ref = b['bank_reference'];
    if (ref !== undefined && ref !== null && typeof ref !== 'string') {
      bad('bank_reference must be a string');
    }
    if (!this.outbox) throw new ServiceUnavailableException({ error: 'queue_not_configured' });
    const by = actorOf(req);
    const c = await confirmPaymentBatch(
      this.tx.get(),
      {
        companyId: uuid(companyId, 'company_id'),
        batchId: uuid(id, 'id'),
        confirmedOn,
        // ADR-0153 point 3: not before the final release, not after today (report time zone).
        checkDates: true,
        ...(typeof ref === 'string' ? { bankReference: ref } : {}),
        ...(by ? { confirmedBy: by } : {}),
      },
      { outbox: this.outbox },
    ).catch(refusal);
    if (!c.replayed) {
      this.audit.describe({
        entityType: 'payment_batch',
        entityId: c.batchId,
        after: {
          entry_id: c.entryId,
          confirmed_on: c.confirmedOn,
          bank_reference: c.bankReference,
          total: c.total,
        },
      });
    }
    return confirmationOf(c);
  }
}
