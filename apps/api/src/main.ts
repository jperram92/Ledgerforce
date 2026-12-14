import { StripeClient } from '@ledgerforce/connector-stripe';
import { bossRequeue, enqueue, ledgerOutbox, runtimeBossOptions } from '@ledgerforce/outbox';
import { PgBoss } from 'pg-boss';
import { createApi } from './app.ts';
import { apiOptionsFromEnv, inboundLimitsWarning, stripePayoutOwnerFromEnv } from './config.ts';

/**
 * Entrypoint for `pnpm --filter @ledgerforce/api start` (after `build`) and the `api` image
 * (T-0094). Configuration comes from the environment (see config.ts); secrets from *_FILE paths.
 * A runtime (lf_app) pg-boss instance — no install, supervision or schedules — sends the Sync
 * issues retry jobs (T-0071).
 */
let options;
try {
  options = apiOptionsFromEnv(process.env);
} catch (error) {
  console.error(`LedgerForce API: ${(error as Error).message}`);
  process.exit(1);
}
// Relaxed bills-inbox upload limits are allowed, but never silently (T-0355, DL-1384).
const inboundWarning = inboundLimitsWarning(options);
if (inboundWarning) console.warn(`LedgerForce API: warning: ${inboundWarning}`);
const boss = new PgBoss(runtimeBossOptions(options.databaseUrl));
boss.on('error', (error: Error) => console.error(`pg-boss: ${error.message}`));
await boss.start();
// T-0130 (ADR-0138): payouts post when the owner and the Stripe key are both configured.
const payoutOwner = stripePayoutOwnerFromEnv(process.env);
const stripeWebhook =
  options.stripeWebhook && payoutOwner && process.env['LF_STRIPE_SECRET_KEY']
    ? {
        ...options.stripeWebhook,
        payouts: { ...payoutOwner, client: StripeClient.fromEnv(process.env) },
      }
    : options.stripeWebhook;
const api = await createApi({
  ...options,
  ...(stripeWebhook ? { stripeWebhook } : {}),
  syncRequeue: bossRequeue(boss),
  postingOutbox: ledgerOutbox(boss),
  // Stripe refunds sent on approval (T-0172, ADR-0083); without a key `method: stripe` is refused.
  ...(process.env['LF_STRIPE_SECRET_KEY']
    ? { stripeRefunds: { client: StripeClient.fromEnv(process.env) } }
    : {}),
  // Document events (e.g. the Stripe receipt's `payment.received` write-back, T-0074).
  documentOutbox: {
    publish: async (trx, e) => {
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
  },
});
console.log(`LedgerForce API listening on ${api.url}`);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void api
      .close()
      .then(() => boss.stop({ graceful: true, timeout: 10_000 }))
      .then(() => process.exit(0));
  });
}
