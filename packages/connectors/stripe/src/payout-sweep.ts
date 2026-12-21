/**
 * The nightly catch-up sweep of Stripe payouts (T-0402, RQ-0248 Q1/Q6, ADR-0142, DL-1566).
 *
 * Lists the configured company's paid and failed payouts expected to arrive in the last
 * PAYOUT_SWEEP_DAYS days (List Payouts, GET only, at most MAX_PAYOUT_LIST_PAGES pages per status)
 * and hands each one to `processPayoutObject` — the webhook's own path: the same advisory lock on
 * the payout id, the same idempotency (GP-027 once per payout, GP-061 once per failed payout) and
 * the same audit rows. A payout the webhook already posted answers duplicate; one it missed (the
 * endpoint was down past Stripe's retries, or the payout owner was not configured yet, DL-1486)
 * posts now; a failed payout whose webhook came before Stripe completed its reconciliation posts
 * once it has. It never calls a Stripe create.
 *
 * A listing error propagates (the job fails and is retried). An error on one payout (a closed
 * period, a payout no golden covers) is recorded in `failed` and does not stop the others; the
 * worker then fails the job so pg-boss retries it, and the retry is idempotent.
 *
 * T-0448 (security review L3, L4): an error is logged and returned as its class and code only,
 * never its text (a guard message can carry company UUIDs and amounts). With `notPosted` (the
 * worker passes it on the job's final attempt) each payout that still throws is reported once as
 * a Sync issue (payout-not-posted.ts), in its own tenant transaction.
 */
import { withTenant, type Database } from '@ledgerforce/db';
import type { Kysely } from 'kysely';
import type { StripeClient } from './client.ts';
import {
  errorSummary,
  reportPayoutNotPosted,
  type PayoutNotPostedOutbox,
} from './payout-not-posted.ts';
import {
  processPayoutObject,
  type PayoutIgnoredReason,
  type PayoutObjectOutcome,
  type PayoutProcessConfig,
  type StripePayoutWebhookConfig,
} from './payout-webhook.ts';

/** Days of arrival dates the sweep looks back (RQ-0248 Q1: Stripe retries 3 days, final in 5 business days). */
export const PAYOUT_SWEEP_DAYS = 30;

export interface PayoutSweepConfig extends Omit<PayoutProcessConfig, 'payouts' | 'request'> {
  readonly payouts?:
    | (StripePayoutWebhookConfig & { readonly client: Pick<StripeClient, 'listPayouts'> })
    | undefined;
  /** T-0448: report each payout that throws as a Sync issue (once per payout). */
  readonly notPosted?: { readonly outbox: PayoutNotPostedOutbox } | undefined;
}

/** A payout whose processing threw: ids, the listed status, the error's class and code. */
export interface PayoutSweepFailure {
  readonly stripePayoutId: string;
  readonly status: 'paid' | 'failed';
  readonly errorClass: string;
  readonly errorCode: string | null;
}

export type PayoutSweepOutcome =
  | {
      readonly stripePayoutId: string;
      readonly kind: Exclude<PayoutObjectOutcome['kind'], 'ignored'>;
    }
  | {
      readonly stripePayoutId: string;
      readonly kind: 'ignored';
      readonly reason: PayoutIgnoredReason;
    };

export interface PayoutSweepResult {
  /** The first arrival date looked at (UTC). */
  readonly window: { readonly arrivalFrom: string };
  /** One per listed payout, paid list first, in Stripe's order. */
  readonly outcomes: readonly PayoutSweepOutcome[];
  /** Payouts whose processing threw; the job is retried. */
  readonly failed: readonly PayoutSweepFailure[];
  /** T-0448: payouts reported as a Sync issue by this run (only with `notPosted`). */
  readonly reported?: readonly string[];
}

/** 00:00 UTC of the day PAYOUT_SWEEP_DAYS before `now`, in seconds. */
export function sweepWindowStart(now: Date): number {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return day / 1000 - PAYOUT_SWEEP_DAYS * 86_400;
}

export async function sweepStripePayouts(
  db: Kysely<Database>,
  cfg: PayoutSweepConfig,
  now: Date,
): Promise<PayoutSweepResult> {
  const from = sweepWindowStart(now);
  const window = { arrivalFrom: new Date(from * 1000).toISOString().slice(0, 10) };
  const owner = cfg.payouts;
  if (!owner) {
    cfg.log({ level: 'warn', event: 'stripe.payout_sweep_owner_not_configured' });
    return { window, outcomes: [], failed: [] };
  }
  const outcomes: PayoutSweepOutcome[] = [];
  const failed: PayoutSweepFailure[] = [];
  for (const status of ['paid', 'failed'] as const) {
    const listed = await owner.client.listPayouts({ status, arrivalFrom: from });
    for (const object of listed) {
      try {
        const out = await processPayoutObject(db, object, cfg, {
          stripeEventId: null,
          via: 'sweep',
        });
        outcomes.push(
          out.kind === 'ignored'
            ? { stripePayoutId: object.id, kind: 'ignored', reason: out.reason }
            : { stripePayoutId: object.id, kind: out.kind },
        );
      } catch (error) {
        const summary = errorSummary(error);
        failed.push({ stripePayoutId: object.id, status, ...summary });
        cfg.log({
          level: 'error',
          event: 'stripe.payout_sweep_failed',
          stripePayoutId: object.id,
          ...summary,
        });
      }
    }
  }
  const notPosted = cfg.notPosted;
  if (!notPosted) return { window, outcomes, failed };
  const reported: string[] = [];
  for (const f of failed) {
    try {
      const fresh = await withTenant(db, owner.tenantId, (trx) =>
        reportPayoutNotPosted(trx, notPosted.outbox, {
          companyId: owner.companyId.toLowerCase(),
          ...f,
        }),
      );
      if (fresh) reported.push(f.stripePayoutId);
    } catch (error) {
      cfg.log({
        level: 'error',
        event: 'stripe.payout_not_posted_report_failed',
        stripePayoutId: f.stripePayoutId,
        ...errorSummary(error),
      });
    }
  }
  return { window, outcomes, failed, reported };
}
