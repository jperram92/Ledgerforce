import { ApBillCodingController, ApBillsController } from './ap/bills.controller.ts';
import { BillsMailboxController, type BillsMailboxOptions } from './ap/bills-mailbox.controller.ts';
import {
  BillsMailboxOAuthController,
  type MailboxOAuthOptions,
} from './ap/bills-mailbox-oauth.controller.ts';
import { ApInboxController } from './ap/inbox.controller.ts';
import {
  MailgunInboundController,
  type MailgunInboundConfig,
} from './ap/mailgun-inbound.controller.ts';
import {
  SendgridInboundController,
  type SendgridInboundConfig,
} from './ap/sendgrid-inbound.controller.ts';
import {
  PostmarkInboundController,
  postmarkPreauth,
  type PostmarkInboundConfig,
} from './ap/postmark-inbound.controller.ts';
import { SesInboundController, type SesInboundConfig } from './ap/ses-inbound.controller.ts';
import { ApPaymentBatchesController } from './ap/payment-batches.controller.ts';
import { SuppliersController } from './ap/suppliers.controller.ts';
import { ArReceiptsController } from './ar/receipts.controller.ts';
import { ArRefundsController, type StripeRefundsOptions } from './ar/refunds.controller.ts';
import { OpeningBalancesController } from './setup/opening-balances.controller.ts';
import { SetupWizardController } from './setup/wizard.controller.ts';
import { CompanySettingsController } from './settings/company-settings.controller.ts';
import { TaxSettingsController } from './settings/tax-settings.controller.ts';
import { BillingSettingsController } from './settings/billing-settings.controller.ts';
import { PostingProfilesController } from './setup/posting-profiles.controller.ts';
import { RemittanceAccountController } from './setup/remittance-account.controller.ts';
import { SalesforceConnectionController } from './setup/salesforce-connection.controller.ts';
import { fetchHttpPost, type HttpPost } from '@ledgerforce/connector-salesforce';
import { BankAccountsSettingsController } from './setup/bank-accounts-settings.controller.ts';
import { ArCreditNotesController } from './ar/credit-notes.controller.ts';
import { ArInvoicesController } from './ar/invoices.controller.ts';
import { ArReminderPauseController } from './ar/reminder-pause.controller.ts';
import { ArBatchesController } from './ar/batches.controller.ts';
import {
  StripeWebhookController,
  type StripeWebhookOptions,
} from './payments/stripe-webhook.controller.ts';
import type { DocumentOutbox } from '@ledgerforce/ar';
import 'reflect-metadata';
import { type DynamicModule, Module, type INestApplication, type Type } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, DiscoveryModule, NestFactory } from '@nestjs/core';
import { createPool, type Database, type PoolLogger } from '@ledgerforce/db';
import { Kysely, PostgresDialect } from 'kysely';
import type { AddressInfo } from 'node:net';
import { AuthController, SESSION_SERVICE } from './auth/auth.controller.ts';
import { LoginController, OIDC_SERVICE } from './auth/login.controller.ts';
import { OidcService, type OidcOptions } from './auth/oidc.service.ts';
import { ApiTokenService } from './auth/api-token.service.ts';
import { SessionTenantResolver } from './auth/session-tenant-resolver.ts';
import { SessionService, systemClock, type Clock } from './auth/session.service.ts';
import { Authz } from './authz/authz.ts';
import { defaultMfaPolicy, type MfaPolicy } from './authz/mfa.ts';
import { UserRolesController } from './authz/user-roles.controller.ts';
import { SodController } from './sod/sod.controller.ts';
import { ApiTokensController, UserApiTokensController } from './tokens/api-tokens.controller.ts';
import { UsersController } from './users/users.controller.ts';
import { AccountsController } from './gl/accounts.controller.ts';
import { ReportsController } from './reports/reports.controller.ts';
import { BasController } from './tax/bas.controller.ts';
import { CloseChecklistController } from './periods/close-checklist.controller.ts';
import { BankRecController } from './bank/bank-rec.controller.ts';
import { PeriodReopenController } from './periods/period-reopen.controller.ts';
import { CompaniesController } from './companies/companies.controller.ts';
import { HealthController } from './health/health.controller.ts';
import { PartyBankAccountsController } from './parties/bank-accounts.controller.ts';
import { BankDetailChangesController } from './parties/bank-detail-changes.controller.ts';
import { ManualJournalsController } from './journals/manual-journals.controller.ts';
import type { Kms } from '@ledgerforce/shared/crypto';
import { TenantInterceptor } from './tenancy/tenant.interceptor.ts';
import { OwnTransactionsCheck } from './tenancy/own-transactions.check.ts';
import {
  refuseAllResolver,
  TENANT_RESOLVER,
  type TenantResolver,
} from './tenancy/tenant-resolver.ts';
import { AuditTrail, TenantTx } from './tenancy/tenant-tx.ts';
import { AuditLogController } from './audit/audit-log.controller.ts';
import { requestIdMiddleware } from './audit/request-id.ts';
import { applySecurity, type SecurityOptions } from './security/security.ts';
import { RedactingExceptionFilter } from './security/redacting-exception.filter.ts';
import { inboundWebhookBody, sharedInboundLimits } from './security/inbound-body.ts';
import { logoUploadBody, statementImportBody } from './security/statement-body.ts';
import { SecurityNoticesController } from './security-notices/security-notices.controller.ts';
import { SyncIssuesController } from './sync/sync-issues.controller.ts';
import { CLOCK, DB, KMS, MFA_POLICY, SYNC_REQUEUE } from './tokens.ts';
import type { DeliveryRequeue } from '@ledgerforce/outbox';
import type { PostingOutbox } from '@ledgerforce/ledger';
import {
  BILLS_MAILBOX,
  DOCUMENT_OUTBOX,
  MAILBOX_OAUTH,
  SALESFORCE_TOKEN_HTTP,
  MAILGUN_INBOUND,
  SENDGRID_INBOUND,
  POSTMARK_INBOUND,
  SES_INBOUND,
  POSTING_OUTBOX,
  STRIPE_REFUNDS,
  STRIPE_WEBHOOK,
} from './tokens.ts';

