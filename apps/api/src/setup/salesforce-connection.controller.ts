/**
 * Connecting Salesforce from the product over HTTP (T-0518, ADR-0151 decision 9). Thin: validates
 * and calls @ledgerforce/connector-salesforce.
 *
 * - `GET /setup/salesforce/connection?company_id` (settings.read): the active connection (org,
 *   sandbox, login URL, username, consumer key masked to its last 4, instance origin, certificate
 *   status, last check) and the pending key pair. Never a private key or a token.
 * - `POST /setup/salesforce/connection/key-pairs` {company_id} (settings.setup.manage, step-up
 *   300 s, Idempotency-Key): LedgerForce makes the key pair; 201 with the certificate only. A replay
 *   answers the same key pair.
 * - `GET /setup/salesforce/connection/key-pairs/:id/certificate` (settings.read): the PEM as an
 *   attachment (public).
 * - `POST /setup/salesforce/connection` {company_id, key_pair_id, consumer_key, username,
 *   environment} (settings.setup.manage, step-up 300 s, Idempotency-Key): one token exchange, then
 *   the active connection. 201; 200 `replayed` for the same key pair and details. A Salesforce
 *   refusal is 422 with its code; `ORG_CHANGE_REFUSED` 409.
 * - `POST /setup/salesforce/connection/check` {company_id} (settings.setup.manage): test connection.
 * - `POST /setup/salesforce/connection/disconnect` {company_id} (settings.setup.manage, step-up).
 * - `GET` / `PUT /setup/salesforce/billing` {company_id, invoice_trigger, won_stages, invoice_from}
 *   (settings.read / settings.setup.manage): invoice_from is required and validated (decision 8a).
 *
 * The connect and check routes run their own short transactions (@OwnTransactions({ mutating:
 * true }), allow-listed by DL-1855, the ADR-0108 amendment of security review 1 L7): no pooled
 * connection or lock is held while Salesforce is asked (at most 15 s). The access checks are
 * repeated in each transaction, and the audit row is written in the transaction that makes the
 * change. Test connection refuses API tokens (L3). Moving invoice_from earlier than the day in
 * force (saved, else the first connection's day, else today in the report time zone) needs a 300 s step-up and `confirm_invoice_from` naming the day, and is refused to API
 * tokens (L3). Without a key service the routes that seal or open a key answer 503
 * `kms_not_configured`; without the outbox, connect and disconnect answer 503
 * `outbox_unavailable`.
 */
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { DocumentOutbox } from '@ledgerforce/ar';
import {
  certificateExpiryStatus,
  checkConnection,
  connectSalesforce,
  disableConnection,
  getBillingSetup,
  prepareKeyPair,
  SalesforceAuthError,
  SalesforceConfigError,
  SalesforceConnectionNotFound,
  SalesforceSetupError,
  setBillingSetup,
  trustedInstanceOrigin,
  type ConnectionEvents,
  type HttpPost,
} from '@ledgerforce/connector-salesforce';
import type { Database } from '@ledgerforce/db';
import type { Kms } from '@ledgerforce/shared/crypto';
import type { Request, Response } from 'express';
import { sql, type Transaction } from 'kysely';
import { tokenPrincipalOf } from '../auth/session-tenant-resolver.ts';
import type { Clock } from '../auth/session.service.ts';
import { RequirePermission, RequireStepUp } from '../authz/permission.decorator.ts';
import { bad, bodyOf, companyOf, requireKey, uuid } from '../settings/settings-common.ts';
import { OwnTransactions } from '../tenancy/own-transactions.decorator.ts';
import { AuditTrail, scope, TenantTx } from '../tenancy/tenant-tx.ts';
import { CLOCK, DOCUMENT_OUTBOX, KMS, SALESFORCE_TOKEN_HTTP } from '../tokens.ts';

const STEP_UP_SECONDS = 300;

const tokenRefused = (what: string) =>
  new ForbiddenException({
    error: 'token_not_allowed',
    message: `${what} needs a person signed in; an API token cannot do it.`,
  });

