/**
 * Company bank accounts over HTTP: setup wizard step 4 (T-0185, SS-PLAT-130, ADR-0084, RQ-0166).
 * Thin: validates, then calls @ledgerforce/bank. Routes:
 * - `GET /setup/bank-accounts?company_id=` (settings.read): the accounts, numbers masked to `***`
 *   + the last 3 characters (design §6.6, ADR-0018), and the bank GL accounts that can take one.
 * - `POST /setup/bank-accounts` (settings.setup.manage + step-up 300 s, Idempotency-Key, audited
 *   masked): seals the number through createCompanyBankAccount. The GL account's active bank
 *   account is the replay record (DL-0700): the same request again is 200 `replayed:true`; a
 *   different one, or a lost race on the one-per-GL-account index, is 409 GL_ACCOUNT_IN_USE.
 *   Without a key service: 503 kms_not_configured (ADR-0030). No SoD step (DL-0701).
 * - `PUT /setup/bank-accounts/:id/aba` and `POST /setup/bank-accounts/:id/archive` (T-0193,
 *   ADR-0094, RQ-0176; settings.setup.manage + step-up 300 s, Idempotency-Key, audited with the
 *   masked before/after): set the APCA user id, ABA user name and FI mnemonic (all three), or
 *   archive. The same state again is 200 `changed:false` and describes no audit entity. An
 *   archived account's ABA details are 409 BANK_ACCOUNT_ARCHIVED. Archiving the designated
 *   remittance account releases it in the database (0072) and answers `remittance_released`.
 *   The BSB and number never change in place. No SoD step (DL-0800).
 * - T-0500 (ADR-0148, DL-1781, DL-1782): the statement time zone.
 *   - Every account view carries `statement_timezone`, `statement_timezone_confirmed` and the
 *     suggestion for its BSB with the reason.
 *   - POST accepts `statement_timezone`, confirmed by the person adding the account; without it,
 *     the suggestion is stored, not confirmed.
 *   - `GET /setup/bank-accounts/:id/statement-timezone/preview?company_id=&zone=`
 *     (settings.read): what the change would do, before saving. It lists the matches that become
 *     late and the flagged matches that would no longer be.
 *   - `PUT /setup/bank-accounts/:id/statement-timezone` (settings.setup.manage + step-up 300 s,
 *     Idempotency-Key): sets or confirms it, and raises what it alters through the document
 *     outbox. Without the outbox it is 503 and nothing changes. The body names the zone the
 *     person's preview was made from (`previewed_statement_timezone`, required); when the stored
 *     zone is no longer that one it is 409 ZONE_CHANGED and nothing changes, so a late replay of an
 *     old request is never applied as a new change (security review I3, DL-1804). An archived
 *     account's zone may be corrected (DL-1805). The database writes who and when, and the audit
 *     row (migration bank_account_statement_timezone_setting). No SoD step: it moves no money.
 * No response, message or audit row carries a clear account number; database errors are mapped
 * to fixed messages (DL-0702). Another tenant's company is 404 (RLS).
 */
import {
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Res,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  archiveCompanyBankAccount,
  BankAccountArchivedError,
  BankAccountValidationError,
  createCompanyBankAccount,
  listCompanyBankAccounts,
  sameCompanyBankAccount,
  setCompanyBankAccountAba,
  setStatementTimezone,
  STATEMENT_TIMEZONES,
  StatementTimezoneError,
  statementTimezoneImpact,
  suggestedStatementTimezone,
  type CompanyBankAccountInput,
  type StatementTimezoneOutbox,
  type ZoneChangeImpact,
  type MaskedCompanyBankAccount,
  validateCompanyBankAccountInput,
} from '@ledgerforce/bank';
import type { Database } from '@ledgerforce/db';
import type { Kms } from '@ledgerforce/shared/crypto';
import type { Response } from 'express';
import type { Transaction } from 'kysely';
import { Authz } from '../authz/authz.ts';
import { RequirePermission, RequireStepUp } from '../authz/permission.decorator.ts';
import { bad, bodyOf, companyOf, requireKey, uuid } from '../settings/settings-common.ts';
import { AuditTrail, TenantTx } from '../tenancy/tenant-tx.ts';
import { DOCUMENT_OUTBOX, KMS } from '../tokens.ts';

