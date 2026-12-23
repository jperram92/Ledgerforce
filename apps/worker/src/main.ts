/**
 * The worker process of the self-hosted install (`worker` service, T-0094): an lf_app pg-boss
 * instance consuming the outbox (ADR-0008). It never installs, supervises or schedules — those
 * run as lf_migrator (queue-admin.ts; supervision is an open question, ADR-0029).
 *
 * Health: every 10 s the worker runs `SELECT 1` through its pool and, on success, touches
 * LF_WORKER_HEARTBEAT_FILE (default /tmp/lf-worker-heartbeat); the compose healthcheck checks
 * that the file is fresh.
 *
 * At start it reports pgboss functions whose search_path pin was lost (pgboss-pins.ts, T-0331).
 */
import { writeFileSync } from 'node:fs';
import { allowPrivateMailHostsFromEnv, mailboxOAuthConfigFromEnv } from '@ledgerforce/ap';
import { databaseUrlFromEnv } from '@ledgerforce/db';
import { reminderEmailHandler, SmtpSender, smtpConfigFromEnv } from '@ledgerforce/email';
import {
  StripeClient,
  stripePayoutNotPostedHandler,
  stripePayoutOwnerFromEnv,
} from '@ledgerforce/connector-stripe';
import {
  enqueue,
  HandlerRegistry,
  ledgerOutbox,
  OUTBOX_RENDER_QUEUE,
  OUTBOX_RENDER_WORK,
  runtimeBossOptions,
} from '@ledgerforce/outbox';
import { kmsFromEnv } from '@ledgerforce/shared/crypto';
import { sql } from 'kysely';
import { PgBoss } from 'pg-boss';
import { batchApprovedHandler, startBatchWorker } from './batch-jobs.ts';
import { startReminderWorker } from './daily-jobs.ts';
import { startInboxPollWorker } from './inbox-poll-jobs.ts';
import { invoiceHandlersFromEnv } from './invoice-pdf-job.ts';
import { startOutboxWorker } from './outbox-worker.ts';
import { createWorkerDb } from './pool-size.ts';
import { checkPgBossPins } from './pgboss-pins.ts';
import { salesforceWriteBackFromEnv } from './salesforce-writeback.ts';
import { startSecurityNoticeWorker } from './security-notices.ts';
import {
  startStripePayoutSweepNoopWorker,
  startStripePayoutSweepWorker,
} from './stripe-payout-sweep.ts';
import {
  startStripeRefundSweepNoopWorker,
  startStripeRefundSweepWorker,
  stripeRefundHandlers,
} from './stripe-refund-sweep.ts';
import { startSyncIssueWorker } from './sync-issue-worker.ts';

let url: string;
try {
  url = databaseUrlFromEnv(process.env, 'lf_app');
} catch (error) {
  console.error(`LedgerForce worker: ${(error as Error).message}`);
  process.exit(1);
}
const heartbeat = process.env['LF_WORKER_HEARTBEAT_FILE'] ?? '/tmp/lf-worker-heartbeat';
// Read-only: logs any pgboss function whose search_path pin was lost since the last
// install-queue (a pg-boss repair or upgrade outside it); never stops the worker (T-0331, DL-1390).
await checkPgBossPins(url);