const DAY = new Intl.DateTimeFormat('en-AU', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
/** 2026-07-01 → "1 Jul 2026". */
const dayWords = (iso: string) => DAY.format(new Date(`${iso}T00:00:00Z`));

/**
 * The day an earlier invoice_from is measured against: the saved invoice_from, else the default
 * (the day of the first connection), else today in the company's report time zone (never connected
 * and nothing saved: a past day would draft invoices for deals already won at the first
 * connection; coordinator review of 9c3d27c6). `today` says which.
 */
async function invoiceFromInForce(
  trx: Transaction<Database>,
  companyId: string,
): Promise<{ day: string; today: boolean }> {
  const s = await getBillingSetup(trx, companyId);
  const saved = s.invoiceFrom ?? s.invoiceFromDefault;
  if (saved !== null) return { day: saved, today: false };
  const { rows } = await sql<{ today: string }>`
    SELECT (now() AT TIME ZONE coalesce(
              (SELECT report_timezone FROM app.sod_settings LIMIT 1), 'Australia/Sydney'))::date::text
           AS today`.execute(trx);
  const today = rows[0]?.today;
  if (!today) throw new Error('no current date from the database');
  return { day: today, today: true };
}

/**
 * The conditional step-up of PUT billing (security review 1 L3, ADR-0083): a session moving
 * invoice_from earlier than the day in force. An API token is not asked for a step-up here: the
 * handler refuses it outright (403 token_not_allowed).
 */
async function invoiceFromEarlier(req: Request, trx: Transaction<Database>): Promise<boolean> {
  if (tokenPrincipalOf(req)) return false;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const companyId = b['company_id'];
  const day = b['invoice_from'];
  if (typeof companyId !== 'string' || typeof day !== 'string') return false;
  if (!/^[0-9a-f-]{36}$/i.test(companyId)) return false;
  return day < (await invoiceFromInForce(trx, companyId)).day;
}

const noKms = () => new ServiceUnavailableException({ error: 'kms_not_configured' });
const noOutbox = () =>
  new ServiceUnavailableException({
    error: 'outbox_unavailable',
    message: 'connecting Salesforce needs the outbox to tell the worker; nothing was changed',
  });

const masked = (v: string) => `…${v.slice(-4)}`;

function refusal(e: unknown): never {
  if (e instanceof SalesforceSetupError) {
    if (e.code === 'INVALID_INPUT') bad(e.message);
    const status = e.code === 'ORG_UNKNOWN' ? HttpStatus.UNPROCESSABLE_ENTITY : HttpStatus.CONFLICT;
    throw new HttpException({ error: e.code, message: e.message }, status);
  }
  if (e instanceof SalesforceAuthError) {
    throw new HttpException({ error: e.code, message: e.message }, HttpStatus.UNPROCESSABLE_ENTITY);
  }
  if (e instanceof SalesforceConfigError) bad(e.message);
  if (e instanceof SalesforceConnectionNotFound) {
    throw new NotFoundException({
      error: 'NO_CONNECTION',
      message: 'the company has no active Salesforce connection',
    });
  }
  throw e;
}

function environmentOf(v: unknown): 'production' | 'sandbox' {
  if (v !== 'production' && v !== 'sandbox') bad('environment must be production or sandbox');
  return v as 'production' | 'sandbox';
}

function text(v: unknown, name: string, max: number): string {
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > max) {
    bad(`${name} is required (at most ${String(max)} characters)`);
  }
  return (v as string).trim();
}

