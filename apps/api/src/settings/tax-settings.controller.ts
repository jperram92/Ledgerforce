/**
 * Tax settings and the standard tax codes over HTTP: setup wizard step 3 (T-0176, SS-PLAT-129,
 * ADR-0081, RQ-0161, RQ-0153). Routes:
 * - `GET /setup/tax?company_id=` (settings.read): the GST basis and BAS frequency in force
 *   today (tenant time zone), and the company's tax codes with their ids (rate as a decimal
 *   string; T-0516 accounting review 1).
 *   T-0516 accounting re-review 2 M3 (DL-1849): also `starts_later` (the first row that starts
 *   after today when none is in force) and `first_from` (the first settings date).
 * - `PUT /setup/tax {company_id, effective_from, gst_basis, bas_frequency, credit_note_bas?,
 *   confirm_earlier_start?}` (settings.tax.manage, Idempotency-Key, audited) through the tax
 *   module's setTaxSettings. The same values for the same month again answer 200
 *   `changed:false` and write nothing. A save dated before the first settings date answers 422
 *   `EARLIER_START_NEEDS_CONFIRMATION` unless confirm_earlier_start is that same date (M3, re-review 3
 *   w1), and 422 `EARLIER_START_NO_FINANCIAL_YEAR` when no financial year covers it (w2; DL-1849).
 * - T-0298 (ADR-0131, ADR-0124, RQ-0223, DL-1226): `credit_note_bas` (`net` | `ato_adjustment`)
 *   is in the settings view; omitted keeps the value in force. Before saving, the tax module's
 *   setTaxSettings refuses 422 `BASIS_CHANGE_REFUSED` for a save that would leave the company two
 *   GST bases, and for a correction or undo over a recorded BAS, a contract or a GST-ADJ line made
 *   on the replaced basis (T-0499, DL-1809); the body's message says which, in plain words.
 *   creditNoteBasRefusal refuses 422 `CREDIT_NOTE_BAS_NEEDS_ACCRUALS` (ato_adjustment on cash)
 *   and `CREDIT_NOTE_BAS_NOT_PERIOD_START` (a change inside a BAS period).
 * - T-0357 (DL-1400): the PUT first takes the company's tax-settings lock (a transaction-scoped
 *   advisory lock), so concurrent PUTs of one company run one after the other and the refusal
 *   check always sees the other's committed row.
 * - `POST /setup/tax/codes/standard {company_id}` (settings.tax.manage, Idempotency-Key,
 *   audited) adds the standard Australian codes the company lacks (seedTaxCodes): 201 when some
 *   were added, 200 `{inserted:0}` otherwise.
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
  CREDIT_NOTE_BAS,
  creditNoteBasRefusal,
  lockTaxSettings,
  seedTaxCodes,
  setTaxSettings,
  TaxSettingsError,
  taxSettingsHistory,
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

/** T-0516 accounting re-review 2 M3: said before a save dated before the first settings date. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 2006-10-01 -> 1 Oct 2006. */
const dayWords = (d: string) =>
  `${String(Number(d.slice(8, 10)))} ${MONTHS[Number(d.slice(5, 7)) - 1] ?? ''} ${d.slice(0, 4)}`;
const earlierStartMessage = (day: string) =>
  `This makes LedgerForce prepare your BAS from ${dayWords(day)}. Do this only if every sale and purchase from that day is entered here. It cannot be undone. Send confirm_earlier_start: "${day}" to go ahead.`;