// Pool of WORKER_DB_POOL_SIZE with an acquire timeout (T-0461, DL-1649).
const db = createWorkerDb(url);
const boss = new PgBoss(runtimeBossOptions(url));
boss.on('error', (error: Error) => console.error(`pg-boss: ${error.message}`));
await boss.start();
const documentOutbox = {
  publish: async (
    trx: Parameters<typeof enqueue>[0],
    e: {
      companyId: string;
      topic: string;
      aggregateType: string;
      aggregateId: string;
      payload: Record<string, unknown>;
      deliverAfterSeconds?: number;
    },
  ) => {
    await enqueue(trx, boss, {
      companyId: e.companyId,
      topic: e.topic,
      aggregateType: e.aggregateType,
      aggregateId: e.aggregateId,
      payload: e.payload,
      ...(e.deliverAfterSeconds === undefined
        ? {}
        : { deliverAfterSeconds: e.deliverAfterSeconds }),
    });
  },
};
const registry = new HandlerRegistry();
// An approved batch becomes one ar.batch.run job (T-0120).
registry.register(batchApprovedHandler({ boss }));
// Emails (T-0042 invoices, T-0068 reminders) need SMTP. Without LF_SMTP_URL / LF_SMTP_FROM the events
// are delivered to no email handler and recorded as such, and the gap is logged at start.
// Security notices (T-0197, ADR-0092) use the same sender; without it they stay pending.
// The URL may carry credentials: compose passes it as a file secret, LF_SMTP_URL_FILE (T-0390,
// DL-1571); an empty secret file and an empty LF_SMTP_FROM mean "not configured", one without the
// other stops the worker at start (errors never contain the URL).
let smtp: ReturnType<typeof smtpConfigFromEnv>;
try {
  smtp = smtpConfigFromEnv(process.env);
} catch (error) {
  console.error(`LedgerForce worker: ${(error as Error).message}`);
  process.exit(1);
}
const sender: SmtpSender | null = smtp ? new SmtpSender(smtp) : null;
// The KMS (ADR-0018) lets invoices print the company's designated remittance account (ADR-0079).
// Without LF_KMS_PROVIDER they say the bank details are available on request.
const kms = await kmsFromEnv(process.env);
if (!kms) console.warn('LF_KMS_PROVIDER not set: invoices print no remittance bank account');
// Invoice PDFs are rendered with the Chromium named by LF_CHROMIUM_EXECUTABLE_PATH (T-0119), which
// must lie outside every writable directory; the worker image ships none (T-0392, DL-1474). Each
// posted invoice's PDF is requested on outbox.deliver, rendered on its own queue (outbox.render,
// two at once, one per tenant) and stored once (ADR-0136 rule 5, amendment 3, T-0390); the invoice
// email then attaches the stored PDF and never renders (DL-1574). Without a renderer nothing is
// requested or rendered, so no PDF is stored and no invoice email is sent (DL-1575).
const invoice = invoiceHandlersFromEnv(process.env, { sender, outbox: documentOutbox, kms });
for (const handler of invoice.handlers) registry.register(handler);
const renderer = invoice.renderer;
if (!renderer) {
  console.warn(
    'LF_CHROMIUM_EXECUTABLE_PATH not set: posted invoices get no stored PDF and no invoice email',
  );
}
if (sender) {
  registry.register(reminderEmailHandler({ sender }));
} else {
  console.warn(
    'LF_SMTP_URL / LF_SMTP_FROM not set: invoice, reminder and security notice emails are not sent',
  );
}
// Stripe refunds (security review r14 M1, ADR-0113). The read-only checks and notices are
// registered with or without LF_STRIPE_SECRET_KEY: a recorded refund that failed (T-0229), a
// refused reversal (review r13 M2), the nightly sweep's reports and the re-check after a withdrawal
// (T-0208, T-0255), and the failure sweep (T-0253). Without the key the checks fail permanently
// (STRIPE_NOT_CONFIGURED), so each report becomes a Sync issue a person retries once the key is set
// or ignores with a note. Approved Stripe refunds whose send failed at approval are retried by the
// send handler, registered with or without the key too (T-0257): without it such an approval fails
// permanently (STRIPE_NOT_CONFIGURED) into a Sync issue, retried once the key is set; nothing is sent.
const stripeClient = process.env['LF_STRIPE_SECRET_KEY'] ? StripeClient.fromEnv(process.env) : null;
for (const handler of stripeRefundHandlers({
  client: stripeClient,
  outbox: documentOutbox,
  posting: { outbox: ledgerOutbox(boss) },
})) {
  registry.register(handler);
}
// A payout the nightly sweep still cannot post on its final attempt is reported once; this
// read-only handler turns the report into a Sync issue naming the payout (T-0448, review L3).
registry.register(stripePayoutNotPostedHandler());
if (!stripeClient) {
  console.warn(
    'LF_STRIPE_SECRET_KEY not set: approved Stripe refunds are not sent or swept nightly; their send retries and Stripe re-checks become Sync issues (STRIPE_NOT_CONFIGURED)',
  );
}
// Salesforce write-back (T-0067, T-0441, DL-1609): needs the KMS for the sealed Salesforce tokens.
// With an https LF_PUBLIC_URL, posted invoices carry LF_PDF_Link__c (ADR-0143 item 4); unset or
// http registers the handler without links; a value that is not an origin stops the worker when
// the KMS is configured, and is only logged without it (T-0462, DL-1646).
let salesforce: ReturnType<typeof salesforceWriteBackFromEnv>;
try {
  salesforce = salesforceWriteBackFromEnv(process.env, { kms });
} catch (error) {
  console.error(`LedgerForce worker: ${(error as Error).message}`);
  process.exit(1);
}
if (salesforce.handler) registry.register(salesforce.handler);
for (const warning of salesforce.warnings) console.warn(warning);
await startOutboxWorker({ boss, db, registry });
// Renders (T-0390, DL-1572): their own consumer, so a slow render never holds outbox.deliver.
if (renderer) {
  await startOutboxWorker({
    boss,
    db,
    registry,
    queue: OUTBOX_RENDER_QUEUE,
    ...OUTBOX_RENDER_WORK,
  });
}
// Approved billing batches, one job per batch (T-0120).
await startBatchWorker({ boss, db, outbox: documentOutbox });
// The daily overdue-reminder run, one job per tenant fanned out by the scheduler (ADR-0062).
await startReminderWorker({ boss, db, outbox: documentOutbox });
// Security notices of bank-detail and remittance account changes, one job per tenant a minute.
await startSecurityNoticeWorker({ boss, db, sender });
// Bills inbox IMAP polling, one job per tenant every 5 minutes (T-0127, ADR-0095). Mailbox
// passwords are sealed, so polling needs the KMS; without it no mailbox is read.
// OAuth mailboxes (Microsoft 365, Google; ADR-0105) refresh with the install's client
// configuration (LF_MAILBOX_OAUTH_*); without it they are recorded as connect_failed.
// Every connection goes through the destination guard (port 993, public addresses only; ADR-0111,
// security review r13 F2); LF_MAILBOX_ALLOW_PRIVATE_HOSTS=true (single-tenant installs) lifts it.
const mailboxOAuth = mailboxOAuthConfigFromEnv(process.env);
const allowPrivateHosts = allowPrivateMailHostsFromEnv(process.env);
if (kms)
  await startInboxPollWorker({
    boss,
    db,
    deps: { kms, oauth: mailboxOAuth, allowPrivateHosts },
  });
