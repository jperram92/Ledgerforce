/**
 * Tax settings and the standard tax codes over HTTP: setup wizard step 3 (T-0176, SS-PLAT-129,
 * ADR-0081, RQ-0161, RQ-0153). Routes:
 * - `GET /setup/tax?company_id=` (settings.read): the GST basis and BAS frequency in force
 *   today (tenant time zone), and the company's tax codes (rate as a decimal string).
 * - `PUT /setup/tax {company_id, effective_from, gst_basis, bas_frequency, credit_note_bas?}`
 *   (settings.tax.manage, Idempotency-Key, audited) through the tax module's setTaxSettings. The
 *   same values for the same month again answer 200 `changed:false` and write nothing.
 * - T-0298 (ADR-0131, ADR-0124, RQ-0223, DL-1226): `credit_note_bas` (`net` | `ato_adjustment`)
 *   is in the settings view; omitted keeps the value in force. Before saving, the tax module's
 *   creditNoteBasRefusal refuses 422 `CREDIT_NOTE_BAS_NEEDS_ACCRUALS` (ato_adjustment on cash)
 *   and `CREDIT_NOTE_BAS_NOT_PERIOD_START` (a change inside a BAS period).
 * - T-0357 (DL-1400): the PUT first takes the company's tax-settings lock (a transaction-scoped
 *   advisory lock), so concurrent PUTs of one company run one after the other and the refusal
 *   check always sees the other's committed row.
 * - `POST /setup/tax/codes/standard {company_id}` (settings.tax.manage, Idempotency-Key,
 *   audited) adds the standard Australian codes the company lacks (seedTaxCodes): 201 when some
 *   were added, 200 `{inserted:0}` otherwise.
 * - T-0499 (ADR-0146 Proposed, DL-1763): `GET /setup/tax/basis-change?company_id=&effective_from=
 *   &gst_basis=` (settings.tax.manage): before a change of GST basis is saved, the documents dated
 *   before `effective_from` and open at it, whose GST the BAS will count twice or never, with the
 *   GST totals. Empty when the basis does not change. Reads only.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Post,
  Put,
  Query,
  Res,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  basisChangeGstTotal,
  basisChangePreview,
  CREDIT_NOTE_BAS,
  creditNoteBasRefusal,
  lockTaxSettings,
  seedTaxCodes,
  setTaxSettings,
  TaxSettingsError,
  taxSettingsOf,
  type BasFrequency,
  type CreditNoteBas,
  type GstBasis,
  type TaxSettings,
} from '@ledgerforce/tax';
import type { Response } from 'express';
import { sql } from 'kysely';
import { Authz } from '../authz/authz.ts';
import { RequirePermission } from '../authz/permission.decorator.ts';
import { AuditTrail, TenantTx } from '../tenancy/tenant-tx.ts';
import { bodyOf, companyOf, requireKey, todayIn, uuid } from './settings-common.ts';

const settingsView = (s: TaxSettings | null) =>
  s
    ? {
        effective_from: s.effectiveFrom,
        gst_basis: s.gstBasis,
        bas_frequency: s.basFrequency,
        credit_note_bas: s.creditNoteBas,
      }
    : null;

/** The rules a well-formed request breaks answer 422 (ADR-0081's INVALID_ABN precedent). */
const RULE_REFUSALS: ReadonlySet<string> = new Set([
  'CREDIT_NOTE_BAS_NEEDS_ACCRUALS',
  'CREDIT_NOTE_BAS_NOT_PERIOD_START',
]);

/** `credit_note_bas` of the body: undefined when absent, else one of CREDIT_NOTE_BAS or 400. */
const creditNoteBasOf = (v: unknown): CreditNoteBas | undefined => {
  if (v === undefined) return undefined;
  if (typeof v === 'string' && (CREDIT_NOTE_BAS as readonly string[]).includes(v))
    return v as CreditNoteBas;
  throw new BadRequestException({
    error: 'INVALID_TAX_SETTINGS',
    message: 'credit_note_bas must be net or ato_adjustment',
  });
};

const refusal = (e: unknown): never => {
  if (e instanceof TaxSettingsError) {
    if (e.code === 'UNKNOWN_COMPANY')
      throw new NotFoundException({ error: e.code, message: e.message });
    if (RULE_REFUSALS.has(e.code))
      throw new UnprocessableEntityException({ error: e.code, message: e.message });
    throw new BadRequestException({ error: e.code, message: e.message });
  }
  throw e;
};