/** The rules a well-formed request breaks answer 422 (ADR-0081's INVALID_ABN precedent). */
const RULE_REFUSALS: ReadonlySet<string> = new Set([
  'CREDIT_NOTE_BAS_NEEDS_ACCRUALS',
  'CREDIT_NOTE_BAS_NOT_PERIOD_START',
  // T-0499 (DL-1809): one GST basis per company; a correction or undo over history.
  'BASIS_CHANGE_REFUSED',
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
        // T-0516 accounting review 1: journal lines name a tax code by id.
        'id',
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
    const settings = await taxSettingsOf(trx, companyId, asOf);
    const history = await taxSettingsHistory(trx, companyId);
    return {
      company_id: companyId,
      as_of: asOf,
      settings: settingsView(settings),
      // T-0516 accounting re-review 2 M3 (DL-1849): none in force today but one starts later
      // (the first BAS period chosen at set-up is the next one): that row, so the page shows it.
      starts_later: settings
        ? null
        : settingsView(history.find((h) => h.effectiveFrom > asOf) ?? null),
      // The first settings date: a save before it moves the start of LedgerForce's BAS earlier.
      first_from: history[0]?.effectiveFrom ?? null,
      codes,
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
    const history = await taxSettingsHistory(trx, companyId);
    // T-0516 accounting re-review 2 M3 (DL-1849): a save before the first settings date makes
    // LedgerForce prepare the BAS from an earlier day, and rows are never removed. Every caller
    // must confirm it, so no screen or script slips past the warning.
    // Re-review 3 (DL-1849): the confirmation names the day it is for, so a tick for one month
    // never confirms another (w1); and a day no financial year covers is refused first, because
    // nothing could be posted there and a mistyped year would be permanent (w2).
    const firstFrom = history[0]?.effectiveFrom;
    if (
      firstFrom !== undefined &&
      /^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom) &&
      effectiveFrom < firstFrom
    ) {
      // app.fiscal_year is not in the typed schema (packages/db/src/schema.ts): plain SQL.
      const year = (
        await sql<{ id: string }>`
          SELECT id::text FROM app.fiscal_year
           WHERE company_id = ${companyId}::uuid
             AND start_date <= ${effectiveFrom}::date AND end_date >= ${effectiveFrom}::date
           LIMIT 1`.execute(trx)
      ).rows[0];
      if (!year)
        throw new UnprocessableEntityException({
          error: 'EARLIER_START_NO_FINANCIAL_YEAR',
          message: `No financial year of this company covers ${dayWords(effectiveFrom)}. Add the financial year in Company settings first, or choose a later month.`,
        });
      if (b['confirm_earlier_start'] !== effectiveFrom)
        throw new UnprocessableEntityException({
          error: 'EARLIER_START_NEEDS_CONFIRMATION',
          message: earlierStartMessage(effectiveFrom),
          first_from: firstFrom,
        });
    }
    // A no-op only while every row is on the requested basis: the first-date save of the first
    // row's basis still changes the later rows of older data (T-0499 review 3 R2).
    if (
      history.every((h) => h.gstBasis === b['gst_basis']) &&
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
    // T-0499 review 3 m4 (DL-1823): the first-date save that changes a basis changes every row;
    // the audit entry lists each other row it changed, before and after.
    const shown = (s: TaxSettings) => JSON.stringify(settingsView(s));
    const was = new Map(history.map((h) => [h.effectiveFrom, h]));
    const changedRows = (await taxSettingsHistory(trx, companyId)).filter((r) => {
      const old = was.get(r.effectiveFrom);
      return (
        r.effectiveFrom !== saved.effectiveFrom && old !== undefined && shown(old) !== shown(r)
      );
    });
    const otherBefore = changedRows.map((r) => settingsView(was.get(r.effectiveFrom) ?? null));
    const otherAfter = changedRows.map((r) => settingsView(r));
    const before = current?.effectiveFrom === effectiveFrom ? settingsView(current) : null;
    this.audit.describe({
      entityType: 'tax_settings',
      entityId: `${companyId}:${saved.effectiveFrom}`,
      ...(before || changedRows.length > 0
        ? { before: changedRows.length > 0 ? { ...before, other_rows: otherBefore } : before }
        : {}),
      after:
        changedRows.length > 0
          ? { ...settingsView(saved), other_rows: otherAfter }
          : settingsView(saved),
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