else console.warn('LF_KMS_PROVIDER not set: bills mailboxes are not polled');
// The nightly sweep for Stripe refunds no document records, one job per tenant (T-0208): it only
// looks and reports; it records nothing and creates nothing at Stripe.
if (stripeClient) {
  await startStripeRefundSweepWorker({ boss, db, client: stripeClient, outbox: documentOutbox });
} else {
  // The scheduler fans the nightly sweep out on every deployment; without the key consume each
  // tenant's job as a logged no-op so it never piles up (T-0459, review I2).
  await startStripeRefundSweepNoopWorker({
    boss,
    log: (line) => console.log(JSON.stringify(line)),
  });
}
// The nightly Stripe payout catch-up sweep (T-0402, ADR-0142): lists the payout owner's paid and
// failed payouts of the last 30 days (GET only) and posts what the webhook missed (GP-027, GP-061)
// through the webhook's own lock and dedupe. Needs the Stripe key and the payout owner (DL-1486).
const payoutOwner = stripePayoutOwnerFromEnv(process.env);
if (stripeClient && payoutOwner) {
  await startStripePayoutSweepWorker({
    boss,
    db,
    deps: {
      client: stripeClient,
      mode: stripeClient.mode,
      owner: payoutOwner,
      posting: { outbox: ledgerOutbox(boss) },
      log: (line) => console.log(JSON.stringify(line)),
      outbox: documentOutbox,
    },
  });
} else {
  console.warn(
    'LF_STRIPE_SECRET_KEY or LF_STRIPE_PAYOUT_TENANT_ID / LF_STRIPE_PAYOUT_COMPANY_ID not set: Stripe payouts are not swept nightly',
  );
  // The scheduler installs the nightly job on every deployment; consume it as a logged no-op
  // so it never piles up (T-0448, review I2).
  await startStripePayoutSweepNoopWorker({
    boss,
    log: (line) => console.log(JSON.stringify(line)),
  });
}
// Dead-lettered deliveries become Sync issues (design §5.6 rule 2, T-0071).
await startSyncIssueWorker({ boss, db });

async function beat(): Promise<void> {
  try {
    await sql`SELECT 1`.execute(db);
    writeFileSync(heartbeat, new Date().toISOString());
  } catch (error) {
    console.error(`worker health check failed: ${(error as Error).message}`);
  }
}
await beat();
const timer = setInterval(() => void beat(), 10_000);
console.log('LedgerForce worker started (outbox consumer, lf_app)');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    clearInterval(timer);
    void boss
      .stop({ graceful: true, timeout: 10_000 })
      .then(() => renderer?.close())
      .then(() => db.destroy())
      .then(() => process.exit(0));
  });
}