export interface ApiOptions {
  /** Connection string for lf_app (never a superuser or the migrator). */
  databaseUrl: string;
  poolSize?: number;
  /**
   * How long a request waits for a free pool connection before it fails (security review r13
   * F1): a full pool answers an error instead of hanging the whole API. Default 10 000 ms.
   */
  poolConnectionTimeoutMs?: number;
  /**
   * Where the pool logs a connection the database dropped and shutdown events (T-0275).
   * Default: console.
   */
  poolLogger?: PoolLogger;
  /**
   * The API's clock (default: the system clock): sessions, API tokens, step-up and the inbound
   * webhook timestamp windows read it (T-0415). `sessions.clock`, when given, takes precedence.
   */
  clock?: Clock;
  /** Server-side sessions (ADR-0016). When set, the session resolver is used unless `tenantResolver` is given. */
  sessions?: { clock?: Clock };
  /** OIDC login (ADR-0016, T-0011): GET /t/:slug/auth/login and GET /auth/callback. Needs `sessions`. */
  oidc?: OidcOptions;
  /** MFA policy (ADR-0025): which `acr` values mean MFA here. Default `urn:ledgerforce:loa:mfa`. */
  mfa?: Partial<MfaPolicy>;
  /**
   * Key service that seals bank account numbers (ADR-0018). Without it, routes that store bank
   * details answer 503 `{error:'kms_not_configured'}` (ADR-0030).
   */
  kms?: Kms;
  /**
   * Re-queues an outbox delivery for the Sync issues one-click retry (T-0071), e.g.
   * `bossRequeue(runtime pg-boss)`. Without it, POST /sync-issues/:id/retry answers 503
   * `{error:'queue_not_configured'}`.
   */
  syncRequeue?: DeliveryRequeue;
  /** Atomic ledger event/job producer. Posting fails closed when it is absent. */
  postingOutbox?: PostingOutbox;
  /**
   * Stripe webhook signing (ADR-0049): endpoint secrets from configuration and the Stripe mode.
   * Without it (or without `documentOutbox` and `postingOutbox`) POST /webhooks/stripe answers 503.
   */
  stripeWebhook?: StripeWebhookOptions;
  /** Document events (write-back snapshots), written in the request's transaction. */
  documentOutbox?: DocumentOutbox;
  /**
   * Stripe refunds (ADR-0083, T-0172): the Stripe client the approve step sends refunds with.
   * Without it (or without `documentOutbox` and `postingOutbox`) `method: stripe` is refused.
   */
  stripeRefunds?: StripeRefundsOptions;
  /**
   * Mailgun inbound webhook for the bills inbox (ADR-0099): signing keys and the inbound domain.
   * Without it POST /webhooks/mailgun/messages.mime answers 503 and reads no body.
   */
  mailgunInbound?: MailgunInboundConfig;
  /**
   * SendGrid Inbound Parse for the bills inbox (ADR-0126): security-policy public keys and the
   * inbound domain. Without it POST /webhooks/sendgrid/inbound answers 503 and reads no body.
   */
  sendgridInbound?: SendgridInboundConfig;
  /**
   * Postmark inbound for the bills inbox (ADR-0139): Basic credentials, the inbound domain and an
   * optional source allow-list. Without it POST /webhooks/postmark/inbound answers 503.
   */
  postmarkInbound?: PostmarkInboundConfig;
  /**
   * SES via S3 + SNS for the bills inbox (ADR-0139): topics, bucket, AWS credentials and the
   * inbound domain. Without it POST /webhooks/ses/inbound answers 503.
   */
  sesInbound?: SesInboundConfig;
  /**
   * Bills mailbox OAuth (ADR-0105): Microsoft / Google client configuration and redirect URI.
   * Without it the connect routes answer 503 `oauth_not_configured`.
   */
  mailboxOAuth?: MailboxOAuthOptions;
  /**
   * Bills mailbox settings (ADR-0111): `allowPrivateHosts` is the install switch
   * LF_MAILBOX_ALLOW_PRIVATE_HOSTS; `lookup` / `transport` are test hooks behind the guard.
   */
  billsMailbox?: BillsMailboxOptions;
  /**
   * Salesforce token endpoint client (T-0518, ADR-0151 decision 9); default global fetch. Tests
   * inject the local fake token endpoint.
   */
  salesforceTokenHttp?: HttpPost;
  /** Security headers, trusted proxy hops and rate limits (ADR-0054, T-0142). */
  security?: SecurityOptions;
  /** Explicit resolver (tests); otherwise sessions, otherwise refuse-all. */
  tenantResolver?: TenantResolver;
  /** Test hook: extra controllers (stand-ins for routes of later tasks, e.g. SS-UC02-07). */
  testControllers?: Type[];
  /** Test hook: called once per SQL statement. */
  onQuery?: () => void;
  port?: number;
  host?: string;
}

