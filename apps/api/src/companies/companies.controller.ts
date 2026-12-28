import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  InternalServerErrorException,
  Post,
  Query,
  Res,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  createFirstCompany,
  FirstCompanyError,
  fiscalYearContaining,
  firstBasPeriodChoices,
  reportToday,
  type FirstCompanyView,
} from '@ledgerforce/setup';
import type { Response } from 'express';
import { Authz } from '../authz/authz.ts';
import { AnyMember, RequirePermission, RequireStepUp } from '../authz/permission.decorator.ts';
import { AuditTrail, TenantTx } from '../tenancy/tenant-tx.ts';

/**
 * The tenant's companies (T-0083, DL-0407; T-0516, ADR-0150). RLS does the tenant filtering.
 * - `GET /companies` (any member): id, name, base currency; `[]` before the first company.
 * - `GET /companies/setup-options?fiscal_year_start_month=&bas_frequency=` (any member): what
 *   the "Set up your company" screen offers: today in the report time zone, the fiscal year that
 *   contains it, the first BAS periods the owner may choose (the current one first), whether a
 *   company exists and whether this user may create it.
 * - `POST /companies` (settings.company.create, Owner only; step-up within 300 s; Idempotency-Key):
 *   creates the first company in the request's transaction through @ledgerforce/setup
 *   createFirstCompany. 201 new, 200 replay (same key and answers), 422 the same key with other
 *   answers, 409 COMPANY_LIMIT once the tenant has its company, 422 for answers it refuses.
 *   Audited as one `company` row with the answers.
 */
@Controller('companies')
export class CompaniesController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    private readonly authz: Authz,
  ) {}

  @Get()
  @AnyMember()
  list(): Promise<{ id: string; name: string; base_currency: string }[]> {
    return this.tx
      .get()
      .selectFrom('app.company')
      .select(['id', 'name', 'base_currency'])
      .orderBy('name')
      .execute();
  }

  @Get('setup-options')
  @AnyMember()
  async options(@Query('fiscal_year_start_month') m: unknown, @Query('bas_frequency') f: unknown) {
    const month = m === undefined ? 7 : Number(m);
    if (!Number.isInteger(month) || month < 1 || month > 12)
      throw new BadRequestException({
        error: 'invalid_request',
        message: 'fiscal_year_start_month must be 1 to 12',
      });
    const frequency = f === undefined ? 'quarterly' : f;
    if (frequency !== 'monthly' && frequency !== 'quarterly' && frequency !== 'annual')
      throw new BadRequestException({
        error: 'invalid_request',
        message: 'bas_frequency must be monthly, quarterly or annual',
      });
    const trx = this.tx.get();
    const today = await reportToday(trx);
    const fy = fiscalYearContaining(today, month);
    const any = await trx
      .selectFrom('app.company')
      .select('id')
      .where('status', '=', 'active')
      .executeTakeFirst();
    return {
      today,
      has_company: any !== undefined,
      can_create: this.authz.can('settings.company.create'),
      base_currency: 'AUD',
      chart_template: 'au-services-smb',
      fiscal_year: { start: fy.start, end: fy.end },
      first_bas_periods: firstBasPeriodChoices(today, frequency),
    };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('settings.company.create')
  @RequireStepUp(300)
  async create(
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    if (!key || key.length > 200)
      throw new BadRequestException({ error: 'idempotency_key_required' });
    const b =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const text = (k: string) => (typeof b[k] === 'string' ? b[k] : '');
    const r = await createFirstCompany(this.tx.get(), {
      legalName: text('legal_name'),
      tradingName: typeof b['trading_name'] === 'string' ? b['trading_name'] : undefined,
      abn: text('abn'),
      fiscalYearStartMonth:
        typeof b['fiscal_year_start_month'] === 'number' ? b['fiscal_year_start_month'] : NaN,
      gstRegistered: b['gst_registered'] === true,
      gstBasis: text('gst_basis') as never,
      basFrequency: text('bas_frequency') as never,
      firstBasPeriodFrom: text('first_bas_period_from'),
      createdBy: this.authz.userId(),
      idempotencyKey: key,
    }).catch(refusal);
    const view = viewOf(r.company);
    if (r.replayed) res.status(200);
    else this.audit.describe({ entityType: 'company', entityId: view.company_id, after: view });
    return { ...view, replayed: r.replayed };
  }
}

const viewOf = (c: FirstCompanyView) => ({
  company_id: c.companyId,
  name: c.name,
  legal_name: c.legalName,
  abn: c.abn,
  base_currency: c.baseCurrency,
  fiscal_year: c.fiscalYear,
  fiscal_years: c.fiscalYears,
  gst_basis: c.gstBasis,
  bas_frequency: c.basFrequency,
  first_bas_period: c.firstBasPeriod,
  wizard_steps_complete: c.wizardStepsComplete,
});

function refusal(e: unknown): never {
  if (e instanceof FirstCompanyError) {
    const body = { error: e.code, message: e.message };
    if (e.code === 'COMPANY_LIMIT') throw new ConflictException(body);
    // A server setting, not the caller's answers (security review L-1).
    if (e.code === 'COMPANY_LIMIT_ISOLATION') throw new InternalServerErrorException(body);
    throw new UnprocessableEntityException(body);
  }
  // The database backstop (migration platform_company_limit) when a path skipped the check.
  const pg = e as { code?: string; message?: string };
  if (pg.code === '23514' && pg.message?.startsWith('COMPANY_LIMIT'))
    throw new ConflictException({
      error: 'COMPANY_LIMIT',
      message:
        'This LedgerForce already has its company. More than one company comes in a later release.',
    });
  throw e;
}
