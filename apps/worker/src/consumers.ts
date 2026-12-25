/**
 * Which pg-boss consumers a worker process starts, from its configuration (T-0486 AC-4, DL-1720).
 * main.ts reads the environment, builds the clients and calls `startWorkerConsumers`; this module
 * holds the start-up wiring so a db test can check it for each configuration (SS-PLAT-519).
 *
 * Returns the queues this process consumes, in start order. A queue the configuration cannot serve
 * is not consumed at all (T-0480, T-0486): a worker without the Stripe key never takes the refund
 * sweep, and one without the key or the payout owner never takes the payout sweep, so a configured
 * worker beside it runs them.
 */
import {
  allowPrivateMailHostsFromEnv,
  mailboxOAuthConfigFromEnv,
  type PollDeps,
} from '@ledgerforce/ap';
import type { DocumentOutbox } from '@ledgerforce/ar';
import type { StripeClient } from '@ledgerforce/connector-stripe';
import type { Database } from '@ledgerforce/db';
import type { EmailSender } from '@ledgerforce/email';
import type { PostOptions } from '@ledgerforce/ledger';
import {
  OUTBOX_DEAD_LETTER_QUEUE,
  OUTBOX_PAYMENT_LINK_QUEUE,
  OUTBOX_QUEUE,
  OUTBOX_RENDER_QUEUE,
  OUTBOX_RENDER_WORK,
  type HandlerRegistry,
} from '@ledgerforce/outbox';
import type { Kms } from '@ledgerforce/shared/crypto';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { BATCH_RUN_QUEUE, startBatchWorker } from './batch-jobs.ts';
import { AR_REMINDERS_QUEUE, startReminderWorker } from './daily-jobs.ts';
import { INBOX_POLL_QUEUE, startInboxPollWorker } from './inbox-poll-jobs.ts';
import { startOutboxWorker } from './outbox-worker.ts';
import { SECURITY_NOTICES_QUEUE, startSecurityNoticeWorker } from './security-notices.ts';
import {
  startStripePayoutSweepConsumer,
  STRIPE_PAYOUT_SWEEP_QUEUE,
} from './stripe-payout-sweep.ts';
import {
  startStripeRefundSweepConsumer,
  STRIPE_REFUND_SWEEP_QUEUE,
} from './stripe-refund-sweep.ts';
import { startSyncIssueWorker } from './sync-issue-worker.ts';

/**
 * The bills inbox's polling settings (T-0127, ADR-0105, ADR-0111), read on every worker so an
 * invalid LF_MAILBOX_ALLOW_PRIVATE_HOSTS or LF_MAILBOX_OAUTH_* stops the process before any
 * consumer starts, with or without the KMS (T-0486 security review I1, DL-1732). Without the KMS
 * no mailbox is polled (passwords are sealed): null.
 */
export function inboxDepsFromEnv(
  env: Record<string, string | undefined>,
  kms: Kms | null,
): PollDeps | null {
  const oauth = mailboxOAuthConfigFromEnv(env);
  const allowPrivateHosts = allowPrivateMailHostsFromEnv(env);
  return kms ? { kms, oauth, allowPrivateHosts } : null;
}

export interface WorkerConsumerConfig {
  readonly boss: PgBoss;
  readonly db: Kysely<Database>;
  readonly registry: HandlerRegistry;
  readonly documentOutbox: DocumentOutbox;
  /** The posting outbox the payout sweep posts through. */
  readonly posting: PostOptions;
  /** Invoice PDFs can be rendered (LF_CHROMIUM_EXECUTABLE_PATH). */
  readonly renders: boolean;
  readonly sender: EmailSender | null;
  /** Mailbox polling deps; null without the KMS (sealed mailbox passwords). */
  readonly inbox: PollDeps | null;
  readonly stripeClient: StripeClient | null;
  /** LF_STRIPE_PAYOUT_TENANT_ID / LF_STRIPE_PAYOUT_COMPANY_ID. */
  readonly payoutOwner: { readonly tenantId: string; readonly companyId: string } | null;
  readonly log: (line: Record<string, unknown>) => void;
  readonly warn: (message: string) => void;
}