/** Step-up window, as for supplier bank-detail changes and the remittance account (ADR-0025). */
const STEP_UP_SECONDS = 300;

const IN_USE = (name: string) =>
  new ConflictException({
    error: 'GL_ACCOUNT_IN_USE',
    message: `this GL account already has a bank account (${name}); choose another GL account`,
  });

interface GlAccount {
  id: string;
  code: string;
  name: string;
  currency: string | null;
}

/** The company's accounts that can take a bank account (the database trigger decides finally). */
async function bankGlAccounts(trx: Transaction<Database>, companyId: string): Promise<GlAccount[]> {
  return trx
    .selectFrom('app.account')
    .select(['id', 'code', 'name', 'currency'])
    .where('company_id', '=', companyId)
    .where('type', '=', 'asset')
    .where('subtype', '=', 'bank')
    .where('status', '=', 'active')
    .where('postable', '=', true)
    .where('is_control', '=', false)
    .orderBy('code')
    .execute();
}

const viewOf = (a: MaskedCompanyBankAccount, gl: Map<string, { code: string; name: string }>) => ({
  id: a.id,
  name: a.name,
  gl_account_id: a.glAccountId,
  gl_account_code: gl.get(a.glAccountId)?.code ?? null,
  gl_account_name: gl.get(a.glAccountId)?.name ?? null,
  currency: a.currency,
  bsb: a.bsb,
  account_name: a.accountName,
  account_number: a.accountNumber,
  apca_user_id: a.apcaUserId,
  aba_user_name: a.abaUserName,
  aba_fi_mnemonic: a.abaFiMnemonic,
  status: a.status,
  statement_timezone: a.statementTimezone,
  statement_timezone_confirmed: a.statementTimezoneConfirmed,
  statement_timezone_suggestion: suggestedStatementTimezone(a.bsb),
});

const impactView = (x: ZoneChangeImpact) => ({
  stripe_payout_id: x.stripePayoutId,
  entry_no: x.entryNo,
  posted_on: x.postedOn,
  bank_date_before: x.bankDateBefore,
  bank_date_after: x.bankDateAfter,
});

const zoneOf = (v: unknown, field = 'statement_timezone'): string =>
  typeof v === 'string' && (STATEMENT_TIMEZONES as readonly string[]).includes(v)
    ? v
    : bad(`${field} must be one of ${STATEMENT_TIMEZONES.join(', ')}`);

const text = (b: Record<string, unknown>, name: string): string => {
  const v = b[name];
  return typeof v === 'string' ? v : bad(`${name} is required`);
};
const optional = (b: Record<string, unknown>, name: string): string | undefined => {
  const v = b[name];
  if (v === undefined || v === null || v === '') return undefined;
  return typeof v === 'string' ? v : bad(`${name} must be text`);
};
const UNKNOWN_ACCOUNT = () =>
  new NotFoundException({
    error: 'UNKNOWN_BANK_ACCOUNT',
    message: 'the bank account is not one of this company’s accounts',
  });
const ARCHIVED = () =>
  new ConflictException({
    error: 'BANK_ACCOUNT_ARCHIVED',
    message:
      'this bank account is archived, so its ABA details cannot change; add a new bank account instead',
  });

/** The company's designated remittance account (ADR-0079), or null. */
async function remittanceAccountOf(trx: Transaction<Database>, companyId: string) {
  const r = await trx
    .selectFrom('app.ar_settings')
    .select('remittance_bank_account_id')
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  return r?.remittance_bank_account_id ?? null;
}

const pgCode = (e: unknown): string | undefined =>
  typeof e === 'object' && e !== null ? (e as { code?: string }).code : undefined;