export interface Api {
  app: INestApplication;
  db: Kysely<Database>;
  /** Present when `sessions` was configured. */
  sessions: SessionService | undefined;
  url: string;
  close(): Promise<void>;
}

/** Every controller the API can mount (routes.test.ts checks each declares its access, ADR-0023). */
export const API_CONTROLLERS: readonly Type[] = [
  HealthController,
  CompaniesController,
  PartyBankAccountsController,
  BankDetailChangesController,
  ManualJournalsController,
  AccountsController,
  UserRolesController,
  SodController,
  UsersController,
  ApiTokensController,
  UserApiTokensController,
  AuditLogController,
  SyncIssuesController,
  SecurityNoticesController,
  ArBatchesController,
  ArCreditNotesController,
  ArInvoicesController,
  ArReminderPauseController,
  ArReceiptsController,
  ArRefundsController,
  ApBillsController,
  ApBillCodingController,
  ApInboxController,
  ApPaymentBatchesController,
  SuppliersController,
  StripeWebhookController,
  MailgunInboundController,
  SendgridInboundController,
  PostmarkInboundController,
  SesInboundController,
  BillsMailboxOAuthController,
  BillsMailboxController,
  ReportsController,
  BasController,
  PeriodReopenController,
  CloseChecklistController,
  BankRecController,
  OpeningBalancesController,
  PostingProfilesController,
  SetupWizardController,
  CompanySettingsController,
  TaxSettingsController,
  BillingSettingsController,
  RemittanceAccountController,
  SalesforceConnectionController,
  BankAccountsSettingsController,
  AuthController,
  LoginController,
];

