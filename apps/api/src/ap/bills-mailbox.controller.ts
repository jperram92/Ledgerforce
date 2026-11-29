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
import type { Database } from '@ledgerforce/db';
import type { Kms } from '@ledgerforce/shared/crypto';
import type { Response } from 'express';
import { sql, type Kysely } from 'kysely';
import { Authz } from '../authz/authz.ts';
import { RequirePermission, RequireStepUp } from '../authz/permission.decorator.ts';
import { bad, bodyOf, companyOf, requireKey, uuid } from '../settings/settings-common.ts';
import { AuditTrail, scope, TenantTx } from '../tenancy/tenant-tx.ts';
import { BILLS_MAILBOX, DB, KMS, MAILBOX_OAUTH, MAILGUN_INBOUND } from '../tokens.ts';
import type { MailboxOAuthOptions } from './bills-mailbox-oauth.controller.ts';
import type { MailgunInboundConfig } from './mailgun-inbound.controller.ts';

/** Step-up window, as for other credential settings (ADR-0025, ADR-0105 rule 3). */
const STEP_UP_SECONDS = 300;

/** Install options of the mailbox connection (ADR-0111 rule 2). */
export interface BillsMailboxOptions {
  /** `LF_MAILBOX_ALLOW_PRIVATE_HOSTS`: private and loopback mail servers allowed. Default false. */
  readonly allowPrivateHosts?: boolean;
  /** Test hooks: name resolution and the TLS transport behind the destination guard. */
  readonly lookup?: MailboxLookup;
  readonly transport?: MailboxTransport;
}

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
    @Inject(DB) private readonly db: Kysely<Database>,
    @Inject(KMS) private readonly kms: Kms | null,
    @Inject(MAILBOX_OAUTH) private readonly oauth: MailboxOAuthOptions | null,
    @Inject(MAILGUN_INBOUND) private readonly inbound: MailgunInboundConfig | null,
    @Inject(BILLS_MAILBOX) private readonly options: BillsMailboxOptions | null,
  ) {}

  private get allowPrivate(): boolean {
    return this.options?.allowPrivateHosts === true;
  }

  private get domain(): string | null {
    return this.inbound?.inboundDomain || null;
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
  async test(@Headers('idempotency-key') key: string | undefined, @Body() body: unknown) {
    requireKey(key);
    const companyId = uuid(bodyOf(body)['company_id'], 'company_id');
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
    const { rows } = await sql<{ tenant_id: string }>`
      SELECT current_setting('app.tenant_id') AS tenant_id`.execute(trx);
    const tenantId = rows[0]?.tenant_id ?? '';
    const o = this.options;
    const result = await testBillsMailbox(
      this.db,
      {
        kms: this.kms,
        oauth: this.oauth,
        connector: (m) =>
          guardedImapConnector(m.host, m.port, {
            allowPrivate: this.allowPrivate,
            ...(o?.lookup ? { lookup: o.lookup } : {}),
            ...(o?.transport ? { transport: o.transport } : {}),
          }),
      },
      { tenantId, mailboxId: active.id },
    );
    if (result === null) {
      throw new NotFoundException({
        error: 'NO_MAILBOX',
        message: 'the company has no active bills mailbox',
      });
    }
    return { mailbox_id: active.id, result };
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
