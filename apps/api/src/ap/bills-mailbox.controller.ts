/**
 * The company's bills mailbox settings over HTTP (T-0237, ADR-0111, RQ-0193, DL-0990..DL-0993).
 * Thin: validates and calls @ledgerforce/ap. Routes:
 * - `GET /setup/bills-mailbox?company_id=` (settings.read): the mailboxes newest first without
 *   any secret, the inbound address (in full only for settings.setup.manage, otherwise masked;
 *   never created by a GET), and what the install has configured.
 * - `PUT /setup/bills-mailbox` {company_id, host, username, password, folder?}
 *   (settings.setup.manage + step-up 300 s + Idempotency-Key): a password mailbox at port 993,
 *   superseding the active one; the same settings and password again are 200 `replayed: true`.
 *   Audited without the password; the password is never returned. 503 kms_not_configured.
 * - `POST /setup/bills-mailbox/test` {company_id} (settings.setup.manage + Idempotency-Key): tests
 *   the active mailbox through the destination guard (port 993, public addresses only, pinned;
 *   install switch allowPrivateHosts) and answers `{mailbox_id, result}` with a fixed class.
 *   A rotated OAuth refresh token is committed before the IMAP part (commit point, ADR-0119).
 *   Limits per tenant and company, one Test per tenant at a time (T-0265).
 * - `POST /setup/bills-mailbox/inbound-address/rotate` {company_id, address_id | null}
 *   (settings.setup.manage + step-up 300 s + Idempotency-Key): creates the first address or
 *   replaces the one named; naming an address that is no longer active (or null when one exists)
 *   is a replay. Audited without the token. 503 inbound_not_configured.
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
  Post,
  Put,
  Query,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  BillsMailboxError,
  ensureInboxAddress,
  guardedImapConnector,
  inboundAddress,
  listBillsMailboxes,
  MAILBOX_OAUTH_PROVIDERS,
  mailboxHostRefusal,
  rotateInboxAddress,
  saveBillsMailbox,
  sameBillsMailbox,
  testBillsMailbox,
  type BillsMailboxView,
  type MailboxLookup,
  type MailboxTransport,
} from '@ledgerforce/ap';
import type { Kms } from '@ledgerforce/shared/crypto';
import type { Response } from 'express';
import { sql } from 'kysely';
import { Authz } from '../authz/authz.ts';
import { RequirePermission, RequireStepUp } from '../authz/permission.decorator.ts';
import { bad, bodyOf, companyOf, requireKey, uuid } from '../settings/settings-common.ts';
import { CommitPoint } from '../tenancy/commit-point.decorator.ts';
import { AuditTrail, scope, TenantTx } from '../tenancy/tenant-tx.ts';
import { BILLS_MAILBOX, KMS, MAILBOX_OAUTH, MAILGUN_INBOUND, SENDGRID_INBOUND } from '../tokens.ts';
import type { MailboxOAuthOptions } from './bills-mailbox-oauth.controller.ts';
import type { MailgunInboundConfig } from './mailgun-inbound.controller.ts';
import type { SendgridInboundConfig } from './sendgrid-inbound.controller.ts';
import { MailboxLimits, type MailboxLimitPolicy } from './mailbox-limits.ts';

/** Step-up window, as for other credential settings (ADR-0025, ADR-0105 rule 3). */
const STEP_UP_SECONDS = 300;

/** Install options of the mailbox connection (ADR-0111 rule 2). */
export interface BillsMailboxOptions {
  /** `LF_MAILBOX_ALLOW_PRIVATE_HOSTS`: private and loopback mail servers allowed. Default false. */
  readonly allowPrivateHosts?: boolean;
  /** Test hooks: name resolution and the TLS transport behind the destination guard. */
  readonly lookup?: MailboxLookup;
  readonly transport?: MailboxTransport;
  /** Per-command timeout of Test connection (default 10 s); a test hook. */
  readonly commandTimeoutMs?: number;
  /** Concurrency and per-company limits (security review r13 F1, F6); defaults in mailbox-limits.ts. */
  readonly limits?: Partial<MailboxLimitPolicy>;
}

/**
 * The longest a Test may leave its request transaction idle (r13 F1): token refresh (15 s) plus
 * connect and four IMAP commands at 10 s each, with margin. A backstop; the caller is bounded.
 */
const TEST_IDLE_TIMEOUT = '90s';