@Controller('setup/bank-accounts')
export class BankAccountsSettingsController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    private readonly authz: Authz,
    @Inject(KMS) private readonly kms: Kms | null,
    @Inject(DOCUMENT_OUTBOX) private readonly documents: StatementTimezoneOutbox | null,
  ) {}

  /** Every GL account of the company by id (names of accounts already bound, any status). */
  private async glNames(companyId: string) {
    const rows = await this.tx
      .get()
      .selectFrom('app.account')
      .select(['id', 'code', 'name'])
      .where('company_id', '=', companyId)
      .execute();
    return new Map(rows.map((r) => [r.id, { code: r.code, name: r.name }]));
  }

  @Get()
  @RequirePermission('settings.read')
  async list(@Query('company_id') companyIdParam: unknown) {
    const companyId = uuid(companyIdParam, 'company_id');
    const trx = this.tx.get();
    const c = await companyOf(trx, companyId);
    const accounts = await listCompanyBankAccounts(trx, companyId);
    const names = await this.glNames(companyId);
    const inUse = new Set(accounts.filter((a) => a.status === 'active').map((a) => a.glAccountId));
    return {
      company_id: c.id,
      base_currency: c.base_currency,
      kms_configured: this.kms !== null,
      accounts: accounts.map((a) => viewOf(a, names)),
      gl_accounts: (await bankGlAccounts(trx, companyId)).map((g) => ({
        ...g,
        in_use: inUse.has(g.id),
      })),
    };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('settings.setup.manage')
  @RequireStepUp(STEP_UP_SECONDS)
  async add(
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const glAccountId = uuid(b['gl_account_id'], 'gl_account_id');
    const input: CompanyBankAccountInput = {
      glAccountId,
      name: text(b, 'name'),
      bsb: text(b, 'bsb'),
      accountNumber: text(b, 'account_number'),
      accountName: text(b, 'account_name'),
      currency: text(b, 'currency'),
    };
    const apca = optional(b, 'apca_user_id');
    const abaName = optional(b, 'aba_user_name');
    const mnemonic = optional(b, 'aba_fi_mnemonic');
    if (apca !== undefined) input.apcaUserId = apca;
    if (abaName !== undefined) input.abaUserName = abaName;
    if (mnemonic !== undefined) input.abaFiMnemonic = mnemonic;
    // T-0500: a zone sent is confirmed by the person adding the account (DL-1781).
    if (b['statement_timezone'] !== undefined) {
      input.statementTimezone = zoneOf(b['statement_timezone']);
      input.createdBy = this.authz.userId();
    }
    try {
      validateCompanyBankAccountInput(input);
    } catch (e) {
      if (e instanceof BankAccountValidationError) bad(e.message);
      throw e;
    }
    if (!this.kms) throw new ServiceUnavailableException({ error: 'kms_not_configured' });

    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const names = await this.glNames(companyId);
    if (!names.has(glAccountId))
      throw new NotFoundException({
        error: 'UNKNOWN_GL_ACCOUNT',
        message: 'the GL account is not one of this company’s accounts',
      });
    const existing = (await listCompanyBankAccounts(trx, companyId)).find(
      (a) => a.status === 'active' && a.glAccountId === glAccountId,
    );
    if (existing) {
      if (!sameCompanyBankAccount(existing, input)) throw IN_USE(existing.name);
      res.status(200);
      return { account: viewOf(existing, names), replayed: true };
    }

    let id: string;
    try {
      id = await createCompanyBankAccount(trx, this.kms, companyId, {
        ...input,
        createdBy: this.authz.userId(),
      });
    } catch (e) {
      if (e instanceof BankAccountValidationError) bad(e.message);
      if (pgCode(e) === '23505') throw IN_USE('added by another request just now');
      if (pgCode(e) === '23514')
        throw new UnprocessableEntityException({
          error: 'GL_ACCOUNT_NOT_BANK',
          message:
            'a bank account needs an active, postable bank GL account (an asset of subtype bank) in the same currency',
        });
      throw e;
    }
    const added = (await listCompanyBankAccounts(trx, companyId)).find((a) => a.id === id);
    if (!added) throw new Error('the added bank account is not readable');
    const view = viewOf(added, names);
    this.audit.describe({ entityType: 'bank_account', entityId: id, after: view });
    return { account: view, replayed: false };
  }
  @Put(':id/aba')
  @RequirePermission('settings.setup.manage')
  @RequireStepUp(STEP_UP_SECONDS)
  async setAba(
    @Param('id') idParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const id = uuid(idParam, 'id');
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const input = {
      apcaUserId: text(b, 'apca_user_id'),
      abaUserName: text(b, 'aba_user_name'),
      abaFiMnemonic: text(b, 'aba_fi_mnemonic'),
    };
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    let result;
    try {
      result = await setCompanyBankAccountAba(trx, companyId, id, input);
    } catch (e) {
      if (e instanceof BankAccountValidationError) bad(e.message);
      if (e instanceof BankAccountArchivedError || pgCode(e) === '23514') throw ARCHIVED();
      throw e;
    }
    if (!result) throw UNKNOWN_ACCOUNT();
    const names = await this.glNames(companyId);
    const view = viewOf(result.after, names);
    if (result.changed)
      this.audit.describe({
        entityType: 'bank_account',
        entityId: id,
        before: viewOf(result.before, names),
        after: view,
      });
    return { account: view, changed: result.changed };
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('settings.setup.manage')
  @RequireStepUp(STEP_UP_SECONDS)
  async archive(
    @Param('id') idParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const id = uuid(idParam, 'id');
    const companyId = uuid(bodyOf(body)['company_id'], 'company_id');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const designated = await remittanceAccountOf(trx, companyId);
    const result = await archiveCompanyBankAccount(trx, companyId, id);
    if (!result) throw UNKNOWN_ACCOUNT();
    const released =
      result.changed && designated === id && (await remittanceAccountOf(trx, companyId)) === null;
    const names = await this.glNames(companyId);
    const view = viewOf(result.after, names);
    if (result.changed)
      this.audit.describe({
        entityType: 'bank_account',
        entityId: id,
        before: viewOf(result.before, names),
        after: { ...view, remittance_released: released },
      });
    return { account: view, changed: result.changed, remittance_released: released };
  }

  @Get(':id/statement-timezone/preview')
  @RequirePermission('settings.read')
  async previewZone(
    @Param('id') idParam: string,
    @Query('company_id') companyIdParam: unknown,
    @Query('zone') zoneParam: unknown,
  ) {
    const id = uuid(idParam, 'id');
    const companyId = uuid(companyIdParam, 'company_id');
    const zone = zoneOf(zoneParam);
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const p = await statementTimezoneImpact(trx, companyId, id, zone);
    if (!p) throw UNKNOWN_ACCOUNT();
    return {
      statement_timezone: p.zone.before,
      statement_timezone_confirmed: p.zone.confirmed,
      zone,
      become_late: p.becomeLate.map(impactView),
      no_longer_late: p.noLongerLate.map(impactView),
    };
  }

  @Put(':id/statement-timezone')
  @RequirePermission('settings.setup.manage')
  @RequireStepUp(STEP_UP_SECONDS)
  async setZone(
    @Param('id') idParam: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const id = uuid(idParam, 'id');
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const zone = zoneOf(b['statement_timezone']);
    const previewed = zoneOf(b['previewed_statement_timezone'], 'previewed_statement_timezone');
    // A change raises what it alters through the outbox (DL-1782); without one it would be silent.
    if (!this.documents)
      throw new ServiceUnavailableException({
        error: 'outbox_unavailable',
        message:
          'a statement time zone change needs the document outbox to raise what it alters; nothing was changed',
      });
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    let result;
    try {
      result = await setStatementTimezone(trx, companyId, id, {
        zone,
        expectedZone: previewed,
        userId: this.authz.userId(),
        outbox: this.documents,
      });
    } catch (e) {
      if (e instanceof StatementTimezoneError && e.code === 'ZONE_CHANGED')
        throw new ConflictException({ error: 'ZONE_CHANGED', message: e.message });
      if (e instanceof StatementTimezoneError) bad(e.message);
      throw e;
    }
    if (!result) throw UNKNOWN_ACCOUNT();
    const account = (await listCompanyBankAccounts(trx, companyId)).find((a) => a.id === id);
    if (!account) throw UNKNOWN_ACCOUNT();
    const view = viewOf(account, await this.glNames(companyId));
    if (result.changed)
      this.audit.describe({
        entityType: 'bank_account',
        entityId: id,
        before: {
          statement_timezone: result.before.zone,
          statement_timezone_confirmed: result.before.confirmed,
        },
        after: {
          statement_timezone: result.after.zone,
          statement_timezone_confirmed: true,
          became_late: result.becameLate.length,
          no_longer_late: result.noLongerLate.length,
        },
      });
    return {
      account: view,
      changed: result.changed,
      became_late: result.becameLate.map(impactView),
      no_longer_late: result.noLongerLate.map(impactView),
    };
  }
}