export async function startWorkerConsumers(c: WorkerConsumerConfig): Promise<string[]> {
  const { boss, db } = c;
  const queues: string[] = [];
  await startOutboxWorker({ boss, db, registry: c.registry });
  queues.push(OUTBOX_QUEUE);
  // Payment-link work (T-0501 review M3, DL-1795): every worker has the link handlers (with or
  // without the Stripe key), so every worker consumes their queue.
  await startOutboxWorker({ boss, db, registry: c.registry, queue: OUTBOX_PAYMENT_LINK_QUEUE });
  queues.push(OUTBOX_PAYMENT_LINK_QUEUE);
  // Renders (T-0390, DL-1572): their own consumer, so a slow render never holds outbox.deliver.
  if (c.renders) {
    await startOutboxWorker({
      boss,
      db,
      registry: c.registry,
      queue: OUTBOX_RENDER_QUEUE,
      ...OUTBOX_RENDER_WORK,
    });
    queues.push(OUTBOX_RENDER_QUEUE);
  }
  // Approved billing batches, one job per batch (T-0120).
  await startBatchWorker({ boss, db, outbox: c.documentOutbox });
  queues.push(BATCH_RUN_QUEUE);
  // The daily overdue-reminder run, one job per tenant fanned out by the scheduler (ADR-0062).
  await startReminderWorker({ boss, db, outbox: c.documentOutbox });
  queues.push(AR_REMINDERS_QUEUE);
  // Security notices of bank-detail and remittance account changes, one job per tenant a minute;
  // without a sender they stay pending.
  await startSecurityNoticeWorker({ boss, db, sender: c.sender });
  queues.push(SECURITY_NOTICES_QUEUE);
  // Bills inbox IMAP polling, one job per tenant every 5 minutes (T-0127, ADR-0095); mailbox
  // passwords are sealed, so polling needs the KMS.
  if (c.inbox) {
    await startInboxPollWorker({ boss, db, deps: c.inbox });
    queues.push(INBOX_POLL_QUEUE);
  } else {
    c.warn('LF_KMS_PROVIDER not set: bills mailboxes are not polled');
  }
  // The nightly sweep for Stripe refunds no document records, one job per tenant (T-0208): it only
  // looks and reports. Without the key nothing is consumed (T-0480).
  if (
    await startStripeRefundSweepConsumer({
      boss,
      db,
      client: c.stripeClient,
      outbox: c.documentOutbox,
      log: c.log,
    })
  ) {
    queues.push(STRIPE_REFUND_SWEEP_QUEUE);
  }
  // The nightly Stripe payout catch-up sweep (T-0402, ADR-0142): lists the payout owner's paid and
  // failed payouts of the last 30 days (GET only) and posts what the webhook missed (GP-027,
  // GP-061). Needs the Stripe key and the payout owner (DL-1486); without them nothing is consumed
  // (T-0486).
  if (!(c.stripeClient && c.payoutOwner)) {
    c.warn(
      'LF_STRIPE_SECRET_KEY or LF_STRIPE_PAYOUT_TENANT_ID / LF_STRIPE_PAYOUT_COMPANY_ID not set: Stripe payouts are not swept nightly',
    );
  }
  if (
    await startStripePayoutSweepConsumer({
      boss,
      db,
      deps:
        c.stripeClient && c.payoutOwner
          ? {
              client: c.stripeClient,
              mode: c.stripeClient.mode,
              owner: c.payoutOwner,
              posting: c.posting,
              log: c.log,
              outbox: c.documentOutbox,
            }
          : null,
      log: c.log,
    })
  ) {
    queues.push(STRIPE_PAYOUT_SWEEP_QUEUE);
  }
  // Dead-lettered deliveries become Sync issues (design §5.6 rule 2, T-0071).
  await startSyncIssueWorker({ boss, db });
  queues.push(OUTBOX_DEAD_LETTER_QUEUE);
  return queues;
}