const mailboxOf = (m: BillsMailboxView) => ({
  id: m.id,
  auth_method: m.authMethod === 'oauth2' ? 'oauth2' : 'password',
  provider: m.oauthProvider,
  host: m.host,
  port: m.port,
  username: m.username,
  folder: m.folder,
  status: m.status,
  last_polled_at: m.lastPolledAt?.toISOString() ?? null,
  // A rotated refresh token that could not be kept (ADR-0108) is the latest problem unless a
  // later check recorded another class (T-0256; the last_error CHECK cannot carry it).
  last_error: m.lastError ?? (m.secretRotationFailedAt ? 'token_rotation_failed' : null),
  secret_rotation_failed_at: m.secretRotationFailedAt?.toISOString() ?? null,
  created_at: m.createdAt.toISOString(),
});

const text = (b: Record<string, unknown>, name: string): string => {
  const v = b[name];
  return typeof v === 'string' ? v : bad(`${name} is required`);
};

@Controller('setup/bills-mailbox')
export class BillsMailboxController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    private readonly authz: Authz,
    @Inject(KMS) private readonly kms: Kms | null,
    @Inject(MAILBOX_OAUTH) private readonly oauth: MailboxOAuthOptions | null,
    @Inject(MAILGUN_INBOUND) private readonly inbound: MailgunInboundConfig | null,
    @Inject(SENDGRID_INBOUND) private readonly sendgrid: SendgridInboundConfig | null,
    @Inject(BILLS_MAILBOX) private readonly options: BillsMailboxOptions | null,
  ) {
    this.limits = new MailboxLimits(options?.limits ?? {});
  }

  private readonly limits: MailboxLimits;

  /**
   * 429 with Retry-After when the company used up its minute (r13 F6). Keyed by the request's
   * verified tenant and the company, so another tenant naming the UUID cannot use it up (T-0265).
   */
  private limit(res: Response, kind: 'test' | 'save', companyId: string): void {
    const hit = this.limits.hit(kind, this.tx.tenantId(), companyId);
    if (hit.allowed) return;
    res.setHeader('Retry-After', String(hit.retryAfterSeconds));
    throw new HttpException(
      { error: 'rate_limited', retry_after: hit.retryAfterSeconds },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private get allowPrivate(): boolean {
    return this.options?.allowPrivateHosts === true;
  }

  private get domain(): string | null {
    // The shared LF_INBOUND_EMAIL_DOMAIN, whichever provider is configured (DL-1164).
    return this.inbound?.inboundDomain || this.sendgrid?.inboundDomain || null;
  }

  /** The active address, full or masked (DL-0992), or null. */
  private async addressOf(companyId: string, full: boolean) {
    const row = await this.tx
      .get()
      .selectFrom('app.bill_inbox_address')
      .select(['id', 'token', 'created_at'])
      .where('company_id', '=', companyId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    const domain = this.domain;
    if (!row || !domain) return null;
    return {
      id: row.id,
      address: full
        ? inboundAddress(row.token, domain)
        : `bills-${row.token.slice(0, 4)}…@${domain}`,
      masked: !full,
      created_at: row.created_at.toISOString(),
    };
  }

  @Get()
  @RequirePermission('settings.read')
  async view(@Query('company_id') companyIdRaw: unknown) {
    const companyId = uuid(companyIdRaw, 'company_id');
    await companyOf(this.tx.get(), companyId);
    const mailboxes = await listBillsMailboxes(this.tx.get(), companyId);
    const manager = scope().access.permissions.has('settings.setup.manage');
    return {
      company_id: companyId,
      mailboxes: mailboxes.map(mailboxOf),
      inbound_address: await this.addressOf(companyId, manager),
      inbound_configured: this.domain !== null,
      oauth_providers: Object.keys(MAILBOX_OAUTH_PROVIDERS).filter(
        (p) => this.oauth?.[p as keyof typeof MAILBOX_OAUTH_PROVIDERS] !== undefined,
      ),
      kms_configured: this.kms !== null,
      allow_private_hosts: this.allowPrivate,
    };
  }

  @Put()
  @HttpCode(201)
  @RequirePermission('settings.setup.manage')
  @RequireStepUp(STEP_UP_SECONDS)
  async save(
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    this.limit(res, 'save', companyId);
    if (b['port'] !== undefined) bad('port is not an input: the mailbox is always IMAPS on 993');
    const host = text(b, 'host').trim();
    const username = text(b, 'username');
    const password = text(b, 'password');
    const folder = b['folder'];
    if (folder !== undefined && typeof folder !== 'string') bad('folder must be text');
    const refusal = mailboxHostRefusal(host, { allowPrivate: this.allowPrivate });
    if (refusal !== null) bad(refusal);
    if (!this.kms) throw new ServiceUnavailableException({ error: 'kms_not_configured' });
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const input = {
      host,
      username,
      password,
      ...(typeof folder === 'string' ? { folder } : {}),
    };
    const listed = async (id: string) => {
      const m = (await listBillsMailboxes(trx, companyId)).find((x) => x.id === id);
      if (!m) throw new Error('the saved mailbox is not readable');
      return mailboxOf(m);
    };
    const same = await sameBillsMailbox(trx, this.kms, companyId, input);
    if (same !== null) {
      res.status(200);
      return { mailbox: await listed(same), replayed: true };
    }
    let id: string;
    try {
      id = await saveBillsMailbox(trx, this.kms, companyId, {
        ...input,
        port: 993,
        createdBy: this.authz.userId(),
      });
    } catch (e) {
      if (e instanceof BillsMailboxError) bad(e.message);
      throw e;
    }
    const mailbox = await listed(id);
    this.audit.describe({
      entityType: 'bill_inbox_mailbox',
      entityId: id,
      after: {
        company_id: companyId,
        auth_method: 'password',
        host: mailbox.host,
        username: mailbox.username,
        folder: mailbox.folder,
      },
    });
    return { mailbox, replayed: false };
  }

  @Post('test')
  @HttpCode(200)
  @RequirePermission('settings.setup.manage')
  @CommitPoint('ADR-0119: a rotated refresh token is kept even if the Test later fails')
  async test(
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const companyId = uuid(bodyOf(body)['company_id'], 'company_id');
    this.limit(res, 'test', companyId);
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const active = (await listBillsMailboxes(trx, companyId)).find((m) => m.status === 'active');
    if (!active) {
      throw new NotFoundException({
        error: 'NO_MAILBOX',
        message: 'the company has no active bills mailbox',
      });
    }
    if (!this.kms) throw new ServiceUnavailableException({ error: 'kms_not_configured' });
    // Security review r13 F1: a Test keeps this request's one connection while it talks to the
    // mail server and asks the pool for no other; at most a few run at once, one per tenant.
    const release = this.limits.startTest(this.tx.tenantId());
    if (!release) {
      throw new HttpException({ error: 'test_in_progress' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const idleTimeout = () =>
      sql`SELECT set_config('idle_in_transaction_session_timeout', ${TEST_IDLE_TIMEOUT}, true)`.execute(
        trx,
      );
    try {
      await idleTimeout();
      const o = this.options;
      const result = await testBillsMailbox(
        trx,
        {
          kms: this.kms,
          oauth: this.oauth,
          connector: (m) =>
            guardedImapConnector(m.host, m.port, {
              allowPrivate: this.allowPrivate,
              ...(o?.lookup ? { lookup: o.lookup } : {}),
              ...(o?.transport ? { transport: o.transport } : {}),
            }),
          ...(o?.commandTimeoutMs ? { commandTimeoutMs: o.commandTimeoutMs } : {}),
          // T-0265 (ADR-0119): a re-sealed refresh token is committed, with its own audit row,
          // before the IMAP part; the new transaction gets the idle timeout again.
          commit: async () => {
            await this.tx.commit({
              entityType: 'bill_inbox_mailbox',
              entityId: active.id,
              after: { refresh_token_rotated: true },
            });
            await idleTimeout();
          },
        },
        active.id,
      );
      if (result === null) {
        throw new NotFoundException({
          error: 'NO_MAILBOX',
          message: 'the company has no active bills mailbox',
        });
      }
      return { mailbox_id: active.id, result };
    } finally {
      release();
    }
  }

  @Post('inbound-address/rotate')
  @RequirePermission('settings.setup.manage')
  @RequireStepUp(STEP_UP_SECONDS)
  async rotate(
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    if (!Object.hasOwn(b, 'address_id')) bad('address_id is required (null for the first one)');
    const replacing = b['address_id'] === null ? null : uuid(b['address_id'], 'address_id');
    if (!this.domain) throw new ServiceUnavailableException({ error: 'inbound_not_configured' });
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    // Serialise concurrent rotations of one company: the second sees the first one's result.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`bill_inbox_address:${companyId}`}, 0))`.execute(
      trx,
    );
    const current = await this.addressOf(companyId, true);
    if ((current?.id ?? null) !== replacing) {
      res.status(200);
      if (current) return { inbound_address: current, replayed: true };
      // The named address is gone and nothing replaced it: nothing to replay.
      throw new NotFoundException({ error: 'ADDRESS_NOT_ACTIVE', message: 'address not active' });
    }
    const who = { companyId, createdBy: this.authz.userId() };
    if (current) await rotateInboxAddress(trx, who);
    else await ensureInboxAddress(trx, who);
    const next = await this.addressOf(companyId, true);
    if (!next) throw new Error('the new inbound address is not readable');
    this.audit.describe({
      entityType: 'bill_inbox_address',
      entityId: next.id,
      ...(current ? { before: { id: current.id, status: 'superseded' } } : {}),
      after: { company_id: companyId, status: 'active' },
    });
    res.status(201);
    return { inbound_address: next, replayed: false };
  }
}
