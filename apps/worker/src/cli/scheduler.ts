/**
 * The owner-role scheduler (compose service `scheduler`; ADR-0062 option 1, T-0147). It connects as
 * lf_migrator (startMaintenance refuses any other role) and does three things:
 * - pg-boss supervision;
 * - the cron timekeeper for the daily schedule (installed idempotently on start);
 * - the `daily.fanout` consumer, which sends one `ar.reminders.run` job per active tenant;
 * - the every-minute `security.notices.fanout` schedule and consumer, which sends one
 *   `security.notices.dispatch` job per active tenant (T-0197, ADR-0092).
 * - the `ap.inbox.fanout` consumer (every 5 minutes), one `ap.inbox.poll` job per active tenant.
 * - the nightly `stripe.refunds.sweep.fanout` consumer, one `stripe.refunds.sweep` job per active
 *   tenant (T-0208, ADR-0103); the worker runs it only when Stripe is configured.
 * - the nightly `stripe.payouts.sweep` schedule (T-0402, ADR-0142): one job, run by the worker only
 *   when the Stripe key and the payout owner are configured.
 * Tenant data is never read here; the worker does that per tenant, as lf_app.
 *
 * Health: every 10 s it runs `SELECT 1` and touches LF_SCHEDULER_HEARTBEAT_FILE
 * (default /tmp/lf-scheduler-heartbeat). A connection the server drops is logged and replaced,
 * never an uncaught exception (heartbeat.ts, T-0275).
 *
 * At start it reports pgboss functions whose search_path pin was lost (pgboss-pins.ts, T-0331).
 */
import { databaseUrlFromEnv } from '@ledgerforce/db';
import { installDailySchedules, startFanOutWorker } from '../daily-jobs.ts';
import { beat, heartbeatPool } from '../heartbeat.ts';
import { checkPgBossPins } from '../pgboss-pins.ts';
import { installInboxPollSchedule, startInboxFanOutWorker } from '../inbox-poll-jobs.ts';
import { startMaintenance } from '../queue-admin.ts';
import {
  installStripePayoutSweepSchedule,
  startStripePayoutSweepCheckWorker,
} from '../stripe-payout-sweep.ts';
import {
  installStripeRefundSweepSchedule,
  startStripeRefundSweepFanOutWorker,
} from '../stripe-refund-sweep.ts';
import {
  installSecurityNoticeSchedule,
  startSecurityNoticeFanOutWorker,
} from '../security-notices.ts';

let url: string;
try {
  url = databaseUrlFromEnv(process.env, 'lf_migrator');
} catch (error) {
  console.error(`LedgerForce scheduler: ${(error as Error).message}`);
  process.exit(1);
}
const heartbeat = process.env['LF_SCHEDULER_HEARTBEAT_FILE'] ?? '/tmp/lf-scheduler-heartbeat';

// Read-only: logs any pgboss function whose search_path pin was lost since the last
// install-queue; it does not pin and never stops the scheduler (T-0331, DL-1390).
await checkPgBossPins(url);
const owner = await startMaintenance(url, { schedule: true });
owner.on('error', (error: Error) => console.error(`pg-boss: ${error.message}`));
await installDailySchedules(owner);
await startFanOutWorker(owner, url);
await installSecurityNoticeSchedule(owner);
await startSecurityNoticeFanOutWorker(owner, url);
// Bills inbox polling: one ap.inbox.poll job per active tenant every 5 minutes (T-0127, DL-0814).
await installInboxPollSchedule(owner);
await startInboxFanOutWorker(owner, url);
// The nightly sweep for Stripe refunds no document records (T-0208, ADR-0103).
await installStripeRefundSweepSchedule(owner);
await startStripeRefundSweepFanOutWorker(owner, url);
// The nightly Stripe payout catch-up sweep (T-0402, ADR-0142): one job, no fan-out.
await installStripePayoutSweepSchedule(owner);
// T-0493 (DL-1732): logs a count when the previous night's payout sweep job was never claimed.
await startStripePayoutSweepCheckWorker(owner);

const pool = heartbeatPool(url);
await beat(pool, heartbeat);
const timer = setInterval(() => void beat(pool, heartbeat), 10_000);
console.log(
  'LedgerForce scheduler started (daily, security-notice and inbox fan-out, lf_migrator)',
);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    clearInterval(timer);
    void owner
      .stop({ graceful: true, timeout: 10_000 })
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}