@Controller('setup/salesforce')
export class SalesforceConnectionController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    @Inject(KMS) private readonly kms: Kms | null,
    @Inject(DOCUMENT_OUTBOX) private readonly outbox: DocumentOutbox | null,
    @Inject(SALESFORCE_TOKEN_HTTP) private readonly http: HttpPost,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private events(): ConnectionEvents {
    const outbox = this.outbox;
    if (!outbox) throw noOutbox();
    return { publish: (trx, e) => outbox.publish(trx, e) };
  }

  private userId(): string | null {
    return scope().access.userId;
  }

  @Get('connection')
  @RequirePermission('settings.read')
  async view(@Query('company_id') companyParam: unknown) {
    const companyId = uuid(companyParam, 'company_id');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const now = this.clock.now();
    const c = await trx
      .selectFrom('app.salesforce_connection')
      .select([
        'id',
        'org_id',
        'is_sandbox',
        'login_url',
        'username',
        'consumer_key',
        'instance_url',
        'cert_not_after',
        'cert_sha256',
        'last_checked_at',
        'last_check_result',
        'status',
        'created_at',
      ])
      .where('company_id', '=', companyId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    const kp = await trx
      .selectFrom('app.salesforce_key_pair')
      .select(['id', 'cert_sha256', 'cert_not_after', 'created_at'])
      .where('company_id', '=', companyId)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    return {
      connection: c
        ? {
            connection_id: c.id,
            status: c.status,
            org_id: c.org_id,
            is_sandbox: c.is_sandbox,
            login_url: c.login_url,
            username: c.username,
            consumer_key: masked(c.consumer_key),
            instance_origin: c.instance_url === null ? null : trustedInstanceOrigin(c.instance_url),
            certificate:
              c.cert_not_after === null
                ? null
                : {
                    sha256_fingerprint: c.cert_sha256,
                    ...expiry(certificateExpiryStatus(c.cert_not_after, now)),
                  },
            last_checked_at: c.last_checked_at?.toISOString() ?? null,
            last_check_result: c.last_check_result,
            connected_at: c.created_at.toISOString(),
          }
        : null,
      pending_key_pair: kp
        ? {
            key_pair_id: kp.id,
            sha256_fingerprint: kp.cert_sha256,
            not_after: kp.cert_not_after.toISOString(),
            created_at: kp.created_at.toISOString(),
          }
        : null,
    };
  }

  @Post('connection/key-pairs')
  @HttpCode(201)
  @RequirePermission('settings.setup.manage')
  @RequireStepUp(STEP_UP_SECONDS)
  async prepare(@Headers('idempotency-key') key: string | undefined, @Body() body: unknown) {
    requireKey(key);
    const companyId = uuid(bodyOf(body)['company_id'], 'company_id');
    if (!this.kms) throw noKms();
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const kp = await prepareKeyPair(trx, this.kms, companyId, {
      createdBy: this.userId(),
      now: this.clock.now(),
      ...(key ? { idempotencyKey: key } : {}),
    });
    this.audit.describe({
      entityType: 'salesforce_key_pair',
      entityId: kp.keyPairId,
      after: {
        company_id: companyId,
        sha256_fingerprint: kp.sha256Fingerprint,
        not_after: kp.notAfter.toISOString(),
        replayed: kp.replayed,
      },
    });
    return {
      key_pair_id: kp.keyPairId,
      status: kp.status,
      replayed: kp.replayed,
      certificate_pem: kp.certificatePem,
      sha256_fingerprint: kp.sha256Fingerprint,
      not_before: kp.notBefore.toISOString(),
      not_after: kp.notAfter.toISOString(),
    };
  }

  @Get('connection/key-pairs/:id/certificate')
  @RequirePermission('settings.read')
  async certificate(
    @Param('id') idParam: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const id = uuid(idParam, 'id');
    const kp = await this.tx
      .get()
      .selectFrom('app.salesforce_key_pair')
      .select('certificate_pem')
      .where('id', '=', id)
      .executeTakeFirst();
    if (!kp) throw new NotFoundException({ error: 'UNKNOWN_KEY_PAIR' });
    res.setHeader('content-type', 'application/x-pem-file');
    res.setHeader('content-disposition', 'attachment; filename="ledgerforce-salesforce.crt"');
    return kp.certificate_pem;
  }

  @Post('connection')
  @RequirePermission('settings.setup.manage')
  @RequireStepUp(STEP_UP_SECONDS)
  @OwnTransactions({ mutating: true })
  async connect(
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const keyPairId = uuid(b['key_pair_id'], 'key_pair_id');
    const consumerKey = text(b['consumer_key'], 'consumer_key', 255);
    const username = text(b['username'], 'username', 80);
    const environment = environmentOf(b['environment']);
    if (!this.kms) throw noKms();
    const events = this.events();
    const replay = await this.tx.run(async (trx) => {
      await companyOf(trx, companyId);
      return this.replayOf(trx, companyId, keyPairId, consumerKey, username, environment);
    });
    if (replay) {
      // Nothing changed: the audit row says the answer was replayed.
      await this.tx.run((trx) =>
        this.audit.record(trx, {
          entityType: 'salesforce_connection',
          entityId: replay.connection_id,
          after: { company_id: companyId, replayed: true },
        }),
      );
      res.status(200);
      return replay;
    }
    let r;
    try {
      r = await connectSalesforce((fn) => this.tx.run(fn), this.kms, companyId, {
        keyPairId,
        consumerKey,
        username,
        environment,
        http: this.http,
        events,
        createdBy: this.userId(),
        now: this.clock.now(),
        beforeCommit: (trx, made) =>
          this.audit.record(trx, {
            entityType: 'salesforce_connection',
            entityId: made.connectionId,
            after: {
              company_id: companyId,
              event: made.event,
              org_id: made.orgId,
              is_sandbox: made.isSandbox,
              org_changed: made.orgChanged,
              previous_connection_id: made.previousConnectionId,
              username: masked(username),
              consumer_key: masked(consumerKey),
            },
          }),
      });
    } catch (e) {
      // Security review 2 I2: two equal connects at once — the other one made the connection
      // while this one was checking. Answer it as the replay does.
      if (e instanceof SalesforceSetupError && e.code === 'KEY_PAIR_NOT_PENDING') {
        const made = await this.tx.run((trx) =>
          this.replayOf(trx, companyId, keyPairId, consumerKey, username, environment),
        );
        if (made) {
          await this.tx.run((trx) =>
            this.audit.record(trx, {
              entityType: 'salesforce_connection',
              entityId: made.connection_id,
              after: { company_id: companyId, replayed: true },
            }),
          );
          res.status(200);
          return made;
        }
      }
      refusal(e);
    }
    res.status(201);
    return {
      connection_id: r.connectionId,
      org_id: r.orgId,
      is_sandbox: r.isSandbox,
      event: r.event,
      org_changed: r.orgChanged,
      previous_connection_id: r.previousConnectionId,
      replayed: false,
    };
  }

  /** The same key pair already became a connection with the same details: answer it again. */
  private async replayOf(
    trx: Transaction<Database>,
    companyId: string,
    keyPairId: string,
    consumerKey: string,
    username: string,
    environment: 'production' | 'sandbox',
  ) {
    const c = await trx
      .selectFrom('app.salesforce_key_pair as k')
      .innerJoin('app.salesforce_connection as c', 'c.id', 'k.connection_id')
      .select(['c.id', 'c.org_id', 'c.is_sandbox', 'c.username', 'c.consumer_key'])
      .where('k.id', '=', keyPairId)
      .where('k.company_id', '=', companyId)
      .where('k.status', '=', 'used')
      // Security review 1 L4: only the connection in force is replayed; a disconnected or
      // replaced one is not (the key pair is then simply no longer pending).
      .where('c.status', '=', 'active')
      .executeTakeFirst();
    if (
      !c ||
      c.username !== username ||
      c.consumer_key !== consumerKey ||
      c.is_sandbox !== (environment === 'sandbox')
    ) {
      return null;
    }
    return {
      connection_id: c.id,
      org_id: c.org_id,
      is_sandbox: c.is_sandbox,
      replayed: true,
    };
  }

  @Post('connection/check')
  @HttpCode(200)
  @RequirePermission('settings.setup.manage')
  @OwnTransactions({ mutating: true })
  async check(
    @Req() req: Request,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    // Security review 1 L3: a check signs in to Salesforce and stores a token; a person does it.
    if (tokenPrincipalOf(req)) throw tokenRefused('Testing the Salesforce connection');
    requireKey(key);
    const companyId = uuid(bodyOf(body)['company_id'], 'company_id');
    if (!this.kms) throw noKms();
    await this.tx.run((trx) => companyOf(trx, companyId));
    let r;
    try {
      r = await checkConnection((fn) => this.tx.run(fn), this.kms, companyId, {
        http: this.http,
        now: this.clock.now(),
        beforeCommit: (trx, checked) =>
          this.audit.record(trx, {
            entityType: 'salesforce_connection',
            entityId: checked.connectionId,
            after: { checked_at: checked.checkedAt.toISOString(), result: checked.result },
          }),
      });
    } catch (e) {
      refusal(e);
    }
    return {
      connection_id: r.connectionId,
      result: r.result,
      checked_at: r.checkedAt.toISOString(),
      org_id: r.orgId,
    };
  }

  @Post('connection/disconnect')
  @HttpCode(200)
  @RequirePermission('settings.setup.manage')
  @RequireStepUp(STEP_UP_SECONDS)
  async disconnect(@Headers('idempotency-key') key: string | undefined, @Body() body: unknown) {
    requireKey(key);
    const companyId = uuid(bodyOf(body)['company_id'], 'company_id');
    const events = this.events();
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    let r;
    try {
      r = await disableConnection(trx, companyId, {
        events,
        disabledBy: this.userId(),
        now: this.clock.now(),
      });
    } catch (e) {
      refusal(e);
    }
    this.audit.describe({
      entityType: 'salesforce_connection',
      entityId: r.connectionId,
      before: { status: 'active', org_id: r.orgId },
      after: { status: 'disabled' },
    });
    return { connection_id: r.connectionId, status: 'disabled' };
  }

  @Get('billing')
  @RequirePermission('settings.read')
  async billing(@Query('company_id') companyParam: unknown) {
    const companyId = uuid(companyParam, 'company_id');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    return billingView(await getBillingSetup(trx, companyId));
  }

  @Put('billing')
  @RequirePermission('settings.setup.manage')
  @RequireStepUp(STEP_UP_SECONDS, invoiceFromEarlier)
  async setBilling(
    @Req() req: Request,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const trigger = b['invoice_trigger'];
    if (trigger !== 'opportunity' && trigger !== 'order') {
      bad('invoice_trigger must be opportunity or order');
    }
    const stages = b['won_stages'];
    if (!Array.isArray(stages) || !stages.every((s) => typeof s === 'string')) {
      bad('won_stages must be a list of stage names');
    }
    const invoiceFrom = b['invoice_from'];
    if (typeof invoiceFrom !== 'string') bad('invoice_from is required (YYYY-MM-DD)');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const inForce = await invoiceFromInForce(trx, companyId);
    if (typeof invoiceFrom === 'string' && invoiceFrom < inForce.day) {
      // Security review 1 L3: an earlier day drafts invoices for deals already won. A person
      // decides it, freshly stepped up, confirming the day by name.
      if (tokenPrincipalOf(req)) throw tokenRefused('Invoicing deals from an earlier day');
      if (!this.tx.stepUpVerified(STEP_UP_SECONDS)) {
        throw new UnauthorizedException({ error: 'step_up_required', max_age: STEP_UP_SECONDS });
      }
      if (b['confirm_invoice_from'] !== invoiceFrom) {
        throw new HttpException(
          {
            error: 'INVOICE_FROM_EARLIER',
            day: invoiceFrom,
            in_force: inForce.day,
            message: inForce.today
              ? `Deals won from ${dayWords(invoiceFrom)} on will be drafted as invoices once ` +
                `Salesforce is connected, including deals won before today ` +
                `(${dayWords(inForce.day)}). Confirm ${dayWords(invoiceFrom)} to go ahead.`
              : `Deals won from ${dayWords(invoiceFrom)} on will be drafted as invoices, including ` +
                `deals won before ${dayWords(inForce.day)}, the day in force now. Confirm ` +
                `${dayWords(invoiceFrom)} to go ahead.`,
          },
          HttpStatus.CONFLICT,
        );
      }
    }
    let r;
    try {
      r = await setBillingSetup(trx, companyId, {
        invoiceTrigger: trigger as 'opportunity' | 'order',
        wonStages: stages as string[],
        invoiceFrom: invoiceFrom as string,
      });
    } catch (e) {
      refusal(e);
    }
    this.audit.describe({
      entityType: 'salesforce_billing_settings',
      entityId: companyId,
      before: r.before,
      after: r.after,
    });
    return billingView(r.after);
  }
}

function expiry(s: ReturnType<typeof certificateExpiryStatus>) {
  return {
    not_after: s.notAfter.toISOString(),
    days_left: s.daysLeft,
    status: s.status,
  };
}

function billingView(s: Awaited<ReturnType<typeof getBillingSetup>>) {
  return {
    invoice_trigger: s.invoiceTrigger,
    won_stages: s.wonStages,
    invoice_from: s.invoiceFrom,
    invoice_from_default: s.invoiceFromDefault,
  };
}
