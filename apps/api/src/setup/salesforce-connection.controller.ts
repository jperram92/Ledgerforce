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
 * The connect and check routes run in the request transaction (@OwnTransactions is for read
 * methods only, ADR-0108). No lock is held during the token exchange: the key is read without one,
 * the exchange is limited to 15 s, and the writes and locks come after it. The transaction's idle
 * timeout is set for the exchange, as the bills mailbox Test does. Without a key service the routes
 * that seal or open a key answer 503 `kms_not_configured`; without the outbox, connect and
 * disconnect answer 503 `outbox_unavailable`.
 */
import {
  Body,
  Controller,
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
  Res,
  ServiceUnavailableException,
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
  type TenantRun,
} from '@ledgerforce/connector-salesforce';
import type { Database } from '@ledgerforce/db';
import type { Kms } from '@ledgerforce/shared/crypto';
import type { Response } from 'express';
import { sql, type Transaction } from 'kysely';
import type { Clock } from '../auth/session.service.ts';
import { RequirePermission, RequireStepUp } from '../authz/permission.decorator.ts';
import { bad, bodyOf, companyOf, requireKey, uuid } from '../settings/settings-common.ts';
import { AuditTrail, scope, TenantTx } from '../tenancy/tenant-tx.ts';
import { CLOCK, DOCUMENT_OUTBOX, KMS, SALESFORCE_TOKEN_HTTP } from '../tokens.ts';

const STEP_UP_SECONDS = 300;
/** Longer than the 15 s exchange limit, so the request transaction survives it. */
const EXCHANGE_IDLE_TIMEOUT = '25s';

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

  /** The request transaction as a runner; the exchange gets a longer idle timeout. */
  private async runner(): Promise<TenantRun> {
    const trx = this.tx.get();
    await sql`SELECT set_config('idle_in_transaction_session_timeout', ${EXCHANGE_IDLE_TIMEOUT}, true)`.execute(
      trx,
    );
    return <R>(fn: (t: Transaction<Database>) => Promise<R>) => fn(trx);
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
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const replay = await this.replayOf(
      trx,
      companyId,
      keyPairId,
      consumerKey,
      username,
      environment,
    );
    if (replay) {
      res.status(200);
      return replay;
    }
    let r;
    try {
      r = await connectSalesforce(await this.runner(), this.kms, companyId, {
        keyPairId,
        consumerKey,
        username,
        environment,
        http: this.http,
        events,
        createdBy: this.userId(),
        now: this.clock.now(),
      });
    } catch (e) {
      refusal(e);
    }
    this.audit.describe({
      entityType: 'salesforce_connection',
      entityId: r.connectionId,
      after: {
        company_id: companyId,
        event: r.event,
        org_id: r.orgId,
        is_sandbox: r.isSandbox,
        org_changed: r.orgChanged,
        previous_connection_id: r.previousConnectionId,
        username: masked(username),
        consumer_key: masked(consumerKey),
      },
    });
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
  async check(@Headers('idempotency-key') key: string | undefined, @Body() body: unknown) {
    requireKey(key);
    const companyId = uuid(bodyOf(body)['company_id'], 'company_id');
    if (!this.kms) throw noKms();
    await companyOf(this.tx.get(), companyId);
    let r;
    try {
      r = await checkConnection(await this.runner(), this.kms, companyId, {
        http: this.http,
        now: this.clock.now(),
      });
    } catch (e) {
      refusal(e);
    }
    this.audit.describe({
      entityType: 'salesforce_connection',
      entityId: r.connectionId,
      after: { checked_at: r.checkedAt.toISOString(), result: r.result },
    });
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
  async setBilling(@Headers('idempotency-key') key: string | undefined, @Body() body: unknown) {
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
