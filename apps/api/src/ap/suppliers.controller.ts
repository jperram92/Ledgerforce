/**
 * Suppliers added in LedgerForce (T-0538 AC-5, ADR-0153 point 1, DL-1852): Purchases → Suppliers.
 *
 * - GET /suppliers?company_id[&include_archived] and GET /suppliers/:id?company_id (parties.read).
 * - GET /suppliers/:id/bank-status?company_id (parties.bank_account.read): none, awaiting
 *   verification, cooling off until, or verified ending in the last three characters; never more.
 * - POST /suppliers (parties.manage, Idempotency-Key; a repeat of the key returns the same supplier,
 *   200). The same ABN answers 409 party_exists with the matches, always; the same name without an
 *   ABN answers 409 unless `confirm_different_business` is true (audited).
 * - POST /suppliers/:id/supplier-role (parties.manage, Idempotency-Key): an existing party
 *   (usually a customer) gets the supplier role and profile; there is no second record. The body
 *   names the record's legal name (`confirm_legal_name`) as shown to the person; otherwise 422
 *   confirm_record (never merged on a match alone).
 * - A second supplier with an ABN already recorded needs `same_abn_reason` (DL-1865); audited.
 * - PATCH /suppliers/:id (parties.manage, Idempotency-Key); Salesforce-owned fields of a linked
 *   party answer 422 salesforce_owned.
 * - POST /suppliers/:id/archive and /restore (parties.manage, Idempotency-Key); no delete.
 * Bank details are entered and verified on the existing routes (bank-detail changes, SoD).
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  addSupplierRole,
  archiveSupplier,
  createSupplier,
  getSupplier,
  listSuppliers,
  restoreSupplier,
  SupplierError,
  supplierBankStatus,
  updateSupplier,
  type SupplierAddress,
  type SupplierView,
} from '@ledgerforce/ap';
import type { Response } from 'express';
import { RequirePermission } from '../authz/permission.decorator.ts';
import { requireKey } from '../settings/settings-common.ts';
import { AuditTrail, TenantTx } from '../tenancy/tenant-tx.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bad = (message: string): never => {
  throw new BadRequestException({ error: 'invalid_supplier', message });
};
const obj = (v: unknown) =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
const uuid = (v: unknown, name: string): string =>
  typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : bad(`${name} must be a uuid`);
const optStr = (v: unknown, name: string): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length > 300) bad(`${name} must be a string`);
  return v as string;
};

const refusal = (e: unknown): never => {
  if (!(e instanceof SupplierError)) throw e;
  if (e.code === 'NOT_FOUND') throw new NotFoundException({ error: 'not_found' });
  if (e.code === 'PARTY_EXISTS') {
    throw new ConflictException({
      error: 'party_exists',
      message: e.message,
      matches: e.matches.map((m) => ({
        party_id: m.partyId,
        legal_name: m.legalName,
        trading_name: m.tradingName,
        abn: m.abn,
        roles: m.roles,
        status: m.status,
        match: m.match,
      })),
    });
  }
  throw new UnprocessableEntityException({
    error: e.code.toLowerCase(),
    message: e.message,
    problems: e.problems,
  });
};

const addressOf = (v: unknown): SupplierAddress | undefined => {
  if (v === undefined || v === null) return undefined;
  const a = obj(v);
  const line1 = optStr(a['line1'], 'address.line1') ?? '';
  const line2 = optStr(a['line2'], 'address.line2');
  const city = optStr(a['city'], 'address.city');
  const state = optStr(a['state'], 'address.state');
  const postcode = optStr(a['postcode'], 'address.postcode');
  const country = optStr(a['country'], 'address.country');
  return {
    line1,
    ...(line2 !== undefined ? { line2 } : {}),
    ...(city !== undefined ? { city } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(postcode !== undefined ? { postcode } : {}),
    ...(country !== undefined ? { country } : {}),
  };
};
const contactOf = (v: unknown) => {
  if (v === undefined || v === null) return undefined;
  const c = obj(v);
  return {
    name: optStr(c['name'], 'remittance_contact.name') ?? '',
    email: optStr(c['email'], 'remittance_contact.email') ?? '',
  };
};

const viewOf = (s: SupplierView) => ({
  id: s.partyId,
  legal_name: s.legalName,
  trading_name: s.tradingName,
  abn: s.abn,
  abn_missing: s.abnMissing,
  same_abn_reason: s.sameAbnReason,
  roles: s.roles,
  status: s.status,
  posting_profile: s.profileCode,
  salesforce_linked: s.salesforceLinked,
  address: s.address,
  remittance_contact: s.remittanceContact,
});

@Controller('suppliers')
export class SuppliersController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
  ) {}

  @Get()
  @RequirePermission('parties.read')
  async list(
    @Query('company_id') companyId: string | undefined,
    @Query('include_archived') includeArchived: string | undefined,
  ) {
    const rows = await listSuppliers(this.tx.get(), uuid(companyId, 'company_id'), {
      includeArchived: includeArchived === 'true',
    });
    return { suppliers: rows.map(viewOf) };
  }

  @Get(':id')
  @RequirePermission('parties.read')
  async get(@Param('id') id: string, @Query('company_id') companyId: string | undefined) {
    const s = await getSupplier(this.tx.get(), uuid(companyId, 'company_id'), uuid(id, 'id')).catch(
      refusal,
    );
    return viewOf(s);
  }

  @Get(':id/bank-status')
  @RequirePermission('parties.bank_account.read')
  async bankStatus(@Param('id') id: string, @Query('company_id') companyId: string | undefined) {
    const trx = this.tx.get();
    const s = await getSupplier(trx, uuid(companyId, 'company_id'), uuid(id, 'id')).catch(refusal);
    const b = await supplierBankStatus(trx, s.partyId);
    return {
      state: b.state,
      last3: 'last3' in b ? b.last3 : null,
      payable_from: b.state === 'cooling_off' ? (b.payableFrom?.toISOString() ?? null) : null,
    };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('parties.manage')
  async create(
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = obj(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const confirm = b['confirm_different_business'];
    if (confirm !== undefined && typeof confirm !== 'boolean') {
      bad('confirm_different_business must be true or false');
    }
    const tradingName = optStr(b['trading_name'], 'trading_name');
    const abn = optStr(b['abn'], 'abn');
    const address = addressOf(b['address']);
    const remittanceContact = contactOf(b['remittance_contact']);
    const profileCode = optStr(b['posting_profile'], 'posting_profile');
    const sameAbnReason = optStr(b['same_abn_reason'], 'same_abn_reason');
    const trx = this.tx.get();
    const r = await createSupplier(trx, companyId, {
      legalName: optStr(b['legal_name'], 'legal_name') ?? '',
      ...(tradingName !== undefined ? { tradingName } : {}),
      ...(abn !== undefined ? { abn } : {}),
      ...(address ? { address } : {}),
      ...(remittanceContact ? { remittanceContact } : {}),
      ...(profileCode !== undefined ? { profileCode } : {}),
      confirmDifferentBusiness: confirm === true,
      ...(sameAbnReason !== undefined ? { sameAbnReason } : {}),
      creationKey: key as string,
    }).catch(refusal);
    const s = await getSupplier(trx, companyId, r.partyId);
    if (r.replayed) res.status(200);
    else
      this.audit.describe({
        entityType: 'party',
        entityId: r.partyId,
        after: {
          ...viewOf(s),
          confirm_different_business: confirm === true,
        },
      });
    return { ...viewOf(s), replayed: r.replayed };
  }

  @Post(':id/supplier-role')
  @HttpCode(200)
  @RequirePermission('parties.manage')
  async addRole(
    @Headers('idempotency-key') key: string | undefined,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = obj(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const profileCode = optStr(b['posting_profile'], 'posting_profile');
    const confirmLegalName = optStr(b['confirm_legal_name'], 'confirm_legal_name');
    const trx = this.tx.get();
    await addSupplierRole(trx, companyId, uuid(id, 'id'), {
      ...(profileCode !== undefined ? { profileCode } : {}),
      ...(confirmLegalName !== undefined ? { confirmLegalName } : {}),
    }).catch(refusal);
    const s = await getSupplier(trx, companyId, uuid(id, 'id'));
    this.audit.describe({
      entityType: 'party',
      entityId: s.partyId,
      after: { ...viewOf(s), confirmed_legal_name: confirmLegalName ?? null },
    });
    return viewOf(s);
  }

  @Patch(':id')
  @HttpCode(200)
  @RequirePermission('parties.manage')
  async update(
    @Headers('idempotency-key') key: string | undefined,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = obj(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const partyId = uuid(id, 'id');
    const trx = this.tx.get();
    const before = await getSupplier(trx, companyId, partyId).catch(refusal);
    const legalName = optStr(b['legal_name'], 'legal_name');
    const profileCode = optStr(b['posting_profile'], 'posting_profile');
    const address = addressOf(b['address']);
    const remittanceContact = contactOf(b['remittance_contact']);
    await updateSupplier(trx, companyId, partyId, {
      ...(legalName !== undefined ? { legalName } : {}),
      ...('trading_name' in b
        ? { tradingName: optStr(b['trading_name'], 'trading_name') ?? null }
        : {}),
      ...('abn' in b ? { abn: optStr(b['abn'], 'abn') ?? null } : {}),
      ...(address ? { address } : {}),
      ...(remittanceContact ? { remittanceContact } : {}),
      ...(profileCode !== undefined ? { profileCode } : {}),
      ...(typeof b['same_abn_reason'] === 'string'
        ? { sameAbnReason: optStr(b['same_abn_reason'], 'same_abn_reason') as string }
        : {}),
    }).catch(refusal);
    const s = await getSupplier(trx, companyId, partyId);
    this.audit.describe({
      entityType: 'party',
      entityId: partyId,
      before: viewOf(before),
      after: viewOf(s),
    });
    return viewOf(s);
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('parties.manage')
  async archive(
    @Headers('idempotency-key') key: string | undefined,
    @Param('id') id: string,
    @Query('company_id') companyId: string | undefined,
  ) {
    return this.setStatus(key, id, companyId, 'archived');
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('parties.manage')
  async restore(
    @Headers('idempotency-key') key: string | undefined,
    @Param('id') id: string,
    @Query('company_id') companyId: string | undefined,
  ) {
    return this.setStatus(key, id, companyId, 'active');
  }

  private async setStatus(
    key: string | undefined,
    id: string,
    companyId: string | undefined,
    to: 'active' | 'archived',
  ) {
    requireKey(key);
    const cid = uuid(companyId, 'company_id');
    const partyId = uuid(id, 'id');
    const trx = this.tx.get();
    const before = await getSupplier(trx, cid, partyId).catch(refusal);
    if (before.status !== to) {
      await (to === 'archived' ? archiveSupplier : restoreSupplier)(trx, cid, partyId).catch(
        refusal,
      );
      this.audit.describe({
        entityType: 'party',
        entityId: partyId,
        before: { status: before.status },
        after: { status: to },
      });
    }
    return viewOf(await getSupplier(trx, cid, partyId));
  }
}