@Module({})
class AppModule {
  static forRoot(
    db: Kysely<Database>,
    resolver: TenantResolver,
    sessions: SessionService | undefined,
    oidc: OidcService | undefined,
    testControllers: Type[],
    clock: Clock,
    mfa: MfaPolicy,
    kms: Kms | null,
    syncRequeue: DeliveryRequeue | null,
    postingOutbox: PostingOutbox | null,
    stripeWebhook: StripeWebhookOptions | null,
    documentOutbox: DocumentOutbox | null,
    stripeRefunds: StripeRefundsOptions | null,
    mailgunInbound: MailgunInboundConfig | null,
    sendgridInbound: SendgridInboundConfig | null,
    postmarkInbound: PostmarkInboundConfig | null,
    sesInbound: SesInboundConfig | null,
    mailboxOAuth: MailboxOAuthOptions | null,
    billsMailbox: BillsMailboxOptions | null,
    salesforceTokenHttp: HttpPost,
  ): DynamicModule {
    return {
      module: AppModule,
      // DiscoveryService for the bootstrap check of @OwnTransactions routes (T-0256).
      imports: [DiscoveryModule],
      controllers: [
        HealthController,
        CompaniesController,
        PartyBankAccountsController,
        BankDetailChangesController,
        ManualJournalsController,
        AccountsController,
        UserRolesController,
        SodController,
        UsersController,
        ApiTokensController,
        UserApiTokensController,
        AuditLogController,
        SyncIssuesController,
        SecurityNoticesController,
        ArBatchesController,
        ArCreditNotesController,
        ArInvoicesController,
        ArReminderPauseController,
        ArReceiptsController,
        ArRefundsController,
        ApBillsController,
        ApBillCodingController,
        ApInboxController,
        ApPaymentBatchesController,
        SuppliersController,
        StripeWebhookController,
        MailgunInboundController,
        SendgridInboundController,
        PostmarkInboundController,
        SesInboundController,
        BillsMailboxOAuthController,
        BillsMailboxController,
        ReportsController,
        BasController,
        PeriodReopenController,
        CloseChecklistController,
        BankRecController,
        OpeningBalancesController,
        PostingProfilesController,
        SetupWizardController,
        CompanySettingsController,
        TaxSettingsController,
        BillingSettingsController,
        RemittanceAccountController,
        SalesforceConnectionController,
        BankAccountsSettingsController,
        ...(sessions ? [AuthController] : []),
        ...(oidc ? [LoginController] : []),
        ...testControllers,
      ],
      providers: [
        { provide: DB, useValue: db },
        { provide: TENANT_RESOLVER, useValue: resolver },
        { provide: SESSION_SERVICE, useValue: sessions ?? null },
        { provide: OIDC_SERVICE, useValue: oidc ?? null },
        { provide: CLOCK, useValue: clock },
        { provide: MFA_POLICY, useValue: mfa },
        { provide: KMS, useValue: kms },
        { provide: SYNC_REQUEUE, useValue: syncRequeue },
        { provide: POSTING_OUTBOX, useValue: postingOutbox },
        { provide: STRIPE_WEBHOOK, useValue: stripeWebhook },
        { provide: DOCUMENT_OUTBOX, useValue: documentOutbox },
        { provide: STRIPE_REFUNDS, useValue: stripeRefunds },
        { provide: MAILGUN_INBOUND, useValue: mailgunInbound },
        { provide: SENDGRID_INBOUND, useValue: sendgridInbound },
        { provide: POSTMARK_INBOUND, useValue: postmarkInbound },
        { provide: SES_INBOUND, useValue: sesInbound },
        { provide: MAILBOX_OAUTH, useValue: mailboxOAuth },
        { provide: BILLS_MAILBOX, useValue: billsMailbox },
        { provide: SALESFORCE_TOKEN_HTTP, useValue: salesforceTokenHttp },
        TenantTx,
        AuditTrail,
        Authz,
        OwnTransactionsCheck,
        { provide: APP_INTERCEPTOR, useClass: TenantInterceptor },
        // Unexpected errors are logged as class, code, route and request id only (T-0463).
        { provide: APP_FILTER, useClass: RedactingExceptionFilter },
      ],
    };
  }
}