@Controller('setup/tax')
export class TaxSettingsController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    private readonly authz: Authz,
  ) {}

  @Get()
  @RequirePermission('settings.read')
  async get(@Query('company_id') companyIdIn: unknown) {
    const companyId = uuid(companyIdIn, 'company_id');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const asOf = await todayIn(trx);
    const codes = await trx
      .selectFrom('app.tax_code')
      .select([
        'code',
        'name',
        'kind',
        sql<string>`rate::text`.as('rate'),
        sql<string>`to_char(effective_from, 'YYYY-MM-DD')`.as('effective_from'),
        sql<string | null>`to_char(effective_to, 'YYYY-MM-DD')`.as('effective_to'),
        'status',
      ])
      .where('company_id', '=', companyId)
      .orderBy('code')
      .orderBy('effective_from')
      .execute();
    return {
      company_id: companyId,
      as_of: asOf,
      settings: settingsView(await taxSettingsOf(trx, companyId, asOf)),
      codes,
    };
  }

  @Get('basis-change')
  @RequirePermission('settings.tax.manage')
  async basisChange(
    @Query('company_id') companyIdIn: unknown,
    @Query('effective_from') effectiveFromIn: unknown,
    @Query('gst_basis') gstBasisIn: unknown,
  ) {
    const companyId = uuid(companyIdIn, 'company_id');
    if (typeof effectiveFromIn !== 'string' || !/^\d{4}-\d{2}-01$/.test(effectiveFromIn))
      throw new BadRequestException({
        error: 'INVALID_TAX_SETTINGS',
        message: 'effective_from must be the 1st of a month (YYYY-MM-01)',
      });
    if (gstBasisIn !== 'cash' && gstBasisIn !== 'accrual')
      throw new BadRequestException({
        error: 'INVALID_TAX_SETTINGS',
        message: 'gst_basis must be cash or accrual',
      });
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const p = await basisChangePreview(trx, {
      companyId,
      effectiveFrom: effectiveFromIn,
      gstBasis: gstBasisIn,
    });
    return {
      company_id: companyId,
      change: p.change
        ? {
            effective_from: p.change.effectiveFrom,
            from_basis: p.change.fromBasis,
            to_basis: p.change.toBasis,
          }
        : null,
      items: p.items.map((i) => ({
        entry_id: i.entryId,
        entry_no: i.entryNo,
        source_type: i.sourceType,
        entry_date: i.entryDate,
        party_id: i.partyId,
        effect: i.effect,
        open_at_change: i.openAtChange,
        gst_open_at_change: i.gstOpenAtChange,
      })),
      gst_open_at_change: basisChangeGstTotal(p.items),
    };
  }

  @Put()
  @RequirePermission('settings.tax.manage')
  async save(@Headers('idempotency-key') key: string | undefined, @Body() body: unknown) {
    requireKey(key);
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    await lockTaxSettings(trx, companyId);
    const effectiveFrom = typeof b['effective_from'] === 'string' ? b['effective_from'] : '';
    const creditNoteBas = creditNoteBasOf(b['credit_note_bas']);
    const current = /^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)
      ? await taxSettingsOf(trx, companyId, effectiveFrom).catch(refusal)
      : null;
    if (
      current?.effectiveFrom === effectiveFrom &&
      current.gstBasis === b['gst_basis'] &&
      current.basFrequency === b['bas_frequency'] &&
      current.creditNoteBas === (creditNoteBas ?? current.creditNoteBas)
    )
      return { settings: settingsView(current), changed: false };
    const request = {
      companyId,
      effectiveFrom,
      gstBasis: b['gst_basis'] as GstBasis,
      basFrequency: b['bas_frequency'] as BasFrequency,
      ...(creditNoteBas === undefined ? {} : { creditNoteBas }),
    };
    await creditNoteBasRefusal(trx, request).catch(refusal);
    const saved = await setTaxSettings(trx, { ...request, setBy: this.authz.userId() }).catch(
      refusal,
    );
    this.audit.describe({
      entityType: 'tax_settings',
      entityId: `${companyId}:${saved.effectiveFrom}`,
      ...(current?.effectiveFrom === effectiveFrom ? { before: settingsView(current) } : {}),
      after: settingsView(saved),
    });
    return { settings: settingsView(saved), changed: true };
  }

  @Post('codes/standard')
  @HttpCode(201)
  @RequirePermission('settings.tax.manage')
  async seed(
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const companyId = uuid(bodyOf(body)['company_id'], 'company_id');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const inserted = await seedTaxCodes(trx, companyId);
    if (inserted === 0) res.status(200);
    else
      this.audit.describe({
        entityType: 'tax_code',
        entityId: `${companyId}:standard`,
        after: { catalogue: 'AU', inserted },
      });
    return { inserted };
  }
}