export async function createApi(opts: ApiOptions): Promise<Api> {
  // One limits source for the shared inbound reader; differing limits refuse to start (r16 m-2).
  const inboundLimits = sharedInboundLimits(
    opts.mailgunInbound,
    opts.sendgridInbound,
    opts.postmarkInbound,
    opts.sesInbound,
  );
  const onQuery = opts.onQuery;
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({
      // A connection the server drops is logged and replaced, never an uncaught exception;
      // close() drains within a bound (createPool: T-0247, T-0278, T-0275, DL-1122).
      pool: createPool(
        {
          connectionString: opts.databaseUrl,
          max: opts.poolSize ?? 10,
          connectionTimeoutMillis: opts.poolConnectionTimeoutMs ?? 10_000,
        },
        { connectionErrors: 'log', ...(opts.poolLogger ? { logger: opts.poolLogger } : {}) },
      ),
    }),
    ...(onQuery
      ? {
          log: (e: { level: string }) => {
            if (e.level === 'query') onQuery();
          },
        }
      : {}),
  });
  const clock = opts.sessions?.clock ?? opts.clock ?? systemClock;
  const mfa: MfaPolicy = { acrValues: opts.mfa?.acrValues ?? defaultMfaPolicy.acrValues };
  const sessions = opts.sessions ? new SessionService(db, clock) : undefined;
  if (opts.oidc && !sessions) throw new Error('createApi: oidc login needs sessions');
  // The listen URL is known only after listen(); the redirect URI is first needed at login.
  let listenUrl = '';
  const oidc =
    opts.oidc && sessions
      ? new OidcService(
          db,
          sessions,
          opts.oidc,
          () => opts.oidc?.publicUrl ?? listenUrl,
          clock,
          mfa,
        )
      : undefined;
  const resolver =
    opts.tenantResolver ??
    (sessions
      ? new SessionTenantResolver(sessions, new ApiTokenService(clock))
      : refuseAllResolver);
  const app = await NestFactory.create(
    AppModule.forRoot(
      db,
      resolver,
      sessions,
      oidc,
      opts.testControllers ?? [],
      clock,
      mfa,
      opts.kms ?? null,
      opts.syncRequeue ?? null,
      opts.postingOutbox ?? null,
      opts.stripeWebhook ?? null,
      opts.documentOutbox ?? null,
      opts.stripeRefunds ?? null,
      opts.mailgunInbound ?? null,
      opts.sendgridInbound ?? null,
      opts.postmarkInbound ?? null,
      opts.sesInbound ?? null,
      opts.mailboxOAuth ?? null,
      opts.billsMailbox ?? null,
      opts.salesforceTokenHttp ?? fetchHttpPost,
    ),
    {
      logger: ['error', 'warn'],
      // Webhook signatures are over the exact bytes received (RQ-0104); JSON parsing is unchanged.
      rawBody: true,
    },
  );
  // First: headers on every answer (429s included), limits before routing and request ids (ADR-0054).
  applySecurity(app, opts.security);
  // Then: statement import alone reads JSON up to 10 MB; every other route keeps Nest's 100 kB
  // parser, which skips a body already read (ADR-0078, RQ-0151). The invoice logo upload reads
  // up to 1 MiB the same way (ADR-0100).
  app.use(statementImportBody());
  app.use(logoUploadBody());
  // The bills-inbox routes (Mailgun, SendGrid, Postmark, SES) read their own bodies, each only when
  // configured, with one shared set of slots, byte budget and limits (ADR-0099 addendum, ADR-0126
  // rule 2, ADR-0139 rule 2, r16 m-2).
  app.use(
    inboundWebhookBody(
      {
        mailgun: opts.mailgunInbound !== undefined,
        sendgrid: opts.sendgridInbound !== undefined,
        postmark: opts.postmarkInbound !== undefined,
        ses: opts.sesInbound !== undefined,
      },
      inboundLimits,
      // Postmark's credential is a header: checked before a slot or byte is taken (T-0416 M-2).
      opts.postmarkInbound ? { postmark: postmarkPreauth(opts.postmarkInbound) } : {},
    ),
  );
  app.use(requestIdMiddleware);
  await app.listen(opts.port ?? 0, opts.host ?? '127.0.0.1');
  const addr = app.getHttpServer().address() as AddressInfo;
  listenUrl = `http://${opts.host ?? '127.0.0.1'}:${String(addr.port)}`;
  return {
    app,
    db,
    sessions,
    url: listenUrl,
    async close() {
      await app.close();
      await db.destroy();
    },
  };
}
